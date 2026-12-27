# 本机 Pi 插件评估与维护建议

2026-12-27（UTC） · Pi 1.12.0 · Arch Linux / KDE Wayland · Node 26.15.1 · Bun 1.4.5

**建议保留社区维护的子代理调度、Hashline 编辑和通用界面，本地负责会话投影、Codex 协议和少量有明确边界的适配。** 对机主的长程开发工作，最重要的是子代理拿到正确的任务和权限，编辑可以核对与撤销，压缩后还能找回依据。把这些功能放在同一插件中，不能消除会话、文件或模型之间的边界。

本机资源加载器注册了 **11 个本地入口、8 个 npm 插件和 4 个 Pi 内置入口**，另有 1 个 npm 包仅作为图片组件库。加载未报告错误或警告，未发现重复注册的工具名。`settings.json` 的 `packages` 没有列出所有自动发现的入口；磁盘中保留的 npm 包也不一定启用。注册、当前模型可调用、外部服务可用是三件不同的事。

## 哪些值得常驻

| 组件 | 本机价值和依赖 | 维护建议 |
|---|---|---|
| `pi-codex-native` | 默认模型的请求、持续模式、原生压缩、音频、联网和额度。与上下文管理、底栏、缓存改写均有交互。 | **核心，本地维护**。额度查询与账号校验共用同一客户端；不再运行另一个额度插件。 |
| `context-manager` | 长任务的折叠、召回、压缩恢复与用量提醒。识别子代理通知和终态，也读取编辑工具的完成记录。 | **核心，本地维护**。以 Pi 的分支投影为准，不接管子代理调度。 |
| `@gotgenes/pi-subagents` | 调度、前后台执行、提问、继续任务和独立会话。 | **核心，社区维护**。固定已验证版本，保留一份适配系统提示和可选历史继承的补丁。 |
| `pi-hashline-edit-pro` 与 `hashline-apply-patch` | 前者提供锚点、冲突检测和撤销，后者让支持原生补丁的模型共享编辑记录。两个入口共享写入和撤销实现。 | **核心，配套维护**。上游负责编辑器，本地保留补丁入口。升级须一起验证。 |
| `00-local-deps.ts` | 只在启动时检查本地扩展的直接运行依赖，安装时序决定冷启动能否成功。 | **本机必要**。只检查受信任的用户扩展目录，不承担 npm 插件升级或损坏依赖修复。 |
| [session-retention](session-retention/README.md) | 限制本机主会话和子代理 JSONL 的总大小。与上下文压缩独立。 | 本地维护。默认 2 GiB，超过时按最后修改时间清理旧记录，保护活跃会话和最近 24 小时的文件。用 `/session-storage` 查看。 |
| `image-input` 与 `pi-image-paste` | 拖图、截图、原图选择和预览。需要独占主输入框。 | 本地掌握输入和发送规则，固定使用社区包的剪贴板、格式识别和预览组件。 |
| `agent-smart-fetch` | 已知 URL 的本机提取、批量处理和下载。可独立使用。 | 保留本地版本。`maxChars` 限制返回正文，不限制整批下载量；大页面宜分批。 |
| `deepseek-search` | 跨模型的公开网页搜索和远端抓取，不依赖 Codex。 | 本地维护文本接口；与本机抓取器分开，避免混淆外发数据和计费。 |
| `pi-cache-optimizer` | 多提供商请求兼容、缓存时长和统计。会改写部分请求，影响快照采集。 | 保留社区版。只使用 Codex 时优先评估实际节省与额外请求，不能以命中率代替总成本。 |
| `pi-cc-extensions` | 底栏、紧凑显示与工具渲染。会接管部分工具自带的展示。 | 保留社区版，关闭编辑器前缀。若某个工具的引用或详情不便查看，优先将它排除在统一渲染之外。 |
| `message-editor` | 空闲时用 `/edit` 修订消息，与折叠共用 Pi 投影；不占常驻输入框。 | 按使用频率保留。空闲保存和聊天区同步依赖 Pi 私有接口，是升级后优先检查的本地插件。 |
| `effort-alias.ts` | `/effort` 是 `/thinking` 的别名。为复用补全和提交处理器，启动时临时切换编辑器。 | **最先可精简的本地功能**。若已习惯 `/thinking`，别名的维护成本高于新增能力。 |
| `last-llm-time.ts` | 独立状态键，显示最近一次助手消息结束时间，包括工具调用前的中间轮。 | 成本低，可保留。不能据此判断整个任务已完成。 |
| `@juicesharp/rpiv-todo` | 长任务清单，按会话和分支恢复。与子代理状态相互独立。 | 保留。创建时固定为 `pending`，开始工作时另行更新。 |
| `@juicesharp/rpiv-ask-user-question` | 有界面的会话可向机主询问；子代理询问主代理另用 `ask_parent`。 | 独立可选。机主离开时，方向问题记入决策文档，不用问卷阻塞其他任务。 |
| `@upstash/context7-pi` | 按库和版本检索技术资料。与一般网页搜索互补。 | 按需保留社区版。版本或协议有争议时以当前官方文档和实际安装源码为准。 |
| `@avifen/computer-use-linux` | Linux 专属桌面能力。常驻加载器按需开放动作，首次执行才需要原生进程。 | 保留社区版和本机 KDE 操作说明。没有桌面工作时无需启用全部动作。 |

收益明显低于成本的主要是**重复入口**：第二个常驻额度轮询器、只为 `❯` 占用主编辑器的前缀、与本地工具重名的 DeepSeek 原版、以及每次派发都复制父对话。现行配置不启用这些行为。独立的时间显示、问卷和专业检索即使低频，也没有同样的冲突成本。

Pi 内置的 `llama.cpp`、`codemode`、`tool-search` 和 `mcp` 不计入 npm 清单。`codemode` 可将实际调用放在嵌套记录中，文件追踪需要识别它；`tool-search` 的动态声明会进入会话历史；另配同一桌面 MCP 服务可能带来重复工具。仅凭内置入口存在，不能推断服务正在运行。

## npm 维护与质量

版本来自安装包和 npm `dist-tags.latest`，发布时间取 [npm registry](https://registry.npmjs.org/) 的 `time`。下表日期均在 2026 年，近 90 天只统计正式版；仓库日期为默认分支最近相关提交，单仓多包按插件目录查。每行包名链接到对应的发布元数据，提交日期链接到仓库记录。维护判断同时考虑发布分布、提交内容和源码行为，不采用 star 数。

| 直接使用过的 npm 包 | 本机 / 最新 | 最新发布 | 90 天内版本数 | 最近提交 | 工程判断 |
|---|---|---|---:|---|---|
| [pi-hashline-edit-pro](https://registry.npmjs.org/pi-hashline-edit-pro) | 7.2.1 / 同版 | 11-29 | 31 | [11-29](https://github.com/YuGiMob/pi-hashline-edit-pro/commit/aae35f5e7f) | 持续维护，近期处理中文标识符、锚点池和搜索行为。冲突检测有价值，内部写入接口不是兼容承诺。 |
| [@gotgenes/pi-subagents](https://registry.npmjs.org/@gotgenes%2Fpi-subagents) | 27.0.0 / 同版 | 12-12 | 28 | [12-23](https://github.com/gotgenes/pi-packages/commit/d29a28a8b1) | 活跃。最近一笔为文档；本版修订项目可信状态传递。生命周期处理较完整，但系统提示裁剪落后于 Pi 1.12。 |
| [@juicesharp/rpiv-ask-user-question](https://registry.npmjs.org/@juicesharp%2Frpiv-ask-user-question) | 2.16.0 / 同版 | 11-26 | 17 | [11-26](https://github.com/juicesharp/rpiv-mono/commit/7c669d0837) | 持续维护，近期修复回执渲染崩溃。有输入校验和无界面保护，交互取消未完整接入调用信号。 |
| [@juicesharp/rpiv-todo](https://registry.npmjs.org/@juicesharp%2Frpiv-todo) | 2.16.0 / 同版 | 11-26 | 17 | [11-26](https://github.com/juicesharp/rpiv-mono/commit/b574d476c1) | 持续维护，修过子会话影响前台任务的问题。快照恢复可靠性优先于存储量，大清单频繁更新会增加历史体积。 |
| [pi-deepseek-search](https://registry.npmjs.org/pi-deepseek-search) | 1.2.2 / 同版 | 10-17 | 5 | [10-17](https://github.com/bxff/pi-deepseek-search/commit/5b5f3f3f34) | 5 次发布集中在同一天。有重试和取消，但凭据回退、输出体积和接口限制不适合本机。停用原入口。 |
| [@upstash/context7-pi](https://registry.npmjs.org/@upstash%2Fcontext7-pi) | 0.1.3 / **0.2.0** | 11-24 | 2 | [11-24](https://github.com/upstash/context7/commit/e67df84541) | 有维护。本机版部分 HTTP 错误作为普通文本返回，缺插件级超时和取消。新版改变版本参数传法，升级前应核对工具说明。 |
| [@avifen/computer-use-linux](https://registry.npmjs.org/@avifen%2Fcomputer-use-linux) | 0.7.77 / 同版 | 12-25 | 11 | [12-25](https://github.com/agent-sh/computer-use-linux/commit/44335de68e) | 活跃但发布历史短。近期修复窗口定位、超时和分页。按需加载、错误转换和清理有明确实现；原生二进制另行核验。 |
| [pi-cache-optimizer](https://registry.npmjs.org/pi-cache-optimizer) | 2.10.14 / 同版 | 12-24 | 35 | [12-24](https://github.com/jiangge/pi-cache-optimizer/commit/25354ddcb7) | 活跃，持续适配 Pi。请求改写有条件限制，但进程环境变量和预热决策会影响其他模块。 |
| [pi-cc-extensions](https://registry.npmjs.org/pi-cc-extensions) | 1.0.28 / 同版 | 12-27 | 34 | [12-27](https://github.com/minuque/pi-cc-extensions/commit/d8136b1570) | 活跃。近期处理渲染重入和慢 Git 查询。私有渲染适配较多，升级成本高于纯工具插件。 |
| [pi-image-paste](https://registry.npmjs.org/pi-image-paste) | 1.0.0 / 同版 | 06-11 | 0 | [公开仓库不可查](https://github.com/tuanhung303/pi-image-paste) | 三个版本均在 06-11 发布，维护证据最弱。原编辑器提前压缩图片并操作内部状态，仅复用固定版组件。 |
| [@calesennett/pi-codex-usage](https://registry.npmjs.org/@calesennett%2Fpi-codex-usage) | 0.1.14 / 同版 | 08-26 | 0 | [10-03](https://github.com/calesennett/pi-codex-usage/commit/32a6fb31c3) | 近期提交为认证说明，功能迭代较慢。支持窗口变化和并发合并，但无显式请求超时，其他模型下也轮询。停用。 |

11 个 `latest` 均未标记弃用。可查询的上游仓库均未归档；几个月没有发布不足以认定无人维护。逐包核对下载包与本机锁文件的 SHA-512，再比较发行包中的 JS、TS、JSON、技能文件与安装副本。已知差异集中在子代理的 `context.ts`、`types.ts` 和 `prompts.ts`，可由[同一份补丁](context-manager/compat/pi-subagents-27.0.0.patch)解释。这个范围不含所有传递依赖、原生二进制或上游完整测试。

## 子代理：主任务交代意图，子任务按需核实

**默认新会话，不复制旧对话。** 子代理仍有项目规则、角色说明、自己的模型、工具和技能。父会话临时隐藏的工具不等于子会话禁止使用的工具；`tools: "*"` 不是沙箱。子会话重新加载扩展，复用部分运行时注册，但有自己的会话 ID、记录和模型运行时。限制工具与禁止某个包初始化是两件事。

派发时最容易漏掉的是从源码看不出的选择依据。例如，“实现图片原图开关”还需要说明“不可关闭全局缩放，超限时告知机主，不静默降为小图”。[主代理规则](../AGENTS.md)和[通用子代理定义](../agents/general-purpose.md)分别要求交付这些例外、核对假设。运行中用 `steer_subagent` 传递新约束；代理因 `ask_parent` 停下时，用 `resume` 回答。独立审查只交付目标和证据，不预设答案。多路写入难以按文件隔离时，主代理按授权范围分配 `git worktree`，统一审查、合入和清理。

确需原话时，主代理指定父会话路径、当时的叶节点和消息 ID。子代理通过[只读脚本](context-manager/README.md#子代理按需查看父会话)取得该分支上可见的用户或助手正文，不读取文件末尾猜测分支。返回上限为 4,000 个 UTF-16 代码单元；遇到截断、未落盘、消息已不可见或不知缺哪条时，由主代理补充。脚本限制输出内容，不改变进程已有的文件权限。

### 为什么不为 KV 命中复制历史

缓存命中可以少计算一段相同的前缀，但旧内容仍占上下文窗口，也仍参与模型判断。即使只发送增量，服务端续接的历史也会影响后续每一轮。独立实现、排查或审查通常只需要少量约束和当前文件；连续追问同一子任务时，适合恢复该子代理的会话。

- `inherit_context` 并非 `/tree`。本机补丁将投影后的用户、助手文字和压缩摘要拼成最多 24,000 个 UTF-16 代码单元的历史正文，放在子任务之前。工具结果、KV 状态和 Codex 服务端窗口不会随之复制。
- [OpenAI 提示缓存](https://developers.openai.com/api/docs/guides/prompt-caching)需要可复用的前缀。工具声明、提示顺序、模型或历史修订发生变化都可能缩短命中部分。相同缓存键不保证命中。本机 [Codex 请求构造](pi-codex-native/src/provider/request-body.ts)使用 `store: false`，缓存键来自会话 ID；不应伪造父会话 ID 来共享续接状态。
- 公开 [Responses 压缩接口](https://developers.openai.com/api/docs/guides/compaction)允许把独立压缩返回的完整窗口作为后续输入，这与用 `previous_response_id` [延续连接](https://developers.openai.com/api/docs/guides/websocket-mode)不同。本机 `openai-codex` 使用 ChatGPT 后端。[本地检查点](pi-codex-native/src/compaction/window-checkpoint.ts)校验提供商、API 和端点，只说明客户端能构造回放，不能证明服务端承诺多个 Pi 会话可并发共用同一压缩点。没有把这种假设写入调度逻辑。

### 长任务与恢复

`context-manager` 在估值达到 200k、400k、600k、800k 时提醒模型。跨过多个档位只报最高档，按分支去重，完整压缩后重新计数。提醒随自然请求到达，不增加聊天轮次，也不承诺最后一轮结束后模型已读。窗口较小时可能先压缩，因而不会触发高档提醒。

只有一条用户要求的长任务，`totalFoldableTokens` 为零仍可能有大量可整理结果。`context_status` 中的 `groups` 和 `totalGroupTokens` 单独列出这部分。合成 100 组调用、在第 99 组后加入子代理通知时，修正后能找到 100 组，而非仅最后一组。通知和纯工具增删声明两侧各自闭合的结果可以整理，不能跨通知拼接调用和结果。纯推理、未闭合调用、受保护材料没有合适切点时，保留原文，交给正常压缩处理。

后台启动回执只证明已经派发。恢复时以本分支的 `subagents:record` 核对终态，兼顾并行工具导致的轮询结果延迟落盘，旧终态不能证明新的 `resume` 已完成。终态也不证明修改正确或主代理已接收结果。`todo` 只记录工作进度，不替代子代理的完成记录。

## 哪些功能合并，哪些只做适配

**同一类额度只保留一个轮询器，主输入框只使用一个编辑器。** [Codex 额度](pi-codex-native/README.md#codex-allowance)复用 Native 的鉴权和解析，只在符合条件的订阅 TUI 中轮询剩余额度；后台不查重置积分。`/codex usage` 提供详情。持续模式在原生和 CC 底栏替换思考等级，不修改 Pi 偏好。Pi 1.12 没有单独替换等级标签的公开接口，因此只包装当前底栏容器实例，布局不兼容时回退为独立状态。CC 窄屏可能先截断状态，可用 `/ccstyle` 将 `codex-usage` 单列。

[图片输入](image-input/README.md)统一处理拖放、剪贴板和发送前的选择。看到 `[小图#…]` 才表示已附图；F7 切换整条消息，F8 转换独占末行的路径。小图最长边 1024 像素。原图按当前模型做字节预检，不关闭全局自动缩放。超限时拒绝发送并允许改选小图。原图是附图时的文件或剪贴板字节，不承诺服务端不再处理。预览便于核验发送内容；缓存有上限，不另建持久图片库。

**功能近似但数据去向不同的工具保持独立。** Codex 的 `web__run` 适合带原生引用的查证；`smart_fetch` 从本机访问目标，指定自定义头时拒绝自动 HTTP 跳转，页面跳转和备用链接仅在同源时保留自定义头。DeepSeek 的 `web_search` 和 `web_fetch` 把搜索词或公开 URL 交给第三方。Context7 专用于库文档。无需让一个工具在失败后自动改用另一家服务。

[本地 DeepSeek](deepseek-search/README.md)沿用 MIT 原作并按[搜索](https://api-docs.deepseek.com/zh-cn/guides/search/)、[抓取](https://api-docs.deepseek.com/zh-cn/guides/fetch/)与[计费](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)文档维护。原版找不到专用凭据时会尝试 `ANTHROPIC_AUTH_TOKEN`，存在误投其他厂商令牌的条件，未发现实际误发证据。本地版只用官方 DeepSeek 提供商或 `DEEPSEEK_API_KEY`，不跟随 API 重定向，限制返回正文并清理终端控制字符。独立搜索支持合并域名条件后最多 10,000 个 Unicode 字符和 1～50 条结果。独立接口按成功且有结果的请求计费；可选的模型端检索还会消耗模型 token。

**跨插件协议宜小，不宜复制整个上游。** Hashline 补丁入口会用到上游私有的写入、锚点和撤销实现。实际子会话完成了补丁修改、锚点编辑、单步撤销，以及折叠再召回。保留共享记录比另写一套撤销机制更可靠。多文件补丁会先预检，但不是整体事务；新建文件不支持单文件撤销。若上游频繁破坏这些接口，优先争取公开写入接口，再考虑维护派生包。

Codex、缓存优化器和上下文管理按顺序处理请求。默认 Codex 压缩由 Native 执行，手动 `-c` 和 `-nc` 由上下文管理处理。预热决策的最后一个显式返回值会生效；在特定零价配置下，优化器有可能覆盖 Native 的停止决定。本机 Codex 模型未确认触发该条件，不为此调换整个请求处理顺序。

## 换机、升级与验证

`settings.json`、`pi-cc-extensions.json` 和安装目录不随 Git 提交。下面是本机用户级加载配置，迁移时与已有配置合并。Windows 省略 Linux 桌面包。`00-local-deps.ts` 必须位于显式 `extensions` 首位；`context-manager` 则有意放在缓存优化器之后。DeepSeek、图片输入与会话容量管理由本地目录自动发现。

```json
{
  "extensions": ["./extensions/00-local-deps.ts"],
  "packages": [
    "npm:pi-hashline-edit-pro",
    "npm:@gotgenes/pi-subagents@27.0.0",
    "npm:@juicesharp/rpiv-ask-user-question",
    "npm:@juicesharp/rpiv-todo",
    "npm:@upstash/context7-pi",
    "npm:@avifen/computer-use-linux",
    "npm:pi-cache-optimizer",
    "./extensions/context-manager/index.ts",
    "npm:pi-cc-extensions",
    { "source": "npm:pi-image-paste@1.0.0", "extensions": [] }
  ]
}
```

- 在 `pi-cc-extensions.json` 中设 `"enableEditorPrefix": false`。图片组件库须位于同一 Pi 配置目录的 `npm/node_modules`。`extensions: []` 只禁用原编辑器，不卸载该库。
- `00-local-deps.ts` 需要可运行的 npm，Windows 使用 `npm.cmd`。把它放在 `packages` 首位仍晚于自动发现的静态导入。隔离 CLI 用真实离线 npm 和全新目录验证，放入显式 `extensions` 后首次会话即可使用新安装的依赖。安装失败、传递依赖损坏或手工指定更早的 `-e` 入口不属于这个保证。
- 子代理重装后按[兼容补丁说明](context-manager/README.md#子代理兼容补丁)核对历史投影和系统提示两处，再重启 Pi。Hashline、CC 或 Pi 本体升级时，优先复核补丁撤销、主输入框、底栏及压缩恢复。固定版本不会自动修复上游问题，仍需定期检查新版本。
- Linux 剪贴板需要 `wl-paste` 或 `xclip`，Windows 依赖 PowerShell。`wreq-js` 2.3.1 仅提供 Windows x64 原生绑定，`web__run` 需要[单独的 Windows 可执行文件](pi-codex-native/README.md#web__run-on-windows)。已验证 Linux 隔离终端、Windows 路径与按键模拟；未在 Windows 真机验证桌面交互。图片使用合成文件，额度和 DeepSeek 使用模拟服务，未用真实账号验证远端响应。
- 日常回归从仓库根目录用 `node extensions/tests/run.mjs image-input` 等单套件命令，多个套件可并列。跨插件改动收尾时执行一次 `node extensions/tests/run.mjs`。入口按套件分配 Node 或 Bun，不要求两个运行时重复执行全部用例。
