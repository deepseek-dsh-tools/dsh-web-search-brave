/**
 * Free-search aggregator provider for the DSH web seam.
 *
 * 2026-12-21: the single-key provider became a multi-engine key-pool
 * aggregator. The provider registers under `free-search`; each search tries a
 * configurable pool of free-tier backend keys (engine `brave`, `tavily`, `anysearch` or `firecrawl`) in
 * priority order and fails over to the next on auth / rate-limit / transport
 * errors.
 *
 * @module dsh-web-search-free
 */
import z from "@deepseek-ai/schemastery";
import { WebError } from "@deepseek-ai/dsh-web";

/** Stable id this provider registers under (matches `web.config.searchProvider`). */
const FREE_SEARCH_PROVIDER_ID = "free-search";
/** Brave's web-search endpoint. */
const BRAVE_DEFAULT_ENDPOINT = "https://api.search.brave.com/res/v1/web/search";
/** Tavily's web-search endpoint. */
const TAVILY_DEFAULT_ENDPOINT = "https://api.tavily.com/search";
/** AnySearch's web-search endpoint. */
const ANYSEARCH_DEFAULT_ENDPOINT = "https://api.anysearch.com/v1/search";
/** Firecrawl's web-search endpoint (v1 was removed with HTTP 410; only v2 works). */
const FIRECRAWL_DEFAULT_ENDPOINT = "https://api.firecrawl.dev/v2/search";
/** Default endpoint per supported engine. */
const ENGINE_DEFAULT_ENDPOINTS = { brave: BRAVE_DEFAULT_ENDPOINT, tavily: TAVILY_DEFAULT_ENDPOINT, anysearch: ANYSEARCH_DEFAULT_ENDPOINT, firecrawl: FIRECRAWL_DEFAULT_ENDPOINT };
/** Default number of results requested. */
const BRAVE_DEFAULT_COUNT = 10;
/** Brave rejects `count` above 20 with HTTP 422. */
const BRAVE_MAX_COUNT = 20;
/** Attribution header sent on every request. Bump with the package version. */
const USER_AGENT = "dsh-web-search-free/0.2.0";
/** Picker title/description when the config does not override them. */
const DEFAULT_TITLE = "免费搜索聚合";
const DEFAULT_DESCRIPTION = "多免费 key 按优先级尝试，失败自动回退";

/**
 * Failure cooldowns: a failed backend is moved behind the healthy ones and is
 * only retried once the healthy ones have all failed again (or the cooldown
 * expires, which restores its normal priority position).
 */
const AUTH_COOLDOWN_MS = 30 * 60 * 1000;
const QUOTA_COOLDOWN_MS = 30 * 60 * 1000;
const RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000;
const TRANSIENT_COOLDOWN_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** HTTP status of a thrown endpoint error, used for cooldown selection. */
const ENDPOINT_ERROR_STATUS = new WeakMap();

/** Cordis plugin name used by loader diagnostics. */
const name = "web-search-free";
/** The web seam this provider registers into. */
const inject = ["web"];

/**
 * Config fields carry `.volatile()` so cordis hands `apply` accessors and each
 * operation can snapshot the NEXT search's options. The original plugin hit the
 * documented trap where a field without `.volatile()` arrives as a plain value
 * and `.get()` throws `config.endpoint.get is not a function`; we declare every
 * field volatile AND read through `read()`, which tolerates both shapes.
 */
const Config = z.object({
	apiKey: z.string().role("secret").volatile().default(""),
	count: z.number().step(1).min(1).default(BRAVE_DEFAULT_COUNT).volatile(),
	endpoint: z.string().default(BRAVE_DEFAULT_ENDPOINT).volatile(),
	extraSnippets: z.boolean().default(true).volatile(),
	safesearch: z.string().volatile().default("moderate"),
	country: z.string().volatile().default(""),
	searchLang: z.string().volatile().default(""),
	freshness: z.string().volatile().default(""),
	backends: z.array(z.object({
//   nested fields stay plain: schemastery rejects a volatile field under an
//   enclosing volatile field (backends is the volatile top-level field).
		id: z.string().default(""),
		engine: z.string().default("brave"),
		apiKey: z.string().role("secret").default(""),
		endpoint: z.string().default(""),
		count: z.number().step(1).min(1),
		extraSnippets: z.boolean(),
		safesearch: z.string(),
		country: z.string(),
		searchLang: z.string(),
		freshness: z.string(),
		priority: z.number().default(100),
		enabled: z.boolean().default(true)
	})).volatile().default([]),
	title: z.string().volatile().default(DEFAULT_TITLE),
	description: z.string().volatile().default(DEFAULT_DESCRIPTION)
});

/**
 * Read one config field tolerating both cordis shapes: an accessor (field is
 * `.volatile()` and thus wrapped) or a plain value.
 * @param field - the field as handed to `apply`.
 * @param fallback - value used when the field is undefined or null.
 * @returns the current value or the fallback.
 */
function read(field, fallback) {
	if (field !== null && typeof field === "object" && typeof field.get === "function") return field.get() ?? fallback;
	return field ?? fallback;
}

/** Clamp a requested count into Brave's accepted range. */
function clampCount(value) {
	const n = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : BRAVE_DEFAULT_COUNT;
	return Math.min(Math.max(n, 1), BRAVE_MAX_COUNT);
}

/** True for a fetch/`AbortSignal` abort, surfaced as `WEB_ABORTED`. */
function isAbortError(error) {
	return error instanceof DOMException && error.name === "AbortError";
}

/** Throw the provider's stable cancellation error when the caller already aborted. */
function throwIfSearchAborted(signal) {
	if (signal?.aborted === true) throw searchAborted(signal);
}

/** Build the provider's stable cancellation error while retaining the caller's reason. */
function searchAborted(signal, fallback) {
	return new WebError("Web search aborted", "WEB_ABORTED", { cause: signal?.aborted === true ? signal.reason : fallback });
}

/**
 * Map a Brave web-search response body to the seam's normalized result.
 *
 * Brave returns `web.results[]` with `title` / `url` / `description` / `age`
 * (`"5 days ago"`) / `page_age` (ISO timestamp) and, when requested,
 * `extra_snippets[]`. The web service owns the final `maxResults` truncation, so
 * `truncated` is always `false` here.
 *
 * @param body - the parsed JSON response.
 * @param options - the operation snapshot (only `extraSnippets` is read).
 * @returns the normalized `{ sources, truncated }` result.
 */
function mapBraveResponse(body, options) {
	const results = Array.isArray(body?.web?.results) ? body.web.results : [];
	const sources = [];
	const seen = new Set();
	for (const item of results) {
		if (item === null || typeof item !== "object") continue;
		const url = typeof item.url === "string" ? item.url : "";
		if (url.length === 0 || seen.has(url)) continue;
		seen.add(url);
		let snippet;
		if (typeof item.description === "string" && item.description.length > 0) snippet = item.description;
		if (options.extraSnippets === true) {
			const extra = Array.isArray(item.extra_snippets) ? item.extra_snippets.filter((s) => typeof s === "string" && s.length > 0) : [];
			if (extra.length > 0) snippet = [snippet, ...extra].filter((s) => s !== undefined).join("\n\n");
		}
		// Prefer the ISO `page_age`; fall back to Brave's human-readable `age`.
		const publishedAt = typeof item.page_age === "string" && item.page_age.length > 0 ? item.page_age : typeof item.age === "string" && item.age.length > 0 ? item.age : undefined;
		sources.push({
			url,
			...typeof item.title === "string" && item.title.length > 0 ? { title: item.title } : {},
			...snippet !== undefined && snippet.length > 0 ? { snippet } : {},
			...publishedAt !== undefined ? { publishedAt } : {}
		});
	}
	return { sources, truncated: false };
}

/**
 * Map a Tavily search response body to the seam's normalized result.
 *
 * Tavily returns `results[]` with `title` / `url` / `content` /
 * `published_date` (optional). The web service owns the final `maxResults`
 * truncation, so `truncated` is always `false` here.
 *
 * @param body - the parsed JSON response.
 * @returns the normalized `{ sources, truncated }` result.
 */
function mapTavilyResponse(body) {
	const results = Array.isArray(body?.results) ? body.results : [];
	const sources = [];
	const seen = new Set();
	for (const item of results) {
		if (item === null || typeof item !== "object") continue;
		const url = typeof item.url === "string" ? item.url : "";
		if (url.length === 0 || seen.has(url)) continue;
		seen.add(url);
		const snippet = typeof item.content === "string" && item.content.length > 0 ? item.content : undefined;
		const publishedAt = typeof item.published_date === "string" && item.published_date.length > 0 ? item.published_date : undefined;
		sources.push({
			url,
			...typeof item.title === "string" && item.title.length > 0 ? { title: item.title } : {},
			...snippet !== undefined ? { snippet } : {},
			...publishedAt !== undefined ? { publishedAt } : {}
		});
	}
	return { sources, truncated: false };
}

/**
 * Map an AnySearch response body to the seam's normalized result.
 *
 * AnySearch wraps results in `data.results[]` with `title` / `url` /
 * `snippet` / optional `content` / optional `published_at`.
 *
 * @param body - the parsed JSON response.
 * @returns the normalized `{ sources, truncated }` result.
 */
function mapAnySearchResponse(body) {
	const results = Array.isArray(body?.data?.results) ? body.data.results : [];
	const sources = [];
	const seen = new Set();
	for (const item of results) {
		if (item === null || typeof item !== "object") continue;
		const url = typeof item.url === "string" ? item.url : "";
		if (url.length === 0 || seen.has(url)) continue;
		seen.add(url);
		let snippet;
		if (typeof item.snippet === "string" && item.snippet.length > 0) snippet = item.snippet;
		else if (typeof item.content === "string" && item.content.length > 0) snippet = item.content;
		const publishedAt = typeof item.published_at === "string" && item.published_at.length > 0 ? item.published_at : undefined;
		sources.push({
			url,
			...typeof item.title === "string" && item.title.length > 0 ? { title: item.title } : {},
			...snippet !== undefined ? { snippet } : {},
			...publishedAt !== undefined ? { publishedAt } : {}
		});
	}
	return { sources, truncated: false };
}

/**
 * Map a Firecrawl v2 search response body to the seam's normalized result.
 *
 * Firecrawl v2 returns `data.web[]` with `title` / `url` / `description` /
 * `position`. (`data` is a plain array only in removed v1 responses.)
 *
 * @param body - the parsed JSON response.
 * @returns the normalized `{ sources, truncated }` result.
 */
function mapFirecrawlResponse(body) {
	const raw = body?.data?.web ?? body?.data ?? [];
	const results = Array.isArray(raw) ? raw : [];
	const sources = [];
	const seen = new Set();
	for (const item of results) {
		if (item === null || typeof item !== "object") continue;
		const url = typeof item.url === "string" ? item.url : "";
		if (url.length === 0 || seen.has(url)) continue;
		seen.add(url);
		const snippet = typeof item.description === "string" && item.description.length > 0 ? item.description : typeof item.snippet === "string" && item.snippet.length > 0 ? item.snippet : undefined;
		const publishedAt = typeof item.published_date === "string" && item.published_date.length > 0 ? item.published_date : typeof item.publishedTime === "string" && item.publishedTime.length > 0 ? item.publishedTime : undefined;
		sources.push({
			url,
			...typeof item.title === "string" && item.title.length > 0 ? { title: item.title } : {},
			...snippet !== undefined ? { snippet } : {},
			...publishedAt !== undefined ? { publishedAt } : {}
		});
	}
	return { sources, truncated: false };
}

/**
 * Resolve one pool entry, falling back to the top-level legacy fields.
 * @param backend - the `backends[]` entry (may be undefined for the legacy single-key form).
 * @param config - the current section, read through accessors.
 * @param index - position in the pool, used for generated ids.
 * @returns the resolved backend descriptor.
 */
function resolveBackend(backend, config, index) {
	const b = backend && typeof backend === "object" ? backend : {};
	const envKey = String(process.env.DSH_WEB_SEARCH_BRAVE_API_KEY ?? "").trim();
	const apiKey = String(read(b.apiKey, "") ?? "").trim() || String(read(config.apiKey, "") ?? "").trim() || envKey;
	const countRaw = read(b.count, undefined);
	const count = clampCount(countRaw === undefined ? read(config.count, BRAVE_DEFAULT_COUNT) : countRaw);
	const extraRaw = read(b.extraSnippets, undefined);
	const extraSnippets = extraRaw === undefined ? read(config.extraSnippets, true) === true : extraRaw === true;
	const safesearch = String(read(b.safesearch, "") ?? "").trim() || String(read(config.safesearch, "moderate") ?? "").trim();
	const country = String(read(b.country, "") ?? "").trim() || String(read(config.country, "") ?? "").trim();
	const searchLang = String(read(b.searchLang, "") ?? "").trim() || String(read(config.searchLang, "") ?? "").trim();
	const freshness = String(read(b.freshness, "") ?? "").trim() || String(read(config.freshness, "") ?? "").trim();
	const engine = String(read(b.engine, "brave") ?? "brave").trim().toLowerCase() || "brave";
	// Top-level endpoint is a Brave legacy field; other engines use their own default.
	const configEndpoint = engine === "brave" ? String(read(config.endpoint, "") ?? "").trim() : "";
	const endpoint = String(read(b.endpoint, "") ?? "").trim() || configEndpoint || ENGINE_DEFAULT_ENDPOINTS[engine] || BRAVE_DEFAULT_ENDPOINT;
	const priorityRaw = read(b.priority, 100);
	const priority = typeof priorityRaw === "number" && Number.isFinite(priorityRaw) ? priorityRaw : 100;
	return {
		id: String(read(b.id, "") ?? "").trim() || `backend-${index + 1}`,
		engine,
		apiKey,
		endpoint,
		count,
		extraSnippets,
		safesearch,
		country,
		searchLang,
		freshness,
		priority
	};
}

/**
 * Project the authoritative settings section into the pool of backends.
 * Uses `backends[]` when present; otherwise the legacy top-level `apiKey`.
 * @param config - the current section, read through accessors.
 * @returns the enabled backends in config order.
 */
function resolveBackends(config) {
	const raw = read(config.backends, []);
	const list = Array.isArray(raw) ? raw : [];
	const active = list.filter((entry) => read(entry?.enabled, true) !== false);
	if (active.length > 0) return active.map((entry, index) => resolveBackend(entry, config, index));
	const legacyKey = String(read(config.apiKey, "") ?? "").trim() || String(process.env.DSH_WEB_SEARCH_BRAVE_API_KEY ?? "").trim();
	if (legacyKey.length === 0) return [];
	return [resolveBackend({}, config, 0)];
}

/** Add endpoint and credential recovery guidance to failures after dispatch begins. */
function searchEndpointError(backend, message, cause, status) {
	const hints = [];
	if (backend.apiKey.length === 0) hints.push(`No API key for backend "${backend.id}"; set "apiKey" on that backend.`);
	hints.push(`The backend "${backend.id}" used endpoint ${JSON.stringify(backend.endpoint)}.`);
	const error = new WebError([message, ...hints].join("\n\n"), "WEB_PROVIDER_ERROR", cause === undefined ? undefined : { cause });
	if (typeof status === "number") ENDPOINT_ERROR_STATUS.set(error, status);
	return error;
}

/** Identify the credential-bearing shape of a backend; a changed key resets its cooldown. */
function backendFingerprint(backend) {
	return `${backend.engine}\n${backend.endpoint}\n${backend.apiKey}`;
}

/**
 * How long a failed backend is tried last.
 * AnySearch 402 means the daily free quota is exhausted and resets at 00:00 UTC,
 * so it cools until just after that reset. Other engines get fixed cooldowns:
 * 401/403 30 min, 402 30 min, 429 5 min, everything else (5xx, network,
 * unprocessable body) 1 min.
 */
function failureCooldownMs(backend, error, now = Date.now()) {
	const status = ENDPOINT_ERROR_STATUS.get(error);
	if (status === 401 || status === 403) return AUTH_COOLDOWN_MS;
	if (status === 402) {
		if (backend.engine === "anysearch") return Math.max(60000, Math.ceil((now + 1) / DAY_MS) * DAY_MS - now + 60000);
		return QUOTA_COOLDOWN_MS;
	}
	if (status === 429) return RATE_LIMIT_COOLDOWN_MS;
	return TRANSIENT_COOLDOWN_MS;
}

/**
 * The free-search key-pool aggregation provider.
 *
 * `resolveBackends` is a thunk: each operation snapshots the settings section at
 * its own entry, so one search never mixes two sections. Re-registering the
 * provider to carry a changed key would make the seam's selection observable to
 * the user as a flicker, which is why the plugin keeps its id stable.
 *
 * Failed backends are remembered in `failures` (in memory, per provider
 * instance) with a cooldown. They are tried after the healthy ones and are only
 * retried when every healthy backend fails too, or after the cooldown expires.
 */
class AggregateSearchProvider {
	id = FREE_SEARCH_PROVIDER_ID;

	/**
	 * @param resolveBackends - the pool for the NEXT operation.
	 * @param config - the authoritative settings section, for picker metadata.
	 */
	constructor(resolveBackends, config) {
		this.resolveBackends = resolveBackends;
		this.config = config;
		/** @type {Map<string, { fingerprint: string, until: number }>} backend id -> active penalty. */
		this.failures = new Map();
	}

	/** Picker metadata, overridable through config. */
	get title() {
		return String(read(this.config.title, DEFAULT_TITLE) ?? DEFAULT_TITLE);
	}
	get description() {
		return String(read(this.config.description, DEFAULT_DESCRIPTION) ?? DEFAULT_DESCRIPTION);
	}

	/** True when at least one backend has a key and a parseable endpoint. */
	available() {
		return this.resolveBackends().some((backend) => backend.apiKey.length > 0 && URL.canParse(backend.endpoint));
	}

	/** The seam's auth pre-check: the aggregator is ready when any key is present. */
	ready() {
		return this.available();
	}

	/**
	 * Order the pool for the next operation: healthy backends first in priority
	 * order, cooling backends last (also in priority order). A search therefore
	 * falls back to the first key only after every healthy one has failed. A
	 * changed credential or an expired cooldown puts a backend back in its place.
	 * @param backends - the resolved pool.
	 * @returns the attempt order.
	 */
	orderBackends(backends) {
		const now = Date.now();
		const ranked = backends.map((backend, position) => {
			const penalty = this.failures.get(backend.id);
			const stale = penalty !== undefined && (penalty.fingerprint !== backendFingerprint(backend) || penalty.until <= now);
			if (stale) this.failures.delete(backend.id);
			return { backend, position, cooling: penalty !== undefined && !stale };
		});
		ranked.sort((a, b) => Number(a.cooling) - Number(b.cooling) || a.backend.priority - b.backend.priority || a.position - b.position);
		return ranked.map((entry) => entry.backend);
	}

	/**
	 * Run one Brave search, failing over across the configured key pool.
	 * @param request - `{ query, maxResults? }`; `maxResults` truncation is the seam's job.
	 * @param signal - cancellation signal for the surrounding search.
	 * @returns `{ sources, truncated }` with deduped sources.
	 * @throws {@link WebError} `WEB_ABORTED` on cancellation, `WEB_PROVIDER_ERROR` when every backend fails.
	 */
	async search(request, signal) {
		const backends = this.resolveBackends();
		if (backends.length === 0) throw new WebError("No search key is configured; add \"backends\" (or the legacy \"apiKey\") to the web-search-free config", "WEB_PROVIDER_CREDENTIAL_MISSING");
		const ordered = this.orderBackends(backends);
		const failures = [];
		for (const backend of ordered) {
			try {
				const result = await this.searchWithBackend(backend, request, signal);
				this.failures.delete(backend.id);
				return result;
			} catch (error) {
				if (signal?.aborted === true || isAbortError(error) || error?.code === "WEB_ABORTED") throw searchAborted(signal, error);
				this.failures.set(backend.id, { fingerprint: backendFingerprint(backend), until: Date.now() + failureCooldownMs(backend, error) });
				failures.push({ id: backend.id, engine: backend.engine, error });
			}
		}
		const detail = failures.map((f) => `${f.engine}#${f.id}: ${f.error?.message ?? String(f.error)}`).join("\n");
		throw new WebError([`All search backends failed (${failures.length}).`, detail].join("\n\n"), "WEB_PROVIDER_ERROR");
	}

	/**
	 * Run one Brave search with a single pool entry.
	 * @param backend - the resolved backend descriptor.
	 * @param request - `{ query, maxResults? }`.
	 * @param signal - cancellation signal.
	 * @returns `{ sources, truncated }`.
	 */
	async searchWithBackend(backend, request, signal) {
		if (backend.apiKey.length === 0) throw new WebError(`Search backend "${backend.id}" has no API key configured`, "WEB_PROVIDER_CREDENTIAL_MISSING");
		switch (backend.engine) {
			case "brave":
				return await this.searchBrave(backend, request, signal);
			case "tavily":
				return await this.searchTavily(backend, request, signal);
			case "anysearch":
				return await this.searchAnySearch(backend, request, signal);
			case "firecrawl":
				return await this.searchFirecrawl(backend, request, signal);
			default:
				throw new WebError(`Unsupported engine "${backend.engine}" on backend "${backend.id}"`, "WEB_PROVIDER_ERROR");
		}
	}

	/**
	 * Run one Brave search with a single pool entry.
	 * @param backend - the resolved backend descriptor.
	 * @param request - `{ query, maxResults? }`.
	 * @param signal - cancellation signal.
	 * @returns `{ sources, truncated }`.
	 */
	async searchBrave(backend, request, signal) {
		const url = new URL(backend.endpoint);
		url.searchParams.set("q", String(request?.query ?? ""));
		url.searchParams.set("count", String(backend.count));
		if (backend.country.length > 0) url.searchParams.set("country", backend.country.toUpperCase());
		if (backend.searchLang.length > 0) url.searchParams.set("search_lang", backend.searchLang);
		if (backend.safesearch.length > 0) url.searchParams.set("safesearch", backend.safesearch);
		if (backend.freshness.length > 0) url.searchParams.set("freshness", backend.freshness);
		if (backend.extraSnippets === true) url.searchParams.set("extra_snippets", "true");

		throwIfSearchAborted(signal);
		let response;
		try {
			response = await fetch(url, {
				method: "GET",
				redirect: "error",
				headers: {
					"x-subscription-token": backend.apiKey,
					accept: "application/json",
					"accept-encoding": "gzip",
					"user-agent": USER_AGENT
				},
				...signal !== undefined ? { signal } : {}
			});
		} catch (error) {
			if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error);
			throw searchEndpointError(backend, `Brave search request failed: ${String(error)}`, error);
		}
		if (!response.ok) {
			const status = response.status;
			let message = `Brave Search API error (HTTP ${status})`;
			try {
				const parsed = await response.json();
				const detail = typeof parsed?.error === "string" ? parsed.error : parsed?.message ?? parsed?.error?.message;
				if (typeof detail === "string" && detail.length > 0) message += `: ${detail}`;
			} catch (error) {
				if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error);
			}
			if (status === 401 || status === 403) message += "\n\nBrave rejected the API key for this backend. The aggregator will try the next key; check the key in the web-search-brave plugin settings.";
			else if (status === 429) message += "\n\nBrave rate limit reached on this key. The aggregator will try the next key; the free tier is roughly 2000 requests per month per key.";
			else if (status === 422) message += "\n\nBrave rejected the query parameters (usually `count` above 20 or an invalid `country`/`freshness` value).";
			throw searchEndpointError(backend, message, undefined, status);
		}
		try {
			return mapBraveResponse(await response.json(), backend);
		} catch (error) {
			if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error);
			throw searchEndpointError(backend, error instanceof WebError ? error.message : `Brave returned an unprocessable response body: ${String(error)}`, error);
		}
	}

	/**
	 * Run one Tavily search with a single pool entry.
	 * @param backend - the resolved backend descriptor.
	 * @param request - `{ query, maxResults? }`.
	 * @param signal - cancellation signal.
	 * @returns `{ sources, truncated }`.
	 */
	async searchTavily(backend, request, signal) {
		const url = new URL(backend.endpoint);
		const payload = {
			query: String(request?.query ?? ""),
			max_results: backend.count,
			search_depth: "basic"
		};
		throwIfSearchAborted(signal);
		let response;
		try {
			response = await fetch(url, {
				method: "POST",
				redirect: "error",
				headers: {
					authorization: `Bearer ${backend.apiKey}`,
					"content-type": "application/json",
					accept: "application/json",
					"user-agent": USER_AGENT
				},
				body: JSON.stringify(payload),
				...signal !== undefined ? { signal } : {}
			});
		} catch (error) {
			if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error);
			throw searchEndpointError(backend, `Tavily search request failed: ${String(error)}`, error);
		}
		if (!response.ok) {
			const status = response.status;
			let message = `Tavily Search API error (HTTP ${status})`;
			try {
				const parsed = await response.json();
				const detail = typeof parsed?.detail === "string" ? parsed.detail : typeof parsed?.detail?.error === "string" ? parsed.detail.error : typeof parsed?.error === "string" ? parsed.error : typeof parsed?.message === "string" ? parsed.message : "";
				if (detail.length > 0) message += `: ${detail}`;
			} catch (error) {
				if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error);
			}
			if (status === 401 || status === 403) message += "\n\nTavily rejected the API key for this backend. The aggregator will try the next key; check the key in the web-search-free plugin settings.";
			else if (status === 429) message += "\n\nTavily rate limit or monthly credit limit reached on this key. The aggregator will try the next key.";
			else if (status === 400) message += "\n\nTavily rejected the query parameters.";
			throw searchEndpointError(backend, message, undefined, status);
		}
		try {
			return mapTavilyResponse(await response.json());
		} catch (error) {
			if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error);
			throw searchEndpointError(backend, `Tavily returned an unprocessable response body: ${String(error)}`, error);
		}
	}

	/**
	 * Run one AnySearch search with a single pool entry.
	 * @param backend - the resolved backend descriptor.
	 * @param request - `{ query, maxResults? }`.
	 * @param signal - cancellation signal.
	 * @returns `{ sources, truncated }`.
	 */
	async searchAnySearch(backend, request, signal) {
		const url = new URL(backend.endpoint);
		const payload = {
			query: String(request?.query ?? ""),
			max_results: backend.count
		};
		throwIfSearchAborted(signal);
		let response;
		try {
			response = await fetch(url, {
				method: "POST",
				redirect: "error",
				headers: {
					authorization: `Bearer ${backend.apiKey}`,
					"content-type": "application/json",
					accept: "application/json",
					"user-agent": USER_AGENT
				},
				body: JSON.stringify(payload),
				...signal !== undefined ? { signal } : {}
			});
		} catch (error) {
			if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error);
			throw searchEndpointError(backend, `AnySearch search request failed: ${String(error)}`, error);
		}
		if (!response.ok) {
			const status = response.status;
			let message = `AnySearch API error (HTTP ${status})`;
			try {
				const parsed = await response.json();
				const detail = typeof parsed?.message === "string" ? parsed.message : typeof parsed?.error === "string" ? parsed.error : "";
				if (detail.length > 0) message += `: ${detail}`;
			} catch (error) {
				if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error);
			}
			if (status === 401 || status === 403) message += "\n\nAnySearch rejected the API key for this backend. The aggregator will try the next key; check the key in the web-search-free plugin settings.";
			else if (status === 402) message += "\n\nAnySearch daily free quota is exhausted for this account. The aggregator will try the next key; the quota resets at 00:00 UTC (08:00 Beijing).";
			else if (status === 429) message += "\n\nAnySearch rate limit exceeded on this key. The aggregator will try the next key.";
			else if (status === 400) message += "\n\nAnySearch rejected the query parameters.";
			throw searchEndpointError(backend, message, undefined, status);
		}
		let parsed;
		try {
			parsed = await response.json();
		} catch (error) {
			if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error);
			throw searchEndpointError(backend, `AnySearch returned an unprocessable response body: ${String(error)}`, error);
		}
		if (typeof parsed?.code === "number" && parsed.code !== 0) {
			const detail = typeof parsed?.message === "string" ? parsed.message : `code ${parsed.code}`;
			throw searchEndpointError(backend, `AnySearch API error (code ${parsed.code}): ${detail}`);
		}
		return mapAnySearchResponse(parsed);
	}

	/**
	 * Run one Firecrawl v2 search with a single pool entry.
	 * @param backend - the resolved backend descriptor.
	 * @param request - `{ query, maxResults? }`.
	 * @param signal - cancellation signal.
	 * @returns `{ sources, truncated }`.
	 */
	async searchFirecrawl(backend, request, signal) {
		const url = new URL(backend.endpoint);
		const payload = {
			query: String(request?.query ?? ""),
			limit: backend.count,
			sources: ["web"]
		};
		throwIfSearchAborted(signal);
		let response;
		try {
			response = await fetch(url, {
				method: "POST",
				redirect: "error",
				headers: {
					authorization: `Bearer ${backend.apiKey}`,
					"content-type": "application/json",
					accept: "application/json",
					"user-agent": USER_AGENT
				},
				body: JSON.stringify(payload),
				...signal !== undefined ? { signal } : {}
			});
		} catch (error) {
			if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error);
			throw searchEndpointError(backend, `Firecrawl search request failed: ${String(error)}`, error);
		}
		if (!response.ok) {
			const status = response.status;
			let message = `Firecrawl API error (HTTP ${status})`;
			try {
				const parsed = await response.json();
				const detail = typeof parsed?.error === "string" ? parsed.error : typeof parsed?.message === "string" ? parsed.message : typeof parsed?.detail === "string" ? parsed.detail : "";
				if (detail.length > 0) message += `: ${detail}`;
			} catch (error) {
				if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error);
			}
			if (status === 401 || status === 403) message += "\n\nFirecrawl rejected the API key for this backend. The aggregator will try the next key; check the key in the web-search-free plugin settings.";
			else if (status === 402) message += "\n\nFirecrawl credits are exhausted or the plan does not cover this request. The aggregator will try the next key.";
			else if (status === 429) message += "\n\nFirecrawl rate limit exceeded on this key. The aggregator will try the next key.";
			else if (status === 400) message += "\n\nFirecrawl rejected the query parameters.";
			throw searchEndpointError(backend, message, undefined, status);
		}
		let parsed;
		try {
			parsed = await response.json();
		} catch (error) {
			if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error);
			throw searchEndpointError(backend, `Firecrawl returned an unprocessable response body: ${String(error)}`, error);
		}
		if (parsed?.success === false) {
			const detail = typeof parsed?.error === "string" ? parsed.error : "success=false";
			throw searchEndpointError(backend, `Firecrawl API error: ${detail}`);
		}
		return mapFirecrawlResponse(parsed);
	}
}

/** Register the free-search key-pool aggregation provider with `ctx.web`. */
function apply(ctx, config) {
	ctx.web.registerSearchProvider(new AggregateSearchProvider(() => resolveBackends(config), config));
}

export { ANYSEARCH_DEFAULT_ENDPOINT, BRAVE_DEFAULT_COUNT, BRAVE_DEFAULT_ENDPOINT, BRAVE_MAX_COUNT, FIRECRAWL_DEFAULT_ENDPOINT, FREE_SEARCH_PROVIDER_ID, TAVILY_DEFAULT_ENDPOINT, AggregateSearchProvider, Config, apply, inject, mapAnySearchResponse, mapBraveResponse, mapFirecrawlResponse, mapTavilyResponse, name, resolveBackends };
