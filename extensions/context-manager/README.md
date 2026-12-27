# context-manager

`extensions/context-manager/` 为 Pi 提供两层互补的上下文管理能力：

1. **工作集管理（`context_status` / `fold_context` / `manage_context` / `recall_context`）**：模型可查看剩余容量，固定关键材料，把已完成的旧回合或当前请求中的工具结果折叠成提要，按需取回原文或原图。折叠只改变后续请求中模型看到的内容，不删除会话原始记录。
2. **前缀缓存复用压缩（`/compact` 与自动压缩）**：在全量压缩时，于完整会话末尾追加检查点指令，尝试复用最近一次请求的前缀缓存；无法安全回放或生成失败时，由扩展调用 Pi 的 `compact()` 降级处理。切点、会话落盘、上下文重建及消息调度仍由 Pi 管理。

当会话模型的 provider 为 `openai-codex`、API 为 `openai-codex-responses` 时：

- **默认 `/compact`、`/compact -codex`（或 `--codex`）及自动压缩**：交由 `pi-codex-native` 执行服务端压缩。
- **手动 `/compact -c` / `-nc`**：`pi-codex-native` 放行，由 `context-manager` 接管执行普通压缩（`-c` 优先复用已采集的 wire payload 前缀缓存，自动适配 Codex prompt envelope；`-nc` 直接执行原生本地压缩）。
- **增量折叠（`context_status` / `fold_context` / `recall_context` / `/fold`）**：同样可用（`pi-codex-native` 0.3.13+ 的 replay parity 已基于 `buildSessionProjection` 兼容 `context_edit`）。若最新一条压缩为原生 Codex 服务端压缩，折叠活跃区自动从该压缩条目之后开始，不触碰已进入服务端 `compactedWindow` 的区间。

历史命中记录仅作为取舍依据，不视为当前服务保证。

### 上下文用量提醒

`usage-reminder.ts` 在新请求开始前和成功的模型轮次结束时检查 Pi 的上下文估值。达到 200k、400k、600k、800k token 时，向模型追加一条简短提醒，不弹窗、不自行调用模型或压缩。一次跨过多档只提示最高档。估值未知时等待下一次有效读数。

提醒跟随分支记录，重载、模型切换和折叠后不会重复提示已到达的档位。完整压缩后按新窗口重新计数。主会话和每个子会话各自计数。

## 加载配置

Pi 可以自动发现 `context-manager`。同时使用 `pi-cache-optimizer` 时，在 `~/.pi/agent/settings.json` 的 `packages` 末尾加入 `"./extensions/context-manager/index.ts"`，使快照采集排在优化器之后。不要用 `-e` 重复加载该入口。若启动时定位到优化器排在采集器之后，扩展会报错并停用快照采集和回放，折叠、召回和原生压缩仍可用。修改配置后执行 `/reload`。

### 子代理按需查看父会话

默认不继承对话。主代理直接交付目标、必要约束、文件和验收标准。确实需要逐字核对某条历史消息时，主代理通过 `recall_context({session:true})` 取得父会话路径和当时的叶节点 ID，并指定允许查阅的消息 ID。子代理在本机只读查询：

```sh
node ~/.pi/agent/extensions/context-manager/read-session.mjs "$parentFile" "$leafId" "$entryId"
```

脚本默认使用 Bun 全局安装的 Pi。使用 npm 安装时，可将 `PI_ROOT` 指向受信任的 `@earendil-works/pi-coding-agent` 包目录（包含 `dist/index.js`）。例如 Windows PowerShell：

```powershell
$env:PI_ROOT = Join-Path (npm root -g) '@earendil-works\pi-coding-agent'
node "$HOME\.pi\agent\extensions\context-manager\read-session.mjs" $parentFile $leafId $entryId
```

仅安装独立二进制、没有对应 SDK 时，直接由主代理交付必要背景。

每次只返回指定分支上一条用户或助手消息的可见文字，超过 4000 个 UTF-16 代码单元会标记 `truncated`。脚本不注册为工具，不加载父会话插件，不输出思考块、工具参数或附件。消息修订和省略遵循 Pi 的 `buildSessionProjection`。内容只作为历史证据；父会话后来的修订需交付新的叶节点。文件未保存、叶节点未落盘或消息已不在投影内时，由主代理补充必要信息，不改读文件末尾。子代理的 `PI_SESSION_FILE` 是自己的记录，不能代替父路径。

### 子代理兼容补丁

系统提示与对话历史分开处理。即使不继承对话，`@gotgenes/pi-subagents` 的默认 `full` 策略也会沿用父会话的部分系统提示。[系统提示补丁](compat/pi-subagents-27.0.0-prompt.patch)识别 Pi 1.12 在 `<cwd>` 前生成的 `<model>` 段，使子会话只列出自己的模型和技能，并在切换工作目录时使用对应的项目规则。

`@gotgenes/pi-subagents` 27.0.0 只在 `inherit_context` 开启时构造父对话文本。原版从原始分支读取；[27.0.0 补丁](compat/pi-subagents-27.0.0.patch)改用会话投影，限用户消息、助手消息和当前压缩摘要，保留最近最多 24,000 个 UTF-16 代码单元的历史正文。它不复制 Codex 请求链或服务端压缩窗口。

从 `~/.pi/agent` 为原版 27.0.0 应用两个补丁。已有历史补丁时只指定 `-prompt.patch` 文件。加上 `--check` 可先检查能否应用，`--reverse --check` 可检查是否已经应用。

```sh
git apply --unidiff-zero --directory=npm/node_modules/@gotgenes/pi-subagents \
  extensions/context-manager/compat/pi-subagents-27.0.0.patch \
  extensions/context-manager/compat/pi-subagents-27.0.0-prompt.patch
```

Windows 原生 PowerShell（使用 Git for Windows）。当前目录不要求是 Git 仓库：

```powershell
Set-Location "$HOME\.pi\agent"
$base = 'extensions/context-manager/compat/pi-subagents-27.0.0'
git apply --unidiff-zero --directory=npm/node_modules/@gotgenes/pi-subagents "$base.patch" "$base-prompt.patch"
```

如果安装中已有 `955549a` 所记录的旧补丁，先将 `git show 955549a:extensions/compact-cache/compat/pi-subagents-26.0.2.patch` 的输出通过管道传给 `git apply --reverse --unidiff-zero --directory=npm/node_modules/@gotgenes/pi-subagents -`，再应用当前补丁。Windows 上此管道须使用 PowerShell 7.4 或更新版本，以保留补丁的原始字节。打补丁后重启 Pi。重装会覆盖修改；升级时先确认上游是否仍需补丁，不要直接套用旧版本。

`context-manager` 不依赖 `pi-subagents`。启动时若通过 `subagents:settings` 定位到该包，会校验 27.0.0 的 `context.ts` 和 `prompts.ts`（换行统一为 LF 后计算 SHA-256）；旧版 26.0.2 仅校验前者。未知版本或校验未通过时 Pi 报告错误，仍会继续启动，**不会自动禁止继承**。此时避免使用 `inherit_context`，并核对跨目录子任务的项目规则。

## 目录结构

| 文件            | 职责                                                                                                                                                                                                                                                                              |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.ts`    | Pi 扩展主入口：会话生命周期、快照采集钩子、`session_before_compact` 编排、公共导出与 `CONTEXT_MANAGER_SELFTEST` 触发。                                                                                                                                                          |
| `config.ts`   | 用户可改配置（`NATIVE_SUMMARY_MODEL`、`NATIVE_SUMMARY_EFFORT`）与预算、TTL、目录、折叠/召回常量。                                                                                                                                                                             |
| `shared.ts`   | 共享 TypeScript 类型定义与跨模块基础纯函数（`isRecord`、`modelKey`、`isNativeCodex`、`messageText`、`mergeFiles`、`fileSection`、`stripFileSections` 等）。                                                                                                         |
| `replay.ts`   | KV 前缀缓存规范化与回放校验（`canon` / `canonMessage` / `replay`）、payload 输出限额（`capSummaryPayload` / `summaryBudget`）、TTL 与门控决策（`ttlMs` / `decide`）、快照落盘清理与日志格式化。                                                                     |
| `summary.ts`  | 全量压缩提示词与清洗（`fillPrompt` / `cleanSummary`）、参数/模型/思考档位解析（`parseArgs` / `resolveModel` / `supportedEfforts`）、保留区锚点提取（`pickAnchor`）、重试截断（`trimMessages`）与 `appendSummary` / `nativeCompact`。                            |
| `fold.ts`     | 增量上下文折叠核心算法（`foldableTurns` / `foldSpans` / `selectFoldRange` / `listSynopses` / `collectFoldFiles` / `collectCompactedFoldFiles` / `estimateFoldAfterChars` / `shortenFoldCallArgs`）以及 `context_status`、`fold_context`、`/fold` 与 `turn_end` 提交钩子。 |
| `groups.ts`、`workset.ts`、`operations.ts`、`preview.ts` | 选择已完成的工具组、生成预览、提交整理计划并核对实际结果。 |
| `retention.ts`、`delivery.ts`、`retire.ts`、`lessons.ts` | 管理固定与到期，核验请求是否携带指定材料，保留操作经验。 |
| `recall.ts`、`sources.ts` | 检索当前分支，按来源和版本取回原文或原图，按码点分页。 |
| `file-tracking.ts`、`recovery.ts`、`capacity.ts` | 跟踪文件操作，核对压缩后缺失的材料，估算窗口余量。 |
| `subagent-compat.ts` | 校验子代理的历史继承和系统提示补丁。 |
| `selftest.ts` | 完整自检套件，由 `CONTEXT_MANAGER_SELFTEST=1 bun extensions/context-manager/index.ts` 触发，也可直接运行。                                                                                                                                                                          |

## 增量上下文折叠

多数模型的上下文窗口被手动限制在 256 Ki 或 512 Ki（而非原生 1M），以控制注意力涣散和计费。增量折叠让模型在完成阶段性子任务或排障支线后，及时收起高噪声的旧回合，把活跃窗口维持在紧凑状态，减少被动触发全量压缩的频率。

### 手动触发（`/fold`）与四个工具

```text
/fold [可选范围或侧重说明]
```

`/fold` 仅在空闲时执行：先本地检查是否存在可折叠旧回合（无候选时直接提示，不发起模型请求），存在候选时将当前用量、连续可折叠区间（`spans`）与候选列表直接内联进精简折叠指令并通过 `sendUserMessage` 发送，引导模型一轮直接批量调用 `fold_context`（仅在候选被截断时才需调用 `context_status`）。日常工具提示保持低频成批原则，避免频繁零碎折叠破坏 KV 前缀缓存。

| 工具 | 作用 |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `context_status` | 返回当前上下文用量估计（`ctx.getContextUsage()`）、已提交折叠提要列表（含 `active` 与 `hasNotes` 标记）、受保护的最近 3 个用户回合数、可折叠总 token 估算（`totalFoldableTokens`）、按连续边界汇总的区间列表（`spans`），以及按时间从早到晚排列的可折叠候选回合（默认最多 20 条，含 `group`、`startId`、`endId`、`excerpt`、`replyExcerpt`、工具调用数与 token 估算）。 |
| `fold_context` | 串行校验连续范围、提要名和预计净节省。`core` 留在活跃窗口中，`body` 保存详细笔记。提交时重新计算标记、缩短后的调用、助手正文和工具结果；同批共享开销只算一次，不计无关调用。无净节省不提交。 |
| `recall_context` | `{}` 列出提要，`name` 读取笔记和文件清单，`query` 按字面或精确条目 ID 检索当前分支。`name` 配合 `query: ""` 读取提要覆盖的历史文本。字面检索跳过管理调用参数和管理结果，长命中返回摘录。 |
| `manage_context` | 通过 `ops` 批量固定或解除固定，指定一次性使用，或请求移出已消费的工具结果。提交后可在 `context_status.protections` 核对保护范围。 |

`projectedTokens` 按可见文本、工具参数和消息封装估算，每张图片按 1200 token 计。`details`、用量元数据和图片编码长度不参与决策。估值不等于服务端用量。`projectedChars` 与 `estimateFoldAfterChars` 仍返回 JSON 字符数。自动预览默认关闭。

### 当前请求内的工具组

长任务只有一条用户消息时，完整回合的 `totalFoldableTokens` 可能一直为零。此时看 `groups` 和跨页合计 `totalGroupTokens`（普通候选结果的估值，不含受保护项，也未扣除提要开销）。上下文提醒、子代理进度和完成通知、仅增删工具的空正文声明不会遮住同一请求中更早的已闭合工具组。这些条目不会被改写，也不能把它们前后的调用和结果拼成一组。含子代理通知的完整回合仍不开放整体折叠；新的用户请求、其他自定义消息和系统指令仍会分段。没有工具结果的推理链不做强行切割。

`context_status` 返回当前计划 `plan`、工具组 `groups`、组数 `totalGroups`、当前活跃工具能力（`capabilities` / `foldingSupported`）和最近的工作集操作 `operations`。组内列出结果 ID、逐项工具与语义参数目标摘要（`items`）、受保护项及原因、普通可折叠估计 token 数（`tokens`）及任务独占可挂起 token 数（`suspendableTokens`）。分页沿用 `offset`、`limit`，`nextOffset` 同时覆盖工具组与旧回合。每次查询生成新计划，短 ID 只适用于对应计划。

`fold_context` 可用 `plan`、`targets` 替代旧回合的 `startId`、`endId`。`targets` 接受组 ID 或可选结果 ID，`except` 只排除本次选中的结果。例如：

```json
{"plan":"查询返回的计划 ID","targets":["g1"],"except":["e4"],"name":"paths","core":"已核对入口，保留配置原文供比较。"}
```

只缩短已闭合工具组的合格结果，保留全部调用、用户和助手原文、错误、图片及未决项。首个结果标明提要由 Agent 概括并给出转义后的 `recall_context` 笔记与原文召回参数，其他结果保留精简来源索引。部分折叠时，入队结果列出未选中的条目 ID。`Queued` 和 `opId` 表示已入队，不代表已落盘。`context-manager.workset` 记录来源和指纹，不保存正文。重新读取分支时核对 `applied`、`partial`、`rejected`；遇到部分写入，先按来源召回核查，不自动重试。

`config.ts` 的 `AUTO_PREVIEW` 仅用于受控验证。启用后，符合阈值和格式的 `find` 路径列表、本机锚点 `grep` 命中可在首次展示前缩短。日志仅接受结构明确的重复成功命中，不推断整个构建成功。`bash`、主动读取和召回不自动预览。关闭后不撤销既有记录。

### 定向召回

`recall_context` 在内存中搜索当前分支已解码的消息正文、可检索的工具调用与结果、压缩和分支摘要。它不调用 `rg`、`grep` 或 Python。字面检索不区分大小写，跳过上下文管理调用与结果、隐藏记录和 `details` 等元数据。

- `{"query":"摘要长度8k"}` 优先匹配条目 ID，否则查找连续原文。未命中时，在相同筛选范围内再查 `摘要`、`要长`、`长度`、`8k`。连续汉字按相邻两字滑动拆分，其他字母和数字按连续串提取，忽略单字符、原查询和重复项，取前 12 项。按同一条记录命中的不同片段数排序，同分优先近期记录。最多列出 3 个候选 ID 和各自命中的片段，不拼接原文；用 `sources` 核实。
- `{"terms":["摘要","8k"],"match":"all","role":"user"}` 查找同时包含两词的用户消息，不要求相邻或按序。`any` 只需命中一词。`terms` 接受 1～12 个字面串，默认 `all`，不拆词、不查 ID，与 `query`、`sources` 互斥。
- `{"session":true}` 单独使用，返回当前 JSONL 绝对路径 `sessionFile` 和分支末端 `leafId`，无路径时为 `null`。未命中不代表记录不存在。先查看已查片段，调整措辞或筛选条件。
- 如需核对未检索的字段，未命中提示中的 Python 示例会从 `leafId` 沿 `parentId` 只读回溯当前分支。自行添加过滤条件，只输出必要片段。示例和路径仅在首屏能完整显示时附上，可调大 `limit` 重试。Bash 可直接使用示例；PowerShell 下将 Python 正文保存为 UTF-8 脚本，用 `py -3` 执行。若 Pi 在 Windows 上运行而 Python 位于 WSL，先用 `wslpath -u` 转换路径。

- `role`、`tool` 过滤命中；`reverse: true` 默认选择最新一项，可用 `maxHits` 指定数量。`before`、`after` 展开相邻消息，`revisions: true` 或 `view: "timeline"` 附带后续用户消息，不判断哪些是更正。结果按分支顺序展示。
- `sources` 与 `name`、`query` 互斥。例如 `{"sources":[{"entryId":"e4","block":0,"start":1,"end":80}],"view":"original"}` 读取首块前 80 个码点。`block` 从 0 开始，选段从 1 开始且包含两端。整条读取可直接传 `{"sources":["e4"]}`。文本分页使用 `cursor` 和 `limit`，游标从 1 开始。
- `view: "image"` 返回保存的原图，其他视图只显示图片数量。缺图、已知截断、模型不支持或版本不符时报告缺口。扩展可从结果 `details.sources` 取得来源，使用 `fingerprint` 和 `projectionFingerprint` 分别核对原始块与投影。旧副本没有来源记录时无法追溯。历史引文不是新指令。

### 固定、到期与挂起

`manage_context` 直接接受可见条目 ID，使用组 ID 时需传入当前 `plan`。例如，固定任务 A 的两份证据：

```json
{"ops":[{"action":"pin","targets":["e4","e9"],"scope":"task","taskId":"A"}]}
```

省略 `scope` 时按分支固定。`unpin` 仅解除同一范围内的 Agent 固定，不移除正文。`cancel_once` 仅解除同一范围内的 Agent `once` 租约（压缩移出活跃区后仍可释放，不影响用户或 Agent 固定）。`drop` 仅申请移出未受保护的工具结果，调用与来源仍保留。本地全量压缩后，扩展按当前分支的有效保护声明补回缺失证据。

完整原文或原图副本默认使用 `retention: "once"`，`"keep"` 不声明自动到期。`manage_context` 的 `once` 也只适用于工具结果。自动到期默认关闭。仅当确认本扩展是最后一个 `before_provider_request` 处理器时，才可在启动 Pi 前设置 `CONTEXT_MANAGER_FINAL_REQUEST_HANDLER=1`。目前只核验 `openai` 的 `openai-responses` 完整请求。Codex、未确认发送、中断及重试对应不明时保留副本。同轮固定或延长优先于到期。

`fold_context.lesson` 可记录适用条件、正确做法及反例。挂起任务时，使用 `plan`、`targets` 和 `suspend: "A"`，在 `core` 和 `body` 写明交接内容。仅当前请求中由 A 独占固定的合格结果可挂起，分支共享项保持可见。按 `name` 召回交接会列出后续用户消息，不自动恢复任务。恢复前核对当前文件和未决操作，按需召回原文，再以原任务 ID 固定副本。

### 边界规则与投影机制

- **保护区与合法性**：`foldableTurns` 以完整 `user` 回合划界，保护最近 3 个用户回合（含当前回合，且末轮恒不可选）；仅扫描最新 `compaction` 的 `firstKeptEntryId` 之后的活跃区域。候选回合内只允许 `user` / `assistant` / `toolResult` 消息，要求工具调用与结果严格配对、末条为 `stop` 的 `assistant`，不跨越 `compaction`、`custom_message`、`branch_summary` 或外部 `context_edit`，并按连续性分配 `group` 编号。
- **回合边界提交（`turn_end`）**：仅当 `event.outcome === "completed"` 且对应工具调用未报错、并再次通过范围与净节省门控时提交。对每个已验证的计划写入：
  1. `custom` 条目（`context-manager.fold`，读取时同时兼容旧版 `compact-cache.fold`）：记录提要元数据、`core`、`body`、`targetIds`、`bodyTargetId` 与结构化文件操作清单（`files`：`read`、`write`、`edit`、`apply_patch` 和本机锚点工具按调用 ID 配对，嵌套调用分别检查状态。仅确认修改列入 `modifiedFiles`，待核查路径列入 `unverifiedFiles`）。
  2. 首条 `targetIds[0]` 的 `context_edit`：替换为精简折叠标记（含提要名、条目数、token 估算、`core`、最多 6 个修改文件索引与召回提示）。
  3. 其余 `targetIds[1..]` 的 `context_edit`：设为 `null`，从 LLM 投影中省略。
  4. 当前轮 `assistant`（`event.messageEntryId`）的 `context_edit`：按最后一条针对该目标的既有草案合并，保留先运行扩展的 `null` 删除决定或非数组替换，将目标 `fold_context` 调用的 `arguments.core` 缩短为 `[inline in synopsis/<name>]`、非空 `arguments.body` 缩短为 `[saved to synopsis/<name>]`，避免重复摘要与长正文残留在活跃上下文里；同一轮多次 `fold_context` 合并到单次 `context_edit` 中。
- **二次折叠、文件清单继承与无损历史**：仅包含已完成 `fold_context` 参数缩短的 `assistant` 回合，在移出最近 3 轮保护区后仍允许再次折叠。全量压缩（append 与 native）会自动合并落入本次压缩区的折叠记录所携带的 `files`（含待核查的 `unverifiedFiles`，兼容缺少 `files` 字段的旧记录，必要时从原始分支回溯提取），并在压缩提示中保留折叠标记的提要名、关键结论与待核查路径作为召回路标，避免仅出现在折叠回合中的文件操作或召回索引漏记。Pi 的 `context_edit` 不破坏原始 JSONL 记录，因此无需维护外部镜像文件，天然兼容 `/tree`、`/fork`、`/resume` 与 `/compact`。
- **与缓存压缩的配合**：折叠提交会清除未确认的候选快照；由于投影前缀已变化，紧接其后的 `/compact -c` 会在前缀校验时安全降级为 native，待下一轮正常请求获得 HTTP 200 后自动建立新快照。全量压缩提示词也会保留折叠标记中的提要名与核心结论作为召回路标。

## 压缩后恢复与容量检查

本地 append 和 native 压缩保存交接清单。[recovery.ts](recovery.ts) 在构造请求时按当前分支核对保护声明、未读结果、待核查写入路径（`unverifiedFiles`）、未在摘要中提及的历史折叠提要（按边界匹配，避免前缀碰撞）和可见内容，只追加缺失的历史证据与召回提示（证据缺口直接给出待取回的 `sources` 清单；截断或异常图片记为缺口不注入）。预览、分页和图片数量提示不会自动展开。未决操作只提供核实提示，不重放旧调用，也不拦截新调用。

补回的旧用户原文可能出现在请求末尾，消息先后以分支记录为准。若其后只有一条已压出窗口的短用户消息（纯文本、不超过 160 个码点、未经投影编辑），交接可同时引用这条消息。其他情况下按时序提示核对后续要求，必要时用 `recall_context` 的 `timeline` 视图查看。出现后续消息本身不代表用户改变了要求。

Codex 服务端检查点不提供原文可见性证明。扩展核对请求中的 `compactedWindow` 后，在窗口外追加短交接，不自动补回旧原文。同一检查点连续核验失败只提示一次，不改写请求；恢复成功后再失败、更换检查点、切换分支或重载时可重新提示。出现证据缺口时，先按来源召回并确认执行状态，再继续依赖该证据的操作。

`context_status.capacity` 返回输入估值、输出预留、误差余量和预计缺口 `gap`。本地压缩后，预估输入包含下次请求需补回的证据和交接提示。固定和召回前检查容量，同批召回共享预算。切换模型时若窗口不足，扩展提示缩小范围、解除可选保护、拆分调查或换用更大窗口，不主动压缩或解除保护。窗口未知时不阻断操作。估值不包括其他工具尚未返回的内容。

## 全量压缩：窗口与输出预算

模型的 128k 最大输出是通用能力上限，不是摘要目标，也不是 `reserveTokens` 必须预留的额度。append 压缩提示词让模型根据会话长度、续接任务所需的关键信息和用户指示，在 8000 token 以内自主决定摘要长度，不设下限或目标值。仅在保留必要信息时可超过 8000 token，全文必须少于 12000 token。摘要保留关键决策和有效约束，并为省略的重要细节提供 `recall_context` 检索线索。请求另留思考空间，最高输出额度为 32768 token。

### append

令 `W` 为模型窗口，`B` 为 `preparation.tokensBefore`，`P` 为新增压缩指令的 token 估算值（包括 focus 和保留区锚点）：

```text
outputBudget = max(0, floor(min(32768, model.maxTokens, W - B - P - 4096)))
```

- 先用 `P=0` 做门控，再构造提示词并计算实际额度。
- 额度不足 16384 时改走 native，避免在全量输入上申请过小的生成额度。
- 16384 是尝试下限，不是摘要质量保证。高思考档位可能耗尽额度；`length` 结果会被拒绝并降级。
- 在最终 payload 层再通过 `capSummaryPayload` 限制输出，防止适配器把 thinking budget 追加到显式 `maxTokens` 后突破额度。Anthropic 及 Bedrock 的显式 thinking budget 同步缩小，并至少给答案留 1024 token；adaptive thinking 无此字段。
- Pi 的估算与服务端 tokenizer 可能不同，4096 是安全垫。快照回放还会恢复系统提示和工具声明，所以不能仅依赖回放前的 provider 上下文估算。

### native

扩展通过 `streamFn` 为每次 Pi 摘要请求设置 `min(32768, model.maxTokens)` 上限，并在最终 payload 层限额。Pi 适配器仍可按实际摘要输入进一步缩小额度。split-turn 的历史摘要和回合前缀摘要分别限额，用量由 Pi 汇总。

### 窗口与阈值配置

当前 `settings.json` 配置 `compaction.reserveTokens: 65536`（由用户自行维护，扩展不改写 `settings.json`）。在 256 Ki 与 512 Ki 窗口下，越过自动触发阈值时仍留有充足余量进入 append；遇到超大工具批次或超长 focus 导致余量跌破 16384 时，预期降级为 native；超窗恢复（`overflow`）也只走 native。

## 回放与门控

按以下顺序决定是否跳过 append：

1. `overflow`。
2. 用户指定 `-nc`。
3. `--model` 与当前会话模型不同；同时有 `-c` 时提示冲突。
4. 无可用快照。
5. 可申请的输出额度不足 16k。
6. 快照闲置时间达到 TTL 猜测门限；`-c` 可以覆盖这一项。

进入 append 后，还要通过保留边界检查、包含新增提示词的预算检查，以及最终 payload 前缀检查。`-c` 不覆盖这些检查。

快照回放的规则：

- 比对 provider payload 的 `messages` 或 `input` 消息前缀：仅在对应 API（`anthropic-messages` / `openai-completions`）允许携带缓存断点的直接内容块上忽略 `cache_control` 并将单文本块与字符串视为等价；工具参数及嵌套数据严格逐字段比对。`openai-responses` 的 `input` 采用严格规范化比对。
- 比对时剔除开头的 system/developer；发送时恢复快照里的前导消息、顶层 system/instructions 和工具声明（`tools` 或 Bedrock 的 `toolConfig`）。
- 验证成功后保留快照原始前缀，只追加新尾部；比对失败会在 `onPayload` 阶段终止请求并降级。
- 输出额度永远取新请求，并受摘要预算限制。显式 effort 或会话档位变化时，其他非结构参数也取新请求，清除新请求省略的旧值。

## 快照生命周期

请求先进入候选区，HTTP 200 后成为可回放快照。200 只代表请求被接受，不表示流已成功结束或缓存已建立。识别出的预热和 Pi 摘要请求不参与采集；同键的新请求开始或 `agent_settled` 触发时丢弃未确认的候选。

快照按会话 ID、会话文件路径、提供商、模型 ID、API 和 `baseUrl` 分键。模型切换、树导航、压缩与折叠提交后清除候选快照。已接受的快照仅在采集时的分支末端条目仍属于当前分支、且请求前缀校验通过时回放。无会话文件时仅在内存中使用快照。

默认落盘目录为 `~/.pi/agent/context-manager/`，`PI_CODING_AGENT_DIR` 可覆盖 agent 目录。在 `agent_settled` 和 `session_shutdown` 时写入 `{version, leafId, at, model, thinking, payload}`，避免每次请求同步序列化大 payload。仅回放包含分支来源的 `version: 3` 快照。超过 32M 字符不写，启动时清理 7 天未更新的哈希命名快照。

快照不收集请求头，但 payload 仍含对话内容。在 POSIX 上，新建快照目录使用 `0700`，快照以 `0600` 原子替换；已有目录和未重写的快照应使用同样的权限。Windows 由文件系统 ACL 控制访问，扩展不设置或检查 ACL。请将 agent 目录放在受限位置，并确认快照目录和已有快照未向其他普通用户开放。

追加摘要由模型注册表为本次请求解析鉴权与请求头。本扩展的 `before_provider_request` 须在所有改写 payload 的扩展（如 `pi-cache-optimizer`）之后运行。

### TTL 猜测

| 类别                                        | TTL 猜测                                       |
| ------------------------------------------- | ---------------------------------------------- |
| 本地地址、provider 名含 local，或量化模型名 | 1h                                             |
| `model.promptCache` 声明的 short / long   | 声明值                                         |
| DeepSeek                                    | 3d                                             |
| Anthropic API 或 Claude 模型名              | short 为 5m，`PI_CACHE_RETENTION=long` 为 1h |
| 其他                                        | 15m                                            |

TTL 大于 5m 时减去 5m 作为门限。以上均为启发式门限，实际命中以返回 usage 为准。

## 摘要边界与降级

append 和本地 native 均要求摘要以最近的用户更正为准，保留关键限制原句，区分计划与已完成操作，注明测试范围和测试后的改动。对没有明确结果的操作，摘要应保留已知编号及核实方法。重试成功不能证明首次失败的原因。这些要求约束摘要提示词，扩展不自动判定模型生成的结论是否正确。

append 提示词要求模型仅输出以 `## Goal` 开头的 Markdown 检查点摘要，按需省略无实质内容的章节；若压缩区开头已含历史摘要须合并为单一现行状态，若含折叠标记则保留提要名与关键结论作为召回路标。`cleanSummary` 校验 `Goal` 标题后必须包含实质正文（兼容 `**Goal**: ...` 同行正文格式，拒绝只有标题或空围栏的退化输出）。

保留区锚点取自 `buildSessionProjection()` 中 `firstKeptEntryId` 对应的消息，使用投影后的正文。锚点必须在投影中唯一且为原消息的真实子串：先扩展首行，再按原始行（保留空行与缩进）追加后续行；无正文时依次尝试消息中的所有工具调用签名。保留区存在但找不到唯一锚点时降级 native；确实没有保留内容时才使用全量摘要提示。

append 不重试。请求失败、输出截断、工具调用或摘要结构校验失败都会转入 native；半截摘要不落盘。

native 保留两次尝试：

1. 配置的摘要模型与档位（`config.ts` 顶部常量，`--model` / `--effort` 优先），使用 Pi 默认序列化。
2. 当前会话模型与档位，将工具结果、bash 输出和工具调用参数中的长值按 UTF-16 代理对安全截断到 500 字符再尝试；用户消息和 assistant 正文不截断。成功时 tag 加 `|trimmed`。

每次生成均检查摘要正文和结束原因，split-turn 的两段分别检查。空白、中断或要求调用工具的响应均视为失败。两次都失败则取消压缩。通过 `ctx.modelRegistry.streamSimple` 在请求时解析鉴权，不预先取 OAuth token 转交。扩展从上一条 compaction 的 details 合并本次文件操作，使用 Pi 相同的 `<read-files>` / `<modified-files>` 标签。

## 使用与验证

```text
/compact [-codex|--codex | -c|--cached | -nc|--not-cached] [-m|--model <provider/id>] [-e|--effort <level>] [focus text]
```

开关从行首连续解析，遇到非开关文本即停止，剩余部分作为 focus。`-nc` 优先于 `-c`；`-codex` 仅用于 `openai-codex` 模型且不能与 `-c`/`-nc` 同时指定。只有手动压缩解析这些开关。

每次压缩的成功或失败信息写入 `~/.pi/agent/context-manager.log`，超过 64KB 轮转为 `.log.old`。read ratio ≥75% 标记 HIT，≤25% 标记 MISS 并告警。统计显示在 widget 中，不写入 summary，下一次 `agent_start` 清除。

自动预览和一次性副本自动到期默认关闭。评估是否启用时，应在相同模型、工具版本和输入下比较完整任务的正确率、耗时和费用，计入回读、重试及缓存读写。首轮输入减少不代表整项任务更便宜。若出现调用与结果不配对、跨分支取证、保护项丢失或未决操作被重复执行，应停用对应策略并核查历史记录。

集成测试默认按 `BUN_INSTALL`（未设时回退到用户主目录下的 `.bun`）查找 `install/global/node_modules` 中的 Pi。若 Pi 安装在其他位置，将 `PI_TEST_HOST_ROOT` 设为包含 `@earendil-works/pi-coding-agent` 的 `node_modules` 目录。两项集成测试都需要 agent 目录下已应用上述补丁的 `pi-subagents` 27.0.0。

在 agent 目录用 Bash 运行：

```bash
CONTEXT_MANAGER_SELFTEST=1 bun extensions/context-manager/index.ts
PI_CACHE_RETENTION=long CONTEXT_MANAGER_SELFTEST=1 bun extensions/context-manager/index.ts
node --test extensions/context-manager/tests/*.test.mjs
bun test extensions/context-manager/tests/*.test.ts
```

Windows 原生 PowerShell：

```powershell
Set-Location "$HOME\.pi\agent"
$env:CONTEXT_MANAGER_SELFTEST = '1'
$env:PI_CACHE_RETENTION = $null
bun extensions/context-manager/index.ts
$env:PI_CACHE_RETENTION = 'long'
bun extensions/context-manager/index.ts
$env:CONTEXT_MANAGER_SELFTEST = $null
$env:PI_CACHE_RETENTION = $null
$nodeTests = (Get-ChildItem extensions/context-manager/tests/*.test.mjs).FullName
$bunTests = (Get-ChildItem extensions/context-manager/tests/*.test.ts).FullName
node --test @nodeTests
bun test @bunTests
```
