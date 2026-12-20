# dsh-web-search-free · 交付规格

## 目标

给 DSH 的 web seam 提供「免费搜索 key 池聚合」搜索 provider（provider id `free-search`）。存在理由：官方搜索按量收费、Brave 单 key 免费层每月约 2000 次不够用；把多个免费 key 放进一个池，按优先级尝试、失败自动回退，选这一个 provider 就能持续免费搜索。

谁在什么场景下用它：模型调 web_search 时（在「网页搜索与获取」里选中它，或只有它可用时自动选中）。

用它之后什么变了：一次搜索依次尝试池里各 key，401/403/429/网络错误都自动切下一个，不再被单 key 额度卡住。

## 边界

- 只注册 provider，不改 web 工具本身；注册 id 为 `free-search`（title 可在 config 覆盖）。
- `backends[]` 是 key 池；每项 `{ id, engine, apiKey, priority, endpoint?, count?, extraSnippets?, safesearch?, country?, searchLang?, freshness?, enabled? }`，priority 小的先试。
- 兼容旧单 key 形式：没有 `backends` 时用顶层 `apiKey`（或环境变量 DSH_WEB_SEARCH_BRAVE_API_KEY）作为唯一 backend。
- 当前 engine 实现 `brave`（GET，x-subscription-token）、`tavily`（POST https://api.tavily.com/search，Authorization: Bearer）、`anysearch`（POST https://api.anysearch.com/v1/search，Authorization: Bearer，结果在 data.results[]，HTTP 402 表示每日免费额度耗尽）与 `firecrawl`（POST https://api.firecrawl.dev/v2/search，Authorization: Bearer，body 含 sources:["web"]，结果在 data.web[]；v1 已停用返回 410）；其它 engine 值会明确报错并被跳过。
- count 夹在 1..20（Brave 超 20 返回 422），默认 10；不落盘 key、不在日志打印 key。
- 所有配置字段必须声明为 volatile 并经 read() 读（非 volatile 字段 `.get()` 会抛错）。
- 失败冷却（内存、按 provider 实例）：某 backend 失败后记入 `failures`（id → { fingerprint, until }）。每次搜索先排「健康」backend（priority 升序），再把「冷却中」的排最后（同样 priority 升序）；同一搜索里健康的全失败后，会按 priority 回到第一个冷却中的 backend 重试。成功调用会清除该 backend 的冷却；冷却到期自动回到原 priority 位置；apiKey/endpoint/engine 变了则旧冷却作废（新 key 立即生效）。冷却时长：401/403 30 分钟；402 对 anysearch 冷却到下一个 UTC 00:00 之后 1 分钟，其它引擎 30 分钟；429 5 分钟；网络错误/5xx/不可解析响应 1 分钟。取消（WEB_ABORTED）不计失败。不落盘。
- 不缓存查询、不落盘结果、不改宿主 dsh-web 包。

## 验收

- [ ] `node --check lib/index.js` → 退出码 0
- [ ] provider 以 id `free-search` 注册，picker 显示配置的 title（默认「免费搜索聚合」）
- [ ] 真调用：池里多个 key 时，第一个失败会切到下一个并返回带 url 的结果（brave / tavily / anysearch / firecrawl 可混排）
- [ ] 越界保护：count 25 被夹到 20
- [ ] 冷却：第一个 key 失败后，同一搜索切到下一个；下一次搜索直接从健康的那个开始（跳过冷却中的第一个）；健康的全失败后再按 priority 回到第一个重试；成功/到期/换 key 会清除冷却
- [ ] 缺 key 时给结构化错误，不回显 key

## 失败模式

- 全部 backend 失败（健康 + 冷却都失败）→ WEB_PROVIDER_ERROR，错误文本列出每个 backend 的 id 与原因（不含 key）
- 池为空且无顶层 apiKey → WEB_PROVIDER_CREDENTIAL_MISSING
- 回滚：git 上一个好提交；改完 profile 配置 / 重命名插件后需重启 DSH

## 非目标

- 暂不聚合 Exa/Keenable/SearXNG 等其它引擎（后续按 key 类型再加 adapter）
- 不做结果重排 / 摘要
- 不接管 web_fetch
