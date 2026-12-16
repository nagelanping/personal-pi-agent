---
name: computer-use-linux-kde
description: KDE Plasma Wayland 上使用 computer_use_linux_* 工具时的本机适配约定：启用加载器、屏幕与坐标换算、窗口定位到指定显示器（KWin 脚本）、输入目标选择与验证。调用 computer_use_linux_tools 加载器或任何 computer_use_linux_* 工具（截图、点击、输入、窗口操作）前阅读。
---
## computer-use-linux：本机 KDE Plasma Wayland 适配

包内的 `computer-use-linux` 技能是通用说明。本文件只记录本机（KDE、双屏、混合缩放）实测确认的约定；上游未验证 KWin 后端，行为异常时先对照本文。

### 1. 工具选择与启用

操作 Firefox 网页优先使用 `firefox-cli`，复用机主当前会话。仅在任务指定桌面操作、需要操作浏览器界面或接口无法完成目标时使用桌面工具。

新会话中 `computer_use_linux_*` 工具默认不可见。先调用加载器 `computer_use_linux_tools`，在 `tools` 中传入所需工具名，例如 `["doctor","list_windows","focused_window","screenshot","click","scroll","type_text","press_key","activate_window","get_app_state","run_batch"]`；下一次调用起工具可见，并在整个会话内有效。`focused_window` 开销低，可在输入前核对焦点窗口的 `pid`/`window_id`。

### 2. 屏幕与坐标

| 显示器   | 角色                     | 逻辑几何（KWin）        | 缩放 | `screenshot(monitor=N)` |
| -------- | ------------------------ | ----------------------- | ---- | ------------------------- |
| DP-8     | 副屏（priority 2，左侧） | x=0, y=288, 2048×1152  | 1.25 | N=0                       |
| HDMI-A-3 | 主屏（priority 1，右侧） | x=2048, y=0, 2560×1440 | 1.5  | N=1                       |

- 逻辑桌面范围为 x 0–4608、y 0–1440；左上角 (0..2048, 0..288) 没有显示器。
- capture 坐标空间为逻辑坐标乘以最大缩放 1.5。全屏截图的 `coordinate_width=6912`、`coordinate_height=2160`；窗口定向截图同样按此换算，副屏 2048 宽窗口的 `coordinate_width` 为 3072，而非 2048×1.25。`click`、`scroll`、`drag` 不带 `relative` 时，`x,y` 使用该 capture 空间。
- 换算关系：`capture_x = logical_x × 1.5`，`capture_y = logical_y × 1.5`。把逻辑坐标直接传给 `click` 会触发 "on no monitor" 警告，点落到屏幕外或错误位置。
- 截图缩放到 `max_width` 返回时：`预览像素 ÷ scale = capture 像素`，`capture 像素 ÷ 1.5 = 逻辑坐标`。`scale` 随窗口所在屏幕和 `coordinate_width` 变化（同一 `max_width=1600`：副屏窗口约 0.5208，主屏窗口约 0.4167），每次读取该次截图返回的 `scale`。
- `screenshot` 传 `monitor`（0 起，从左到右）返回单屏原生分辨率及 `monitor_x`/`monitor_y`（全桌面点击坐标原点）；单屏内点击用 `x = monitor_x + px/scale`。
- 更改缩放或接入显示器后，先运行 `kscreen-doctor -o` 查看 `priority`、`Geometry`、`Scale`，不要沿用旧值。

#### 读取局部小字

当前 `screenshot` 不支持任意矩形裁剪。整窗预览看不清时，运行 `mktemp -d`，将返回的绝对路径代入下例的 `<目录>`。用 `screenshot(window_id=..., format="png", max_width=3840, screenshot_file_path="<目录>/window.png")` 保存清晰原图（宽度按目标窗口的 `coordinate_width` 选取）。文件名须未被占用；存盘时不返回内联图片。

```bash
uv run --no-project --with pillow python - '<目录>/window.png' <<'PY'
import sys
from pathlib import Path
from PIL import Image

src = Path(sys.argv[1])
with Image.open(src) as im:
    print(im.size)
    # 存盘图像素，左、上、右、下；示例取右下角
    region = im.crop((max(0, im.width-720), max(0, im.height-220), im.width, im.height))
    region.resize((region.width*2, region.height*2)).save(src.with_name("detail.png"))
PY
```

用 `read` 查看 `<目录>/detail.png`。画面未变时复用原图调整裁剪框。若要点击，先还原为存盘图坐标：`x = 左边界 + 放大图像素_x / 2`（y 同理），再除以**存盘截图**的 `scale`，不要沿用首次预览的比例。

### 3. 目标选择

- 用 `list_windows` 获取 `pid`、`window_id`、`bounds`（逻辑坐标）和 `focused`。
- `window_title` 选择器在本机不可靠：指定 `window_title:"CUL-Test2"` 时实际聚焦了 `konsole`，输入进入运行 pi 的终端并被提交。定位窗口须使用 `pid` 或 `window_id`。
- 向终端窗口发送输入前须核对 `pid`。
- 窗口 bounds 以 KWin `list_windows` 的结果为准。KDE Wayland 上 AT-SPI 返回的 `bounds` 与 KWin 不一致（同一 `kdialog` 窗口 AT-SPI 报 (2048,0)，KWin 报 (3221,618)），按坐标点击时不得使用 AT-SPI bounds。
- 语义操作（`get_app_state` 的 `element_index`、`set_value`、`perform_action`）不受坐标差异影响，token 开销也较低，但只在目标应用暴露 AT-SPI 时可用。Qt/KDE 应用须带 `QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1`（本机已写入登录环境变量，变量生效后启动的应用才会暴露）。本机 `org.a11y.Status.IsEnabled=false`，Firefox 不暴露无障碍树（`type_text` 返回 "the target app exposes no AT-SPI tree"），通过桌面工具操作 Firefox 时使用截图加坐标。
- 页面可见但顶层 `document` 查不到对应内容时，检查是否嵌在 iframe 中。`firefox-cli` 0.4.1 对跨源帧仅提供诊断；交互时使用截图和坐标，需要调试时见第 5 节。

### 4. 将窗口放到指定显示器

`move_window` 和 `resize_window` 在 KWin 后端会被拒绝（仅支持 GNOME 扩展与 X11 EWMH）。移动窗口使用 KWin Scripting DBus 设置 `frameGeometry`。

先查看 `list_windows` 中新窗口的 `bounds` 与 `focused`。窗口已在目标屏且已聚焦时，跳过移动脚本与 `activate_window`（实测 Firefox 启动后直接落在副屏）；窗口尺寸不一定等于显示器逻辑尺寸：副屏底部有任务栏面板占用高度，可用区域小于显示器几何（实测副屏 Firefox 高度 1102，而非 1152），不要改写为屏幕大小。

需要移动时，按目标显示器的逻辑几何赋值（副屏 (0,288,2048,1152)，主屏 (2048,0,2560,1440)）：

```bash
PID=12345   # 数字 pid，匹配 w.pid，不使用标题
cat > /tmp/kwin_move_$$.js <<EOF
const list = workspace.windowList();
for (const w of list) {
  if (!w) continue;
  if (w.pid === $PID) {
    try { w.setMaximize(false, false); } catch (e) { print("CUL move err " + e); }
    try { w.frameGeometry = {x: 0, y: 288, width: 2048, height: 1152}; } catch (e) { print("CUL geom err " + e); }
  }
}
EOF
qdbus6 org.kde.KWin /Scripting org.kde.kwin.Scripting.loadScript /tmp/kwin_move_$$.js
qdbus6 org.kde.KWin /Scripting org.kde.kwin.Scripting.start
sleep 0.5
```

- 同一 pid 有多个窗口时（如 Firefox 多窗口），脚本会改动该 pid 的所有窗口；可在脚本中按 `w.caption` 收窄范围。
- KWin 脚本的 `print` 输出是赋值前的值，且只进入 `journalctl --user`，不能用于确认结果；移动后须用 `list_windows` 重新核对 `bounds`。
- 启动应用：`setsid firefox "<url>" >/dev/null 2>&1 </dev/null & disown`，再用 `list_windows` 找到 pid。窗口可能被其他窗口遮挡，此时用 `activate_window(pid=...)` 置前。

### 5. 输入

- `click` 使用 uinput 绝对指针，默认 `delivery:"focus"` 会真实移动鼠标，坐标须在 capture 空间。窗口被遮挡时先 `activate_window`。
- 点击窗口内元素优先使用窗口截图配合 `relative:true` 和 `window_id`：`x = 预览像素_x / scale`，`y = 预览像素_y / scale`，`scale` 取该次截图的值（例：scale 0.5208、预览 (137,74) 对应 (263,142)）。此方式无需换算全桌面坐标。
- `type_text` 和 `press_key` 须带 `pid` 或 `window_id`，否则返回 "Portal keyboard input requires a focused window before consent" 且不发送输入。带目标时先精确聚焦并校验：`type_text` 经 KDE 剪贴板粘贴（原剪贴板会恢复，中文 Unicode 可用），`press_key` 走 RemoteDesktop portal 键盘。
- `ok:true` 不代表文本已进入输入框。`message` 中可能出现 "focused element is ... not editable"、"Field contents were not verified"、"Focused-element feedback unavailable: the target app exposes no AT-SPI tree"（Firefox 属于此类）。`type_text` 后先截图确认文本可见，再发送。
- 参考耗时：点击约 1.5 s，`type_text` 约 5–7 s，portal 截图约 1–4 s。点击书签或链接后等待数秒让页面加载，可用 `sleep` 后截图，或观察 `list_windows` 的窗口标题变化。

#### Firefox Web 控制台（备用）

仅当浏览器接口无法完成所需调试且任务允许使用开发者工具时，才通过桌面操作控制台。用 `Ctrl+Shift+K` 打开控制台，截图确认布局；若工具独立成窗，重新核对 `window_id`。

1. **选帧**：本机帧选择器在控制台底栏右端，默认显示“顶部”。按页面来源选择目标 iframe，核对选中项；必要时用 `location.href` 确认当前文档。页面导航后重新核对。
2. **提交**：单独 `click` 输入框，再 `type_text(..., screenshot_after="window")`。看清完整命令确实在输入框内后，单独 `press_key(key="Enter", ...)`（普通输入模式）。不要用 `run_batch` 合并点击、输入和提交。
3. **核对输出**：消息列表独立滚动。读过历史后，在消息列表内向下 `scroll` 至末尾，再截图核对刚提交的命令和结果。输入框可见不代表最新消息可见；未确认前不要重复提交。
4. **读取长输出**：`navigator.clipboard.writeText` 可能因缺少用户激活而失败。需要写剪贴板时，在目标帧的用户手势处理函数中执行；否则分块输出并按第 2 节裁剪读取。`type_text` 会恢复原剪贴板，不能用 `wl-paste` 验证输入。

### 6. 标准操作顺序

1. 启用工具后先用 `get_app_state` 查看目标应用，再用 `list_windows` 找到 `pid`/`window_id`/`bounds`/`focused`；需要时按第 4 节移到目标显示器。
2. 未聚焦时先 `activate_window(pid=...)`，再 `screenshot(window_id=..., format="jpeg", max_width=1600)` 获取画面并定位。
3. 坐标点击用 `relative:true` 加窗口截图坐标；语义操作优先走 `get_app_state` → `click(element_index)` / `set_value` / `perform_action`。
4. 输入前用 `focused_window` 核对焦点；`type_text(text=..., pid=...)` 后先截图确认文本进入输入框（例如出现发送按钮），再 `press_key(key=..., pid=...)`。
5. 重新截图或查看 `get_app_state` 验证结果（消息出现在对话中、页面跳转等），不以 `ok` 作为唯一依据。
6. 清理：仅关闭自己启动的临时应用，删除本次创建的截图目录和 KWin 脚本；任务要求保留的窗口不关闭。

### 7. 已知边界

- `move_window` 与 `resize_window` 不可用，改用第 4 节脚本。
- 活动指示器（"Pi is using your computer"，文案随动作变为 click/typing）显示在当前操作窗口顶部居中，位置可能随版本变化，不要用于定位。
- uinput 依赖当前活动本地会话对 `/dev/uinput` 的 ACL；agent 运行在无图形会话的系统服务中时该路径失效。
- `screenshot` 以 `window_id` 为目标时，要求目标窗口已聚焦且可见；全屏截图不带目标。
- 若浏览器能正常加载同一资源，而 `curl` 或 `smart_fetch` 返回错误页或 404，不要反复重试外部抓取。优先读取浏览器已加载的内容；任务允许调试时，可在目标帧查看网络响应或用 `fetch` 读取同源资源。
