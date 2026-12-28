# Message Editor · 历史正文

`/edit` 查看、编辑或恢复当前分支经压缩和修订后仍在模型上下文中的用户消息与模型正式回复，并保留其后的全部对话。直接运行普通 `pi` 即可使用，保存后立即同步模型上下文与聊天界面，不发送消息、不重新生成、不执行工具。

## 使用方式

本目录位于 Pi 自动发现的 `extensions/` 下，直接启动普通 `pi` 或在交互终端执行 `/reload` 即可生效。若禁用了扩展发现，可显式传入扩展入口：

- Linux / macOS / PowerShell：`-e ~/.pi/agent/extensions/message-editor/index.ts`
- Windows CMD：`-e %USERPROFILE%\.pi\agent\extensions\message-editor\index.ts`

在会话空闲且没有待发消息时输入 `/edit`：

- 列表按分支路径从早到晚排列，默认选中最近一条符合编辑条件的消息；若全部受限，则选中最后一条。
- ↑、↓ 选择消息，←、→ 或 PageUp、PageDown 翻阅正文，Esc 关闭。浮层不改写主输入框中的草稿。
- `*` 表示该消息存在修订记录，即使当前正文已与首次原文相同。预览显示角色与当前 Markdown 源文，控制字符作可见替换。
- `--no-session` 仅支持预览，不写入。`/tree` 仍负责跳转和重新发送，插件不接管原生树或全局按键。

列表读取 `buildSessionProjection().entries`，按来源条目 ID 定位 `messages` 中唯一的有效消息。仅收录含单段非空正文的用户消息和正常结束、无工具调用的模型回复；附件与思考块不显示，摘要、工具结果、多段正文、已省略或被压缩掉的消息不入选。投影反映会话记录，不包含其他扩展在发送前临时改写的内容。

## 编辑与恢复

- Enter 打开当前 Markdown 正文，Shift+Enter 换行（在不支持 Kitty 协议的终端如 Windows ConHost 中可用 `Ctrl+J` 或行尾 `\` + Enter 换行），Enter 保存，Esc 取消。
- 命令、模板与文件引用均按字面处理，保留首尾空白；空白正文不能保存，内容相同不提交。
- 已修改的消息可按 `R` 预览首次原文，再按 Enter 确认恢复，或按 `R` 返回当前正文。

不接受编辑带签名或额外元数据的文本块、带签名或已隐藏的思考块，以及含制表符或可能被编辑器改写的控制字符的正文。以投影中针对该 ID 的最后一条修订为准：若来源不明、来自其他扩展或结构与原文不符，仅允许预览。

若当前分支最近一次压缩生成了 Codex 服务端检查点，检查点前保留的正文仅供预览。Codex 回放的是检查点，无法应用对这些消息的新修订。请另发更正，或从检查点前另开分支。检查点之后的消息仍可编辑。

保存和恢复都在分支末尾追加一条原生 `context_edit`（附带 `source: "message-editor/v1"`）。后文即使与新正文矛盾也原样保留；从修订之前另开的分支仍看到原文；旧内容仍在本地会话文件中，不能用于删除敏感信息。恢复同样留下修订记录，`context-manager` 针对已修订消息的折叠保护继续生效。

## 运行时机制

Pi 的公开扩展接口没有为空闲命令提供带来源标记的 `context_edit` 写入与聊天区同步接口。[runtime.ts](./runtime.ts) 使用当前版本的 `SessionManager` 实现，不修改安装包。

**保存与同步。** 提交前，插件复核会话、空闲状态、待发队列和目标快照。在本次原生 `appendContextEdit` 调用期间，插件临时包装 `_appendEntry`，仅给本次修订附加来源标记。`matchesDisk` 在写入前后逐行比对会话文件与内存记录。大文件会使保存变慢。比对不提供跨进程文件锁，请避免同时写入同一会话。

确认写入后，插件暂时将内存叶节点指向写入前的位置，调用 `ctx.navigateTree(editId)`。Pi 刷新模型上下文、同步工具状态、广播 `session_tree` 并重绘聊天区。导航取消或失败时，只有原会话仍有效且叶节点仍在原位置，插件才将其指向已保存的修订。该操作本身无法刷新模型上下文。看到“已保存，需重新加载”时，请先关闭并重新打开会话，检查所在分支，再继续对话。

**显示范围。** 插件在 `SessionManager.prototype.buildContextEntries` 上安装可卸载的单层包装。已绑定的 TUI 会话调用该方法时，最新修订来自本插件且结构校验通过的消息会以副本返回。同一管理器上的其他调用方也会读到这些副本。原始条目、其他来源的修订显示方式、`buildSessionProjection()`、`/tree` 与导出均不变。

插件按扩展实例登记和解除管理器绑定。Pi 在 `session_start` 前重绘聊天区时，`/reload` 仅匹配原管理器，`/resume` 等会话切换仅匹配目标文件路径。移除插件后执行 `/reload`，聊天区恢复原文显示，模型仍会读取保存在会话文件中的修订。

**冲突与写入异常。** 插件不会自动重试。若提示冲突或保存结果未知，请在退出前重新打开 `/edit`，在原会话的同一可编辑目标上按 `d` 取回保留稿并复制。保留稿只存在于当前扩展实例内存中。关闭并重新打开会话后，先核实修订是否已经写入，再决定是否重新编辑。

## 测试

在 `~/.pi/agent` 目录执行单元测试（兼容 Linux 与 Windows）：

```sh
node extensions/tests/run.mjs message-editor
```

在 Linux / WSL 下可额外运行真实 `pi` 伪终端端到端测试（依赖 POSIX PTY）：

```sh
cd extensions/message-editor
python3 terminal-test.py
```

- [editor.test.mjs](./editor.test.mjs)：基于真实 `SessionManager` 与 `commit` 路径，覆盖会话投影、同文定位、附件与后文保留、分支切换、连续编辑与恢复、压缩过滤、只读限制、草稿保留、落盘与 `navigateTree` 回退保护，以及显示 Hook 在 `/reload`、子代理共进程与卸载时的单层与还原行为。
- [terminal-test.py](./terminal-test.py)：在隔离 HOME 与会话目录的 Linux 伪终端中直接启动本机普通 `pi`，验证用户消息与模型回复编辑、`/debug` 聊天与 Agent 上下文一致、外部修订展示隔离、全屏重开与原文恢复、连续 `/reload` 不重复写入、`/resume` 切换会话隔离、卸载插件后 `/reload` 恢复原生原文显示，以及外部进程写入冲突拒绝提交。
