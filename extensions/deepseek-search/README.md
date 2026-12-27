# DeepSeek 网页搜索与抓取

本地维护 [pi-deepseek-search 1.2.2](https://github.com/bxff/pi-deepseek-search/tree/5b5f3f3f34) 的文本搜索和单页抓取功能，沿用 [MIT 许可](LICENSE)。Pi 提供运行依赖。`settings.json` 中用 `./extensions/deepseek-search/index.ts` 代替 `npm:pi-deepseek-search`，不要同时加载两个入口。

用 Pi 的 `/login` 配置官方 DeepSeek 服务，或设置 `DEEPSEEK_API_KEY`。搜索服务固定为 `https://api.deepseek.com`，不复用第三方网关或 Anthropic 的令牌。当前对话可以使用其他模型。

- `web_search`：默认发送搜索词，返回 10 条以内的网页链接和摘要。可设 `count`（1～50），并用 `allowed_domains` 或 `blocked_domains` 限定站点。站点条件拼入搜索词后，合计不超过 10,000 个 Unicode 字符。日期过滤写入搜索词，例如 `after:2026-10-01`。
- `web_fetch`：把一个公开的 HTTP(S) URL 交给 DeepSeek 抓取。URL 最长 8192 字符，不能携带用户名或密码。不要提交含临时令牌的链接。需要本机直接访问目标网站或批量抓取时，使用 `smart_fetch` 或 `smart_batch_fetch`。

独立接口只发送工具参数，不附送对话、用户原问或图片。设置 `DEEPSEEK_SEARCH_BACKEND=server` 后，只有搜索会改为通过额外的 DeepSeek 模型调用执行。`DEEPSEEK_SEARCH_MODEL` 默认 `deepseek-flash`。这种方式由模型决定是否搜索、用什么词搜索，不能指定返回条数。

截至 2026-12-27，独立搜索和抓取均按成功且有结果的请求计费，中国区为每千次 5 元，美元价每千次 0.75 美元。服务端工具本身不另收费，额外的模型调用和检索结果消耗模型 Token。费用展示只作估算。

协议依据：[搜索](https://api-docs.deepseek.com/zh-cn/guides/search/)、[抓取](https://api-docs.deepseek.com/zh-cn/guides/fetch/)、[Messages 服务端工具](https://api-docs.deepseek.com/zh-cn/api/create-message/)、[计费](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)。从仓库根目录运行 `node extensions/tests/run.mjs deepseek-search` 验证本地实现；测试不调用真实服务。
