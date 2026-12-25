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

保存和恢复都在分支末尾追加一条原生 `context_edit`（附带 `source: "message-editor/v1"`）。后文即使与新正文矛盾也原样保留；从修订之前另开的分支仍看到原文；旧内容仍在本地会话文件中，不能用于删除敏感信息。恢复同样留下修订记录，`context-manager` 针对已修订消息的折叠保护继续生效。

## 运行时机制

Pi 的公开扩展接口没有为空闲命令提供带来源标记的 `context_edit` 提交与聊天区同步接口。[runtime.ts](./runtime.ts) 仅在运行时 `SessionManager` 上接入两个最小切口，不修改安装包，也不需要独立启动器：

1. **写入与上下文同步**：提交前同步复核当前 `sessionManager` 身份（触发 `ExtensionRunner` 过时会话守卫）、空闲与队列状态、目标快照及磁盘文件逐行一致性（`matchesDisk`）。校验通过后，在本次原生 `appendContextEdit` 调用内为生成的 `context_edit` 附加 `source: "message-editor/v1"` 并落盘；随后将内存叶指针临时回指写入前节点并调用公开的 `ctx.navigateTree(editId)`，由 Pi 原生完成模型上下文刷新、工具状态同步、`session_tree` 广播与聊天界面重绘。若 `navigateTree` 被其他扩展取消或抛错，`finally` 会将叶指针恢复到已落盘的 `editId` 并提示“已保存，需重新加载”，不丢叶节点也不重复提交。
2. **聊天界面渲染同步**：在交互式 TUI 会话中，对运行时 `SessionManager.prototype.buildContextEntries` 安装单层可卸载委托，仅在渲染返回副本上替换最新修订属于 `message-editor/v1` 且结构校验通过的消息。`buildSessionProjection()`、`/tree` 与导出均不经过该原型方法，外部扩展的省略与替换保持 Pi 原有显示，原始内存条目不被修改。
3. **生命周期与多实例隔离**：进程级状态记录活跃 TUI 所有者。`/reload` 与 `/resume` 期间按序交接，不叠层、不重复写入；同进程的非 TUI 子代理不介入钩子；卸载或移除插件后执行 `/reload`，所有活跃所有者清空时自动还原原始原型方法，聊天界面即时恢复为 Pi 原生原文渲染。

冲突、异常或无法确认落盘结果时插件不自动重试；每条消息最近一次失败的稿件保存在当前扩展实例内存中，重新打开 `/edit` 后可在原会话同一可编辑目标按 `d` 取回。

`matchesDisk` 在写入前读取整份会话文件并逐行比对内存与磁盘记录，大文件会使保存稍慢；它能拦截已发生的外部写入，但不提供跨进程文件锁。若检测到外部写入冲突，应先按 `d` 复制保留稿，关闭旧会话后再重新打开。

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
