---
name: firefox-cli
description: 使用 firefox-cli 操作机主正在使用的 Firefox，适用于已有标签页、登录态网页、动态页面交互及 Firefox 桥接授权排查。普通网页检索不需要此技能。
---
## 连接

复用当前 Firefox 配置和登录状态，无需复制配置或导出 Cookie。首次操作或连接中断时运行 `firefox-cli doctor`。已连接就直接执行任务，不要例行调用 `connect`。

本机重启 Firefox 后可能再次要求 Approve。若明确提示缺少授权，告知机主并用 `firefox-cli connect` 发起一次请求，由机主在 Firefox 中批准。已有请求时不要重复发起或代点批准。若仅显示 disconnected，先确认 Firefox 正在运行、扩展已启用。不要为此重装或解除配对。

## 定位标签页

- `firefox-cli window --json` 返回 `windows[]`，含 `id`、`activeTabId`、`focused`。机主指定已有页面时，用 `firefox-cli tab --window id:12 --json` 核对目标。`id:12` 表示 ID，裸数字表示索引；重启后重新定位。
- 需要独立页面时用 `firefox-cli tab new 'https://example.com' --window id:12 --json`。不加 `--focus` 可在后台操作。取 `.target.tabId`，此时 `.target.url` 可能仍是 `about:blank`，等目标元素出现再读取。需要沿用容器登录态时优先用原标签页。
- 下例的 ID、选择器和元素引用均须替换。每次独立 Bash 调用都重新定义 `t`，避免依赖当前活动页。结束时核对 URL，仅对自己创建且无需保留的页面执行 `firefox-cli tab close "${t[@]}"`。

## 读取与交互

```bash
t=(--window id:12 --tab id:34)
firefox-cli snapshot -i "${t[@]}"
```

- `snapshot -i` 列出交互元素。用最新快照中的 `@e1` 或明确的 CSS 选择器，例如 `firefox-cli fill @e1 '中文' "${t[@]}"`。页面变化后重新定位。
- 读取正文或状态用 `get text 'article'`、`get value '#q'`、`is checked '#c'`，均附加 `"${t[@]}"`。`snapshot -s` 可能漏掉纯文本，`find text` 可能匹配祖先节点和脚本内容。
- `fill` 替换内容，`type` 在光标处输入。输入后用 `get value` 核对实际值，不能仅看 `valueLength`。`check` / `uncheck` 设置复选框，`select '#s' 'B'` 按值选择。提交后等待新结果；结果不明时先核实，不重复提交。

### 串行批处理

步骤确定、不需要根据中间结果决策时使用 `batch`。例如填写搜索框并读回：

```bash
t=(--window id:12 --tab id:34)
firefox-cli batch '[["fill","#q","测试"],["get","value","#q"]]' --bail --json "${t[@]}" |
  jq '{ok, value: .steps[-1].result.value, errors: [.steps[] | select(.ok == false)]}'
```

默认文本只列各步状态。`--bail` 遇错停止，不回滚已执行的步骤；检查 `.ok`，不要只看管道退出码。异步更新可用 `["click","#go"],["wait","#done"],["get","text","output"]`，等待条件须能区分新旧结果。

### 页面脚本与 iframe

任务允许脚本且需要结构化数据时，直接使用 `eval`，不用打开控制台。只运行自行审查的代码，限制返回范围。用带引号的 heredoc 避免 Shell 展开：

```bash
t=(--window id:12 --tab id:34)
firefox-cli eval --stdin --json "${t[@]}" <<'JS' | jq '.value.value'
Array.from(document.querySelectorAll('h1'), el => el.innerText)
JS
```

`firefox-cli frame "${t[@]}"` 列出帧，不切换上下文。0.4.1 的快照和引用限于主文档；`eval` 可读页面全局变量及同源 iframe 的 `contentDocument`，跨源帧该值为 `null`。需要桌面交互时先读 `../computer-use-linux-kde/SKILL.md`。其他命令按需查 `firefox-cli <命令> -h`。
