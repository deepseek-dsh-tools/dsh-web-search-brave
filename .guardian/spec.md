# dsh-web-search-brave · 交付规格

## 目标

给 DSH 的 web seam 提供 Brave Search 作为搜索 provider。存在理由：DeepSeek 原生搜索要跑一个模型回合（token 成本），且 2026-11-01 起单独收搜索费；Brave 按请求计费、有每月免费额度、用自己的索引。

谁在什么场景下用它：模型调 web_search 时（前提是 profile 里 web 条目把 searchProvider 写成 brave）。

用它之后什么变了：搜索走一条 REST 请求，返回带来源 URL 的结果，成本与结果质量可控，不再为一个查询跑一整轮模型。

## 边界

- 只注册 provider，不改 web 工具本身：searchProvider 必须显式写 brave 才选中它，否则静默回落默认 provider。
- 请求参数受 Brave 契约约束：count 不超过 20（超过返回 HTTP 422），默认 10；User-Agent 带包版本戳。
- 所有配置字段必须声明为 volatile 并经 read() 读：在非 volatile 字段上调用 get() 会抛 `config.endpoint.get is not a function`（原版踩过这个坑）。
- 不缓存查询、不落盘结果、不打印凭据；不改宿主 dsh-web 包。

## 验收

- [ ] `node --check lib/index.js` → 退出码 0
- [ ] provider 注册成功：启动日志里有 web-search-brave 的装配记录，web 条目的 searchProvider 解析成 brave
- [ ] 真调用：一次 web_search 返回带 url 的结果，条数等于请求的 count（默认 10）
- [ ] 越界保护：传 count 为 25 时被夹到 20（或明确报错），不是原样发出
- [ ] 超时可控：上游 web 工具的 searchTimeoutMs 生效，Brave 慢响应不会让工具挂死
- [ ] 缺订阅凭据时给结构化错误：不抛未捕获异常，也不在错误文本里回显凭据

## 失败模式

- searchProvider 拼错或大小写不对 → 静默回落到宿主默认 provider，症状是「还在烧模型搜索」而日志无错
- 忘记 volatile → config.x.get is not a function，provider 整体不可用，web_search 全失败
- Brave 限流 / 欠费 → 429 / 402；web_search 返回错误文本，不影响其它工具
- 回滚：git 上一个好提交；provider 之间切换只改 profile 里 web 的 config，改完重启 DSH

## 非目标

- 不做多 provider 自动 fallback
- 不做结果重排 / 摘要（那是模型或上层的事）
- 不接管 web_fetch
- 不在本包内校验订阅凭据的合法性（只管发出去）
