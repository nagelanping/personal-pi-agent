# Message Editor · 历史正文

`/edit` 显示当前分支经压缩和修订后仍在模型上下文中的正文。用 `pi-edit` 启动 Pi 1.11.0 后，可以修改一条用户消息或模型正式回复，保留其后的全部对话。保存立即生效，不发送消息、不重新生成、不执行工具。

## 启动

本机需使用 Node.js 26 和 Bun 全局目录中的 Pi 1.11.0。先关闭正在写入目标会话的其他进程，再从项目目录启动：

```sh
~/.pi/agent/extensions/message-editor/pi-edit --resume
```

省略 `--resume` 可开始新会话。启动器保留 Pi 参数和当前目录，仍由 Pi 自动发现本目录的 `index.ts`。若禁用了扩展发现，需显式传入 `-e ~/.pi/agent/extensions/message-editor/index.ts`。

**普通 `pi` 和 `--no-session` 仅支持预览。** 普通 Pi 仍按已有修订构建模型上下文，但聊天界面显示原始记录。若要同时看到修订后的正文，请用 `pi-edit` 重新打开会话。在普通 Pi 内执行 `/reload` 不能启用保存。

## 查看当前正文

本目录位于 Pi 自动发现的 `extensions/` 下。启动交互终端或执行 `/reload` 后，在会话空闲且没有待发消息时输入 `/edit`。列表按分支路径从早到晚排列，默认选中最近一条符合编辑条件的消息；如果全部受限，则选中最后一条。

- ↑、↓ 选择消息，←、→ 或 PageUp、PageDown 翻阅正文，Esc 关闭。浮层不改写主输入框中的草稿。
- `*` 表示该消息有修订记录，即使当前正文已经与原文相同。预览显示角色和当前 Markdown 源文，控制字符作可见替换。
- `/tree` 仍负责跳转和重新发送。插件不接管原生树或全局按键。

列表使用 `buildSessionProjection().entries`，按来源条目 ID 定位，读取 `messages` 中唯一的有效消息。只显示含单段非空正文的用户消息和正常结束、无工具调用的模型回复。附件和思考块不显示。摘要、工具结果、多段正文、已省略或压缩掉的消息不入选。投影反映会话记录，不包含其他扩展在发送前临时改写的内容。

## 编辑与恢复

Enter 打开当前 Markdown 正文，Shift+Enter 换行，Enter 保存，Esc 取消。命令、模板和文件引用按字面处理，保留首尾空白。空白正文不能保存；内容相同不提交。已修改的消息可按 R 预览首次原文，再按 Enter 确认恢复，或按 R 返回当前正文。

编辑器不接受带签名或额外元数据的文本块、带签名或已遮蔽的思考块、含制表符或其他可能被编辑器改写的控制字符的正文。以投影中针对该 ID 的最后一条修订为准。若来源不明、来自其他扩展或结构与原文不符，只允许预览。

保存和恢复都在分支末尾追加一条 `context_edit`。后文即使与新正文矛盾也原样保留。从修订之前另开的分支仍看到原文。旧内容仍在本地文件中，不能用此功能删除敏感信息。恢复也会留下修订记录，`context-manager` 针对已修订消息的折叠保护仍然适用。

## 启动器与保存接口

[launch.mjs](./launch.mjs) 从 `~/.bun/install/global/node_modules/@earendil-works/pi-coding-agent` 运行非打包入口 `dist/cli.js`，可用 `PI_EDIT_PACKAGE` 指定同一构建的包目录。启动器先核对包名、版本、入口和三个模块的 SHA-256，再检查每个替换位置是否唯一。任一检查失败即停止启动，可改用普通 `pi` 预览。升级 Pi 后需重新核对实现和测试，不能只更新摘要。

Node 的 `module.registerHooks` 仅在启动器进程内修改模块源码，不改安装文件或配置。这是依赖特定构建内部实现的本地适配，不是 Pi 的公开扩展接口：

- `core/agent-session.js` 只向本目录注册的交互式 `/edit` 命令提供保存接口。
- `core/session-manager.js` 为原生 `appendContextEdit` 增加可选来源，写入与替换内容相同的记录。
- `modes/interactive/interactive-mode.js` 绑定当前会话，渲染时仅替换最新修订属于本插件且结构校验通过的消息。其他扩展的省略和替换仍按 Pi 原有方式显示；树、导出和原始条目不改动。

[host.mjs](./host.mjs) 在同一事件循环内同步复查并提交。写入前会读取整份会话文件，核对磁盘记录与内存是否一致；大文件可能使保存变慢。文件缺失、损坏或记录不符时拒绝提交。此检查不提供跨进程锁，不能防止其他进程在核对与追加之间写入。若检测到外部写入，应先复制保留稿，关闭旧会话再重新打开。

### 宿主接口约定

[model.ts](./model.ts) 定义本地接口 `ctx.messageEditorV1`。仅当对象的 `protocol` 为 `atomic-context-edit/v1` 且 `commit` 是函数时才启用编辑。宿主应在命令期间保持该对象身份稳定。

`commit({ expected, edit })` 返回 `Promise<Result>`。插件在打开编辑器和提交前复查快照。宿主仍须在同一次受互斥保护的操作中完成以下步骤：

1. 核实当前运行时、会话 ID 和文件、空闲及队列状态、叶节点、目标 ID、角色、原文、有效内容和最新修订 ID（无修订为 `null`）。重新检查可编辑性和来源，不得按正文查找替代目标。
2. 从当前有效内容重建完整 `replacement.content`，验证与提案一致，仅替换唯一文本，保留附件、思考块及顺序。拒绝带有无法安全修改的签名的正文。在同一条原生记录中持久化 `source: "message-editor/v1"` 并在重开后向投影提供该字段。
3. 刷新有效上下文和聊天界面。完成后返回 `saved`；已写入但未能刷新时返回 `reload`，提示“已保存，需重新加载”，不重复提交。

冲突返回 `conflict`，确认未写入的失败返回 `failed`，不能确定结果时返回 `unknown`。异常和非法返回值也按未知处理。插件不自动重试。重新打开 `/edit` 对照最新正文，在原会话的同一可编辑目标按 d 取回保留稿。每条消息仅保留最近一次失败的稿件，存于当前扩展实例内存，切换运行时、重载或退出后无法取回。

## Pi 1.11.0 的保存限制

`docs/extensions.md` 和 `dist/core/extensions/types.d.ts` 将命令上下文的 `sessionManager` 限定为只读。SDK 的可写管理器有 `appendContextEdit`，但 `pi.appendEntry` 只添加 `custom` 条目。`turn_end` 和 `agent_before_settle` 可以提出原生修订，空闲命令没有对应的提交入口。

`switchSession` 仅向扩展提供 `withSession`。`dist/modes/interactive/interactive-mode.js` 的 `handleResumeSession` 不转发 `setup`；`dist/core/agent-session-runtime.js` 的 `switchSession` 重新打开文件、替换运行时并重新绑定，随后才调用 `withSession`。只有 `newSession` 在新会话中调用 `setup` 并刷新上下文。重新打开同一文件也不能保证恢复当前浏览的叶节点。`docs/session-format.md` 还说明原生 `context_edit` 改变模型上下文，原始聊天记录和导出仍保留原文。单独追加记录不能保证聊天界面与后续请求一致。

### 为什么保留独立启动器

Pi 1.11.0 的 `core/extensions/runner.js` 直接返回运行中的会话管理器。即使插件能调用其内部写入方法，也不能据此确认模型和聊天界面已同步。普通 `pi` 加载插件时，负责会话和渲染的模块已经加载，插件无法靠 `/reload` 重现启动器的加载前替换。

纯插件运行时 Hook 尚未实现。要取消启动器，需先在普通 `pi` 中验证：保存和恢复后，聊天正文与下一次请求一致；切换会话后只操作当前实例；反复执行 `/reload` 不会重复写入，卸载后能恢复原有行为。在这些条件得到验证前，普通 `pi` 中的 `/edit` 保持只读。

## 测试

从仓库根目录执行（本机 Node.js 26，测试解析器从 `~/.bun/install/global` 加载现有 Pi 包）：

```sh
cd extensions/message-editor
node --import ./resolve-pi.mjs --test editor.test.mjs
python3 terminal-test.py
```

测试使用内存会话及本目录下自动清理的临时 SDK 会话。模拟宿主在投影副本上提供来源字段和聊天视图，使用 Pi 的 `Agent`、`convertToLlm` 和模拟 `streamFn` 检查重开后的实际请求消息。测试覆盖同文定位、附件及后文、分支切换、连续编辑与恢复、压缩、只读限制、取消、冲突和刷新失败。

`terminal-test.py` 使用 Python 3 标准库和 Linux 伪终端，隔离 HOME、工作目录和会话，实际启动 `pi-edit`。测试通过 `/edit` 保存用户消息和模型回复，用 `/debug` 核对聊天界面与 Agent 上下文，检查原始文件前缀、修订来源、全屏重启、恢复和外部写入冲突。测试不连接外部模型，未验证各提供商的请求缓存或第三方发送钩子。
