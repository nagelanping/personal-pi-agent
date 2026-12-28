# Hashline apply_patch

`extensions/hashline-apply-patch/` 是经 Pi 1.12.0 验证的多文件本地扩展。GPT 使用 Codex 原生 FREEFORM patch 格式；扩展精确提交文件，并通过当前会话的 hashline `read` 同步锚点。不将补丁转换为 `replace` 请求，因此不受其正文清洗、边界空白保护和长行展示限制。

## 目录结构

- `index.ts`：Pi 扩展入口（注册 `apply_patch` 工具、按模型/活跃工具同步启用状态，并 re-export `parsePatch`、`planPatch`、`executePatch`）。
- `types.ts`：补丁与快照的共享类型定义（`Line`、`Chunk`、`Hunk`、`Snapshot`、`Change`）。
- `patch.ts`：纯文本补丁解析、上下文匹配（精确/空白/Unicode 归一化）与 chunk 应用。
- `fs-state.ts`：规范路径解析、快照读取、并发变更校验、父目录权限检查与独占创建新文件。
- `plan.ts`：虚拟状态推演、冲突/大小/行数/hardlink 别名/只读目标预检（`planPatch`）。
- `execute.ts`：串行 mutation queue 提交、嵌套 hashline `read` 锚点同步、SQLite undo 记录与 diff 输出（`executePatch`）。

## 启用

- 在 Pi 用户目录安装 `pi-hashline-edit-pro`（`pi install npm:pi-hashline-edit-pro`），确保没有其他扩展注册同名 `apply_patch`。
- Pi 自动发现 `~/.pi/agent/extensions/hashline-apply-patch/index.ts`；若在 `~/.pi/agent/settings.json` 显式列出扩展路径，指向 `./extensions/hashline-apply-patch/index.ts`（或 `./extensions/hashline-apply-patch`）。
- 执行 `/reload`。工具标签为 `Hashline Apply Patch`。
- 仅支持 `openai-responses` / `openai-codex-responses` 下模型 id 的家族段以 `gpt` 或 `deepseek` 开头（位于 id 开头或 `/` 之后，不区分大小写）的模型；`GPTQ` 和 `qwen-distill-deepseek` 这类名称不会启用。
- 自动启用要求 hashline `read` 和至少一项写入工具（`write` 或 `replace`）已激活。只选 `read,grep` 不会自动加入 `apply_patch`。显式选择 `read,apply_patch` 无需再启用其他写入工具，但缺少可调用的 hashline `read` 时仍会在写入前拒绝补丁。

提交普通文件文本，不要复制工具输出前缀：

```diff
*** Begin Patch
*** Update File: example.txt
@@
-old text
+new text
*** End Patch
```

返回的 `+anchor│`、`anchor│` 是当前实例的可用锚点。`-anchor│` 为旧内容，不可用。空文件返回可用锚点。超长行和过大 diff 显示省略提示。

终端默认显示本次操作和相对路径。按提示键展开，可查看带锚点的彩色差异。若部分写入失败，折叠状态下也会显示已完成的操作与恢复说明。

匹配失败时，先看报错中的区块序号、起始行和 `EOF only` 标记。重新读取当前文件，再用不带锚点的正文修改补丁。错误预览最多引用补丁中的六行，不会回显尚未通过 `read` 登记的文件内容。

## Codex 兼容行为

- 路径按字面解释（含 `@` 开头路径）。
- 支持 Add、Delete、Update、Move、多 chunk。
- 上下文尝试精确匹配、空白归一化及 Unicode 归一化。
- `@@ 标题` 推进搜索位置；纯追加 chunk 不推进。
- `*** End of File` 仅匹配文件尾，且不得回退到前一个 chunk 已经过的位置。
- 匹配允许空白或 Unicode 差异，回写保留原上下文正文和换行。
- Update 保留 BOM。Add 按补丁内容写入。
- 新增行采用文件中第一个行尾；无行尾时采用 LF。Update 会为未终止的末行补上行尾，undo 可恢复原始字节。
- 每个路径可在同一补丁中多次操作，后续操作基于虚拟结果。
- 合法正文（含 `abcde│`）原样写入。
- 空白行文件支持清空、删除、移动。

解析与匹配参考 OpenAI Codex [966b4b19](https://github.com/openai/codex/tree/966b4b198f0ab6743ef3b98460abec5cd198d910/codex-rs/apply-patch/src) 的 `streaming_parser.rs`、`seek_sequence.rs` 和 `file_update.rs`。搜索先在剩余范围内找精确匹配，再依次忽略行尾空白、两端空白和部分 Unicode 标点差异。重复行使用前缀表匹配，各区块定位后一次组装文件。EOF 区块遵循上游实现的严格尾部匹配。

无需安装 Codex CLI。`index.ts` 内置不含 Environment ID 的 [Lark 语法](https://github.com/openai/codex/blob/966b4b198f0ab6743ef3b98460abec5cd198d910/codex-rs/core/assets/tools/apply_patch.lark)，不处理远程环境路由。`pi-codex-native` 默认将 `apply_patch` 作为 FREEFORM 工具发送，把原始补丁映射到 `input`。若模型显式设置 `supportsOpenAIGrammarTools: false`，新调用改用普通函数工具的 `input` 字段，已有的原生调用与结果仍按原类型配对重放。

## 提交与权限

补丁先检查上下文、文件类型、冲突、大小和权限，再顺序提交。涉及的路径使用固定排序的 mutation queue。预检也跟踪新路径将获得的权限，拒绝 Move 生成只读目标后又写入该目标的组合。

**写入授权以外层 `apply_patch` 的 `tool_call` 为边界。** 工具声明 `readOnlyHint: false`、`destructiveHint: true`，不经过嵌套 `replace`。权限扩展若只拦截 `replace` 或 `write`，须将 `apply_patch` 纳入规则。

若希望每次补丁均确认，在 `~/.pi/agent/extensions/pi-permission-system/config.json` 加入：

```json
"apply_patch": "ask"
```

需 `/yolo off` 审批。未显式配置时匹配通用工具规则。

已有文件在提交前通过活动 `read` 登记快照。撤销记录通过 SQLite 保存。

- 覆盖：使用 `writeAtomic`。
- 新路径：使用临时文件加独占 `link` 发布。
- Delete：保存原快照后移除，不先清空。
- Move：先写目标再移除源。新建目标继承源权限。

## 撤销与失败恢复

每个**补丁前存在**的文件保留一份原快照。

- 覆盖：执行 `undo_last_change` 恢复。
- Delete：撤销恢复，无需预先创建文件。
- Move：对源路径撤销恢复源；目标可另行撤销。
- 新建：记录不包含“恢复到文件不存在”。

**补丁并非原子事务。** 权限变化、I/O 故障或锚点刷新失败可能导致部分操作完成。错误将列出已完成的操作，扩展不会自动回滚。

Windows 上，即使源文件和父目录通过访问预检，删除权限或文件共享限制仍可能阻止移除源文件。若 Move 已写入目标但删除源文件的 `unlink` 调用失败，诊断会显示源路径的删除错误，并将目标列为已完成的 `A` 操作。若源内容未变，保留源原有的 undo 状态。重试前须检查两条路径。若需要恢复目标，覆盖的文件可单独撤销，新建的文件须另行删除。

写入函数抛错后，扩展重新检查文件。正文未变时恢复此前的 undo；正文已变时按实际结果保存恢复快照，并报告 `changed despite error`。若 SQLite 更新也失败，错误会同时说明写入故障和 undo 故障。若结果无法读取，则报告状态未知并保留预备 undo；此时须先检查文件，预备 undo 可能因结果不匹配而拒绝恢复。

## 保留的限制

- 仅处理有效 UTF-8 普通文本。
- Delete/Move 拒绝 symlink 源。若同一补丁先删除或移走文件，再通过指向它的悬空符号链接重建文件，预检会拒绝整个补丁。请直接指定原文件路径。
- 拒绝解析为同一路径的 Move，及重叠的更新 chunk。
- 同一补丁若涉及多个 hardlink 别名且向其中一个写入，在预检阶段拒绝。单路径更新沿用 hashline 的原地写入，也会改变该文件的其他 hardlink。
- 撤销不恢复 symlink/hardlink、所有者、ACL 或扩展属性。

## Linux / Windows

扩展使用 Node 文件系统与原生路径 API，不依赖 Bash。Windows 支持本机盘符路径；补丁路径不作 shell 转义。Windows 的虚拟状态按不区分大小写的路径归并。扩展不支持启用区分大小写的目录，也不保证在写入前识别并拒绝这些目录。请在不区分大小写的目录中使用。

新建文件时，扩展先写入同目录临时文件，再通过硬链接发布，不覆盖已有目标。Linux 上创建硬链接失败会报错。Windows 上若卷或共享目录不支持硬链接，扩展可改用 `wx` 独占创建目标并直接写入；此时其他进程可能在写入完成前看到文件。Windows 的只读属性按系统规则检查；POSIX 可执行位与 umask 不作为 Windows 权限保证。

## 验证与依赖

运行时复用 `pi-hashline-edit-pro` 的文件提交、diff 和 SQLite 接口。若同时安装了 `pi-codex-native` 及其依赖，可在 `~/.pi/agent` 运行 `node extensions/tests/run.mjs pi-codex-native hashline-apply-patch`。其中 `codex-transport.test.mjs` 通过 Pi 加载三个扩展，使用模拟的 SSE 响应验证真实文件写入、工具回退和历史重放。

单独验证补丁扩展：

```bash
bun test ~/.pi/agent/extensions/hashline-apply-patch/tests/codex-patch.test.ts
bun test ~/.pi/agent/extensions/hashline-apply-patch/tests/hashline-apply-patch-integration.test.ts
bun test ~/.pi/agent/extensions/hashline-apply-patch/tests/hashline-apply-patch-failure.test.ts
bun test ~/.pi/agent/extensions/hashline-apply-patch/tests/windows-path.test.ts
```

各测试文件分别运行，以隔离模块 mock 和 SQLite 环境。测试默认从用户主目录下的 `.bun/install/global/node_modules` 读取 Pi 宿主依赖；`PI_TEST_HOST_ROOT` 可指定其他 `node_modules` 路径。

Windows PowerShell：

```powershell
$env:PI_TEST_HOST_ROOT = 'C:\path\to\node_modules'
bun test "$HOME/.pi/agent/extensions/hashline-apply-patch/tests/codex-patch.test.ts"
bun test "$HOME/.pi/agent/extensions/hashline-apply-patch/tests/hashline-apply-patch-integration.test.ts"
bun test "$HOME/.pi/agent/extensions/hashline-apply-patch/tests/hashline-apply-patch-failure.test.ts"
bun test "$HOME/.pi/agent/extensions/hashline-apply-patch/tests/windows-path.test.ts"
```

Linux 已运行行为、真实 Pi 嵌套工具及故障注入测试。故障注入覆盖了 Move 已写入目标但源文件删除失败的情况，不依赖实际的 Windows ACL 或文件共享设置。Windows 测试跳过 POSIX 权限和需额外权限的 symlink 用例，尚未在 Windows 实机运行。
