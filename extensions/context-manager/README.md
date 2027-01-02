# context-manager

`extensions/context-manager/` 为 Pi 提供两层互补的上下文管理能力：

1. **工作集管理（`context_status` / `fold_context` / `manage_context` / `recall_context`）**：模型可查看剩余容量，固定关键材料，按执行段、工具结果或完整旧回合折叠已完成的工作，按需取回原文或原图。折叠只改变后续请求中模型看到的内容，不删除会话原始记录。
2. **前缀缓存复用压缩（`/compact` 与自动压缩）**：在全量压缩时，于完整会话末尾追加检查点指令，尝试复用最近一次请求的前缀缓存；无法安全回放或生成失败时，由扩展调用 Pi 的 `compact()` 降级处理。切点、会话落盘、上下文重建及消息调度仍由 Pi 管理。

当会话模型的 provider 为 `openai-codex`、API 为 `openai-codex-responses` 时：

- **默认 `/compact`、`/compact -codex`（或 `--codex`）及自动压缩**：交由 `pi-codex-native` 执行服务端压缩。原生检查点随会话保存压缩时的系统提示词和前置上下文。`pi --resume`、`pi -c`、`/reload` 及再次原生压缩均沿用当前分支检查点中的提示词。要使用修改后的 `AGENTS.md`，可用 `/new` 新建会话。
- **手动 `/compact -c` / `-nc`**：`pi-codex-native` 放行，由 `context-manager` 接管执行普通压缩（`-c` 优先复用已采集的 wire payload 前缀缓存，自动适配 Codex prompt envelope；`-nc` 直接执行原生本地压缩）。
- **增量折叠（`context_status` / `fold_context` / `recall_context` / `/fold`）**：同样可用（`pi-codex-native` 0.3.13+ 的 replay parity 已基于 `buildSessionProjection` 兼容 `context_edit`）。若最新一条压缩为原生 Codex 服务端压缩，折叠活跃区自动从该压缩条目之后开始，不触碰已进入服务端 `compactedWindow` 的区间。

历史命中记录仅作为取舍依据，不视为当前服务保证。

### 上下文用量提醒

`context_status` 给出两组不同的估值。`capacity` 判断下一次请求能否放进模型窗口。`workingSet` 用于判断是否值得花时间整理：`target` 是首次检查的用量，`over` 是超出目标的 token 数（用量未知时为 `null`），`estimatedSavings` 是跨页去重后的粗估收益。估算假设所有候选都已完成，能整轮折叠的部分不再按段重复计算。目标不代表模型的注意力上限，也不要求删掉仍在使用的证据。

`usage-reminder.ts` 在新请求开始前和成功的模型轮次结束时检查用量。提醒间距取窗口的 20% 与 `config.ts` 中 `WORKING_SET_TOKENS`（默认 96,000）的较小值，最后一档取最接近窗口 80% 的整倍数。例如 600k 窗口在 96k、192k、288k、384k、480k 提醒。窗口未知时按 200k、400k、600k、800k 提醒。提醒不触发额外推理、折叠或压缩。

一次跨过多档只提示最高档。用量降到某档以下超过四分之一档，才会重新启用该档。例如 600k 窗口从 210k 降到 110k 后，下一次提醒在 192k。大窗口若刚提示过，至少再增加四分之一档才提示下一档。估值未知、缺少查询或折叠工具、本轮有折叠尝试、投影编辑或压缩草案时不发提醒。各分支按窗口大小记录水位，完整压缩后重新计数。

## 加载配置

Pi 可以自动发现 `context-manager`。同时使用 `pi-cache-optimizer` 时，在 `~/.pi/agent/settings.json` 的 `packages` 末尾加入 `"./extensions/context-manager/index.ts"`，使快照采集排在优化器之后。不要用 `-e` 重复加载该入口。若启动时定位到优化器排在采集器之后，扩展会报错并停用快照采集和回放，折叠、召回和原生压缩仍可用。修改配置后执行 `/reload`。

### 向子代理引用一条消息

主代理用 `recall_context({session:true, role:"user"})` 查看最近 5 条可见用户消息的预览和引用 `ref`。可改用 `role:"assistant"`，加 `query` 按字面筛选，或用 `maxHits` 指定条数（1～10）。

将选中的 `ref` 单独放在 `subagent.prompt` 或 `steer_subagent.message` 的最后一行。派发前，扩展用该条消息的可见文字替换引用，标明发言人和历史引文性质。Windows 和 Linux 的用法相同，无需传递会话路径、运行脚本或启用 `inherit_context`。未保存的会话也能引用。

每次只附一条消息，最多 4000 个 UTF-16 代码单元。预览中的省略号不代表引文被截断；只有标记 `truncated: true` 的引用会截掉末尾，查询也只匹配可派发的部分。引用不含思考块、工具参数或附件。如果原叶节点已不在当前分支、引文已变更或消息不再可见，扩展会阻止此次派发。重新查询后再选择引用。

### 子代理兼容补丁

本机使用 `@gotgenes/pi-subagents@29.0.0` 和[对应的兼容补丁](compat/pi-subagents-29.0.0.patch)。默认不继承父对话，可按任务显式开启。

- 系统提示：29.0.0 原生识别 Pi 1.12 在 `<cwd>` 前生成的 `<model>` 段。子代理使用自己的模型和技能说明；工作目录不同时，按子代理所在项目加载规则。
- 对话历史：只在开启 `inherit_context` 时读取 Pi 的分支投影，提取最近的用户、助手文字和当前压缩摘要，历史正文最多 24,000 个 UTF-16 代码单元。不复制 Codex 请求链或服务端压缩窗口。

在 `~/.pi/agent` 下用 Git 检查安装副本。以下命令适用于 Bash 和 PowerShell：

```sh
git apply --reverse --check --directory=npm/node_modules/@gotgenes/pi-subagents extensions/context-manager/compat/pi-subagents-29.0.0.patch
```

检查通过表示已安装，**无需重复应用**。为原版 29.0.0 安装时，先在下列命令中加 `--check` 预检；部分修改过的副本应先核对差异，不强行覆盖。

```sh
git apply --directory=npm/node_modules/@gotgenes/pi-subagents extensions/context-manager/compat/pi-subagents-29.0.0.patch
```

应用后重启 Pi。重装可能覆盖补丁；升级前需核实上游是否仍需适配。`context-manager` 可独立使用。若启动时通过 `subagents:settings` 定位到该包，会校验 `context.ts`（换行统一为 LF 后计算 SHA-256）。已打补丁的旧版 26.0.2、27.0.0、27.0.1 和 28.0.0 仍可通过校验，其中 27.0.0 还需校验 `prompts.ts`。未知版本或校验失败会报错，但不会阻止启动。此时避免使用 `inherit_context`，并核对跨目录任务的项目规则。

## 目录结构

| 文件            | 职责                                                                                                                                                                                                                                                                              |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.ts`    | Pi 扩展主入口：会话生命周期、快照采集钩子、`session_before_compact` 编排、公共导出与 `CONTEXT_MANAGER_SELFTEST` 触发。                                                                                                                                                          |
| `config.ts`   | 用户可改配置（`NATIVE_SUMMARY_MODEL`、`NATIVE_SUMMARY_EFFORT`）与预算、TTL、目录、折叠/召回常量。                                                                                                                                                                             |
| `shared.ts`   | 共享 TypeScript 类型定义与跨模块基础纯函数（`isRecord`、`modelKey`、`isNativeCodex`、`messageText`、`mergeFiles`、`fileSection`、`stripFileSections` 等）。                                                                                                         |
| `replay.ts`   | KV 前缀缓存规范化与回放校验（`canon` / `canonMessage` / `replay`）、payload 输出限额（`capSummaryPayload` / `summaryBudget`）、TTL 与门控决策（`ttlMs` / `decide`）、快照落盘清理与日志格式化。                                                                     |
| `summary.ts`  | 全量压缩提示词与清洗（`fillPrompt` / `cleanSummary`）、参数/模型/思考档位解析（`parseArgs` / `resolveModel` / `supportedEfforts`）、保留区锚点提取（`pickAnchor`）、重试截断（`trimMessages`）与 `appendSummary` / `nativeCompact`。                            |
| `fold.ts`     | 增量上下文折叠核心算法（`foldableTurns` / `foldSpans` / `selectFoldRange` / `listSynopses` / `collectFoldFiles` / `collectCompactedFoldFiles` / `estimateFoldAfterChars` / `shortenFoldCallArgs`）以及 `context_status`、`fold_context`、`/fold` 与 `turn_end` 提交钩子。 |
| `recommendations.ts`、`fold-boundary.ts` | 估算改写范围，排列候选，保持翻页顺序，核对折叠调用、回执和投影。 |
| `groups.ts`、`segments.ts`、`archive-arguments.ts` | 核对工具调用与结果，划分执行段，为可归档的长写入参数生成召回索引。 |
| `focus.ts` | 从选中原文中摘取短行，复核来源坐标，并为长文中重复出现的关键词选取摘录。 |
| `workset.ts`、`operations.ts`、`preview.ts` | 生成预览，选择和复核整理计划，核对落盘结果。 |
| `retention.ts`、`delivery.ts`、`retire.ts`、`lessons.ts` | 管理固定与到期，核验请求是否携带指定材料，保留操作经验。 |
| `recall.ts`、`recall-index.ts`、`sources.ts`、`handoff.ts` | 检索当前分支，按需生成来源索引，按版本取回原文或原图，向子代理交付选定的引文。 |
| `file-tracking.ts`、`recovery.ts`、`capacity.ts` | 跟踪文件操作，核对压缩后缺失的材料，估算窗口余量。 |
| `subagent-compat.ts` | 校验子代理的历史继承和系统提示补丁。 |
| `selftest.ts` | 完整自检套件，由 `CONTEXT_MANAGER_SELFTEST=1 bun extensions/context-manager/index.ts` 触发，也可直接运行。                                                                                                                                                                          |

## 增量上下文折叠

一批日志读完、排障支线结束或子任务通过验收后，可以收起反复出现的大段输出。写 `core` 时假设接手者不会回读：说明实际采纳的方案、排除其他方案的原因、仍有效的限制、验证范围和下一步。较新的草案未必取代定稿。需要省略细节时，说明何时必须核查，并留下原文中的检索词。`body` 不在活跃窗口中，只放补充材料。

### 手动触发（`/fold`）与四个工具

```text
/fold [可选范围或侧重说明]
```

`/fold` 仅在空闲时执行。例如 `/fold 整理后端验证过程，保留上线限制`。命令发送简短的整理要求和用户指定的侧重点，模型再调用 `context_status({"view":"recommended"})` 查看当前分支，不把历史问答摘录复制到新的用户消息中。

没有值得整理的候选、`fold_context` 未启用或预估容量不足时，命令只在本地提示。若仅禁用了 `context_status`，命令最多提供两个完整旧回合或连续区间的起止 ID 和回合数。无法确认范围时应保留原文。

| 工具 | 作用 |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `context_status` | `view:"recommended"` 跨历史筛选整理机会。默认视图还列出执行段、当前请求工具组、完整旧回合、保护声明及提要。三类候选可能覆盖同一条记录，估值不能相加。 |
| `fold_context` | 串行校验连续范围、提要名和预计净节省。`core` 留在活跃窗口中，`body` 保存详细笔记。提交时重新计算标记、缩短后的调用、助手正文和工具结果；同批共享开销只算一次，不计无关调用。无净节省不提交。 |
| `recall_context` | `{}` 列出提要，`namePrefix` 按名称前缀筛选，`name` 读取笔记和文件清单，配合 `view:"focus"` 只看已选原句，配合 `view:"index"` 查看来源索引。`query` 检索历史文本，`sources` 核对指定原文。 |
| `manage_context` | 通过 `ops` 批量固定或解除固定，指定一次性使用，或请求移出已消费的工具结果。提交后可在 `context_status.protections` 核对保护范围。 |

`projectedTokens` 按可见文本、工具参数和消息封装估算，每张图片按 1200 token 计。`details`、用量元数据和图片编码长度不参与决策。估值不等于服务端用量。`projectedChars` 与 `estimateFoldAfterChars` 仍返回 JSON 字符数。自动预览默认关闭。

### 如何选择折叠范围

优先保留仍影响下一步判断的证据、限制和未决事项。若过时的草稿容易与定稿混淆，即使节省不多，也可以先整理。长任务中，普通日志宜等到同批预计能省约 10,000 token 时集中处理。这是参考值，不是最低要求。

`view:"recommended"` 每页最多列出 8 项，预估容量不足时最多 1 项。`totalRecommendations` 是所有页的推荐数。推荐项的预计净节省至少为 512 token，低于这个值的执行段仍可在 `view:"segments"` 中查看。是否已完工、能否移出原文由模型判断。

- `segment`：保留请求和答复，只整理工具结果及可归档的写入参数。
- `turn`：移出整个旧回合。若带有 `alternative`，可以改选其中一个执行段。两者互斥。
- `span`：同一连续组中多个单独收益较低的旧回合。用 `view:"all"` 和 `inspectAllOffset` 对照 `candidates`，逐轮核对后再决定是否合并。首尾摘录不能代表中间的要求。

`independentSavings` 只统计完整旧回合之外的执行段。`wholeSavings` 按可连续折叠的整轮区间估算，二者相加为 `workingSet.estimatedSavings`。不能据此推断所有工作都已完成。

`affectedSuffix` 是从预计最早改写的消息到当前投影末尾的 token 数。排序分值为 `estimatedSavings / (1 + affectedSuffix / projectedTokens)`。同样的收益下，较晚的改写优先；更早的改写需要更大的收益才能排在前面。一次整理多项时，重叠的后缀只看最大值。这个估值不等于服务端 KV 缓存的实际损失。

### 跨页选择交错的话题

假设 A、C 是仓库方案的草稿和评审，B、D 是计费问题。若 A 和 C 分属不同的 `run`，可在同一条助手回复中分别调用两次 `fold_context`，各写一份能独立理解的提要。不要用 A 的起点和 C 的终点包住 B。即使话题不同，也应检查 B 中是否包含对 A 的更正。

```json
{"view":"recommended","limit":4}
```

若首页返回 `nextOffset:4`，继续调用 `context_status`：

```json
{"view":"recommended","plan":"首页返回的计划 ID","offset":4,"limit":4}
```

若两页分别列出 `s2` 和 `s9`，可用同一个 `plan` 发出以下两次独立调用：

```json
{"plan":"首页返回的计划 ID","targets":["s2"],"name":"仓库-草稿","core":"快速路径是草案，未获批准。跨日计费尚待核对，不能据此上线。"}
```

```json
{"plan":"首页返回的计划 ID","targets":["s9"],"name":"仓库-评审","core":"评审采用分段路径，快速路径有重复计费风险。仅验证了单区离线回放，跨区切换前须核对联签。"}
```

`recall_context({"namePrefix":"仓库-"})` 按首条来源的先后顺序列出匹配提要的 `core`，不按折叠顺序排列。前缀区分大小写，只可另传 `cursor`、`limit`。名称由模型指定，插件不自动判定话题归属。此列表不包含插话原文，核对更正可用 `{"role":"user","reverse":true,"maxHits":5}` 或按来源查询 `view:"timeline"`。

轮末按调用 ID 逐项核对原始参数、回执和可见投影。某项失效时，其他项仍可独立复核；失败调用和回执的可见成本也计入整批开销。多次折叠共用一次助手消息编辑，签名参数保持原样。宿主逐条持久化，入队成功不表示整批已经落盘。

### 长任务：按执行段折叠

即使只有一条用户请求、`totalFoldableTokens` 为零，也可以在一项工作完成后调用 `context_status({"view":"segments"})`。核对每段的工具名、首尾目标和请求 ID，选择同一 `run` 中连续的段。示例：

```json
{"plan":"最新查询返回的计划 ID","targets":["s1","s2"],"except":["a7001cee"],"name":"west-logs","core":"只读演练，不执行同步。常规日志已核对，复核人未定。分析故障前查 ops/west.rules 的停机条件，不能当作回退条件。"}
```

一次助手调用及其全部配对结果算一步。每段最多 32 步，估值达到 32,000 token 时在当前步之后切分。用户消息、系统消息、通知、分支摘要和压缩边界会隔开连续区间。早先请求中仍在活跃区的步骤可单独选择。分段只证明调用已闭合，是否完成任务仍由模型判断。

执行段保留用户消息、助手正文、调用 ID、工具名及配对结果。仅当整个工具批次均可选时，才会把有成功凭据的长写入正文换成可召回索引。支持 `write`、`edit`、锚点替换和插入、单文件新增或更新的 `apply_patch`，正文阈值为 1024 个 UTF-16 代码单元。脚本、签名调用、未决写入和不支持的参数保持原样。并行批次中若有受保护项，仅折叠其余合格结果，不改参数。用索引中的 `entryId` 和 `block` 召回原始调用。Windows 和 Linux 路径、换行均以会话原文为准。

示例中 `a7001cee` 是规则文件的**结果 ID**。`except` 让它在本次折叠中保持原样，同一并行批次的调用参数也不改写。需要跨轮保护时用 `manage_context` 固定后重新查询。`shortReads` 最多列出 3 个短读取的 ID 和路径提示，仅从多结果、预计节省至少 512 token 的段中列出不超过 160 token 的读取。它按长度抽样，不判定重要性。`except` 中的 ID 必须属于所选段，不可重复，且至少留下一项供折叠。

`resultTokens` 是候选结果占用，`argumentSavings` 是缩短调用参数的预计差额，`totalSegmentTokens` 是两者的跨页合计。`estimatedSavings` 按简短提要和结果标记粗估单段收益，不含状态查询成本。实际提交时按排除项、本次提要和投影重新核算。`targets` 中的 `s` 段不能混用 `g` 组或条目 ID；执行段不支持 `suspend`，也不能用于 `manage_context`。

若某段带有 `wholeTurn`，且请求和答复都无需留在窗口中，可用其中的 `startId`、`endId` 折叠整轮。若仍需保留答复原文，只折执行段。先折段会使该回合失去整体折叠资格。`bestSegment.offset` 指向不与完整旧回合重叠、预计收益最高的执行段，可用作下次查询的 `offset`。

**查询与分页**：默认 `view:"all"` 返回各类候选、保护声明和最近 4 条提要。`view:"segments"` 按时间顺序列出执行段，`view:"summary"` 只返回用量和统计，`view:"history"` 从新到旧列出提要。`offset` 从 0 开始。除推荐页外，`limit` 默认 20、最多 50。

`recommended` 和 `segments` 支持用原视图、原 `plan` 和 `nextOffset` 续页。续页复核候选，保持计划内的顺序和编号。候选变动时，省略 `plan` 重新查询并核对新编号。任何不带 `plan` 的查询都会替换先前的计划。新请求、用户修订、分支切换或压缩会使旧计划失效。

折叠时只清理最早折叠目标及其后的过期状态页，避免为清理旧查询而提前改写缓存前缀。仅查询不折叠时，过期页正文累计达到 32,000 个 UTF-16 代码单元才清理。保留当前计划的续页、推荐涉及的旧回合，以及受保护、被外部编辑或无法核验的结果。修改参数的工作集记录使用版本 2，重放时按原始配对结果核对替换内容。

### 草稿和结论写在同一条记录里

整条结果还要用时，用 `except` 保留它。若只有几句话影响后续判断，用 `fold_context.focus` 指定原文中的短语。插件从本次折叠范围内找出含该短语的完整行，不把整份草稿带回窗口。

```json
{
  "plan": "最新计划 ID",
  "targets": ["s1"],
  "name": "birch",
  "core": "白榆库只做离线排期。评审 27-D 采用 17 分钟分段路径；快速路径曾造成复式计费，后来的 44 分钟草案尚未送审。缺票只登记，不允许补单。仅验证了单区回放 68 件，跨区切换前须核对联签。查审计表时检索 BIRCH_7N。",
  "focus": ["复式计费", "BIRCH_7N", "需先核对联签"]
}
```

- `focus` 最多 4 项。每个短语须区分大小写、在一行内精确匹配。匹配多行时，改用 `{"entryId":"aab0115d","block":0,"literal":"窗口","occurrence":2}`。`block` 从 0 开始，`occurrence` 从 1 开始，表示指定范围内第几行命中，同一行多处命中只计一次。未命中、仍有歧义或超出摘录预算时拒绝本次请求。
- 省略 `focus` 时，插件仅对估值至少 1,200 token 的折叠尝试抽样。优先选取带“定稿：”“更正：”“否决：”等标记的行，也关注理由、限制和未验证事项。识别出的相邻草稿标记或适用条件与正文一起保留或一起略去。自动摘录最多 6 行；`focus:[]` 关闭抽样。标记不证明采纳，未标记的依据可能漏选。
- 仅从选中的、投影未改写的公开正文中摘取。每行最多 320 个 Unicode 码点，摘录连同坐标和转义字符合计最多 960 个 UTF-16 代码单元。跳过工具调用参数、管理结果、隐藏内容和已知截断的块。无法保留完整语义时，缩小折叠范围或保留整条记录。

入队时不展示摘录。通过轮末复核和净节省检查后，摘录随折叠工具的回执显示，并标出 `条目ID:块号:起点-终点`。提要记录保存来源坐标和指纹。摘录不是固定项；需要跨压缩保留完整原文时使用 `manage_context`。

### 当前请求内的工具组

长任务只有一条用户消息时，完整回合的 `totalFoldableTokens` 可能一直为零。此时看 `groups` 和跨页合计 `totalGroupTokens`（普通候选结果的估值，不含受保护项，也未扣除提要开销）。上下文提醒、子代理进度和完成通知、仅增删工具的空正文声明不会遮住同一请求中更早的已闭合工具组。这些条目不会被改写，也不能把它们前后的调用和结果拼成一组。含子代理通知的完整回合仍不开放整体折叠；新的用户请求、其他自定义消息和系统指令仍会分段。没有工具结果的推理链不做强行切割。

默认查询返回当前计划 `plan`、工具组 `groups`、组数 `totalGroups`、工具能力（`capabilities` / `foldingSupported`）和最近的工作集操作 `operations`。组内列出结果 ID、逐项工具与目标摘要（`items`）、受保护项及原因、普通可折叠估计 token 数（`tokens`）及任务独占可挂起 token 数（`suspendableTokens`）。

`fold_context` 可用 `plan`、`targets` 替代旧回合的 `startId`、`endId`。`targets` 接受组 ID 或可选结果 ID，`except` 只排除本次选中的结果。例如：

```json
{"plan":"查询返回的计划 ID","targets":["g1"],"except":["e4"],"name":"paths","core":"已核对入口，保留配置原文供比较。"}
```

只缩短已闭合工具组的合格结果，保留全部调用、用户和助手原文、错误、图片及未决项。首个结果标明提要由 Agent 概括并给出转义后的 `recall_context` 笔记与原文召回参数，其他结果保留精简来源索引。部分折叠时，入队结果列出未选中的条目 ID。`Queued` 和 `opId` 表示已入队，不代表已落盘。`context-manager.workset` 记录来源和指纹，不保存正文。重新读取分支时核对 `applied`、`partial`、`rejected`；遇到部分写入，先按来源召回核查，不自动重试。

`config.ts` 的 `AUTO_PREVIEW` 仅用于受控验证。启用后，符合阈值和格式的 `find` 路径列表、本机锚点 `grep` 命中可在首次展示前缩短。日志仅接受结构明确的重复成功命中，不推断整个构建成功。`bash`、主动读取和召回不自动预览。关闭后不撤销既有记录。

### 定向召回

`recall_context` 在内存中搜索当前分支已解码的消息正文、可检索的工具调用与结果、压缩和分支摘要。它不调用 `rg`、`grep` 或 Python。字面检索不区分大小写，跳过上下文管理调用与结果、隐藏记录和 `details` 等元数据。

**只看折叠时选出的原句**：用 `{"name":"birch","view":"focus"}`。插件在当前分支按坐标和指纹重新取文。来源有后续编辑或无法核实时会提示缺口。没有保存摘录的提要可改用 `view:"index"` 或字面检索。若要判断某条结论是否仍有效，核对前后文和后续用户更正。

**比较同一条长文中的多个版本**：单个关键词反复命中时，默认检索会兼顾开头、中间带决策或限制标记的位置和末尾。抽样顺序不代表版本优先级。需要完整记录时，用条目 ID 查询或指定 `sources`。

**知道文件名，不知道原文在哪**：用 `{"name":"crossing","view":"index","query":"lane-v2.toml"}`。索引中的 `query` 只筛选条目 ID、角色、工具名和路径，不搜索正文。省略 `query` 可分页列出该提要的公开来源。路径来自可明确配对的 `read`、`write`、`edit` 或 `grep` 调用。仅折叠结果时，即使文件名没有出现在结果正文里，也能按路径找到它。

例如索引行中的 `a70017cc toolResult read "spec/lane-v2.toml" 0:17611` 表示第 0 块有 17,611 个 Unicode 码点。要核对末尾 72 个码点，传 `{"sources":[{"entryId":"a70017cc","block":0,"start":17540,"end":17611}]}`。若写入回执带 `call=条目ID:块号`，用该坐标查看折叠的调用参数。`filtered` 表示检索文本经过过滤，不能据此推算原文坐标；`truncated` 表示保存时已截断。

**知道原文字面**：直接传 `{"name":"crossing","query":"GateId"}`。`{"name":"crossing","query":""}` 会从头分页读取整个提要覆盖的文本。索引中的首尾摘录和 `{"name":"crossing"}` 返回的笔记仅供定位。若有后续用户消息，按提示核对更正；要确认当前文件内容，重新读盘。

- `{"query":"摘要长度8k"}` 优先匹配条目 ID，否则查找连续原文。未命中时，在相同筛选范围内再查 `摘要`、`要长`、`长度`、`8k`。连续汉字按相邻两字滑动拆分，其他字母和数字按连续串提取，忽略单字符、原查询和重复项，取前 12 项。按同一条记录命中的不同片段数排序，同分优先近期记录。最多列出 3 个候选 ID 和各自命中的片段，不拼接原文；用 `sources` 核实。
- `{"terms":["摘要","8k"],"match":"all","role":"user"}` 查找同时包含两词的用户消息，不要求相邻或按序。`any` 只需命中一词。`terms` 接受 1～12 个字面串，默认 `all`，不拆词、不查 ID，与 `query`、`sources` 互斥。
- `{"session":true}` 只返回当前 JSONL 绝对路径 `sessionFile` 和分支末端 `leafId`，无路径时为 `null`。指定 `role` 后还会列出[可引用的消息](#向子代理引用一条消息)，只检索可交付的文字，不含折叠提要或已压出窗口的原文。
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

集成测试和 `read-session.mjs` 默认在 Bun 的全局安装目录（`BUN_INSTALL`，默认 `~/.bun`）下查找 Pi，找不到时再检查 `NODE_PATH`，包括 pnpm 启动 Pi 时设置的目录。若需指定安装位置，可将 `PI_ROOT` 设为 `@earendil-works/pi-coding-agent` 的包目录，或将 `PI_TEST_HOST_ROOT` 设为包含该包的 `node_modules` 目录。两者同时设置时优先使用 `PI_ROOT`。两项集成测试都需要 agent 目录下已应用上述补丁的 `pi-subagents` 29.0.0。

在 agent 目录执行 `node extensions/tests/run.mjs context-manager`，由统一入口按运行时分配用例。仅在调试缓存策略时单独启用 `CONTEXT_MANAGER_SELFTEST=1` 并使用 Bun 运行 `extensions/context-manager/index.ts`，分别检查默认环境与 `PI_CACHE_RETENTION=long`。
