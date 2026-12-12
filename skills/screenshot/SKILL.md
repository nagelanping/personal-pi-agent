---
name: screenshot
description: >-
  OS-level desktop screenshot guidance for KDE Plasma on Wayland (Linux) and Windows 11.
  Use when the user explicitly asks for a desktop, monitor, window, or region screenshot,
  or when an OS-level visual check is needed and no better app-specific tool (e.g. Playwright/browser/Figma MCP) applies.
---
## Screenshot (KDE Wayland & Windows 11)

面向前沿模型的精简截图环境指南：不绑定僵化的封装脚本，直接根据当前系统组合原生工具与 `uv` Python 环境完成截图与后处理。

### 通用约定

1. **工具优先级**：网页/Electron 应用优先用浏览器/Playwright 工具，设计稿优先用 Figma MCP 等专用工具；仅在需要桌面级截图、原生窗口截图或无专用工具时使用本 skill。
2. **保存路径**：

   - 用户指定了路径 → 保存到指定位置（必要时先创建父目录）。
   - 用户要“截张图”但未指定路径 → 保存到系统默认目录（Linux / Windows 均为 `~/Pictures/Screenshots`，不存在则回退到 `~/Pictures`），文件名带时间戳如 `screenshot-YYYY-MM-DD_HH-MM-SS.png`。
   - Agent 自查画面 → 保存到临时目录（Linux `/tmp`，Windows `$env:TEMP`）。
3. **验证与回报**：截图完成后确认目标文件存在且非空，再读取图片或向用户回报最终路径。
4. **配套 Python 环境**：本 skill 目录已配置 `pyproject.toml`、`uv.lock` 与预建的隐藏 `.venv`（Linux 安装 `pillow`；Windows 安装 `pillow` + `mss`）。需要裁剪、缩放、查分辨率、格式转换或 Windows 截屏时，直接用：

   ```bash
   uv run --directory <skill-dir> python -c "..."
   ```

---

### Linux：KDE Plasma on Wayland

先确认会话为 KDE Wayland（`XDG_SESSION_TYPE=wayland`、`XDG_CURRENT_DESKTOP=KDE`）。

#### 主力工具：`spectacle`

本机已装 KDE 原生 `spectacle`（Plasma 6）。非交互截图**务必**加 `-b -n`（后台执行、不弹通知）：

| 需求               | 命令                                             | 分辨率 / 适用场景                                                    |
| ------------------ | ------------------------------------------------ | -------------------------------------------------------------------- |
| 当前显示器         | `spectacle -b -n -m -o /path/out.png`          | **1:1 物理原生像素**，最清晰；看终端/报错/UI 文字优先          |
| 活动窗口           | `spectacle -b -n -a -o /path/out.png`          | 窗口原生清晰度；检查单个应用优先                                     |
| 全屏（所有显示器） | `spectacle -b -n -f -o /path/out.png`          | 多屏小数缩放下按`逻辑虚拟屏 × 整数倍`输出，略软且图大             |
| 全屏（逻辑缩放）   | `spectacle -b -n -f --scaled -o /path/out.png` | **1:1 逻辑分辨率**，体积最小；适合快速概览或按逻辑坐标裁剪     |
| 鼠标所在窗口       | `spectacle -b -n -u -o /path/out.png`          | 含父级弹出菜单；仅子窗用 `-t`                                      |
| 延迟截图           | `spectacle -b -n -a -d 2000 -o /path/out.png`  | 单位 ms，方便切焦或展开悬停菜单                                      |
| 写入剪贴板         | `spectacle -b -n -f -c`                        | 也可配合 `wl-copy < out.png` / `wl-paste -t image/png > out.png` |

常用附加参数：`-p` 包含鼠标指针、`-e` 去掉窗口装饰、`-S` 去掉窗口阴影。

### 坐标区域裁剪 (`x,y,w,h`)

`spectacle -r` 是**交互式**框选，不能传坐标。非交互区域截图走两步：先截到临时文件，再用 skill 的 Pillow 裁剪：

- **按 `kscreen-doctor -o` 逻辑坐标裁剪跨屏区域**：优先用 `-f --scaled`（1:1 逻辑坐标，无需换算）；若需更高清晰度用 `-f`，则须先以 `img.width / logical_width` 换算坐标倍率（小数缩放多屏下通常为 `2×`），切勿直接套用逻辑坐标。
- **单屏高清晰度裁剪**：直接用 `-m`（1:1 物理像素）截取当前屏后裁剪。

```bash
spectacle -b -n -f --scaled -o /tmp/full.png && \
uv run --directory ~/.pi/agent/skills/screenshot python -c \
  "from PIL import Image; Image.open('/tmp/full.png').crop((x, y, x+w, y+h)).save('/path/region.png')"
```

#### KDE Wayland 注意事项

- **不要使用 X11 工具**：`scrot`、ImageMagick `import`、`xdotool`、`mss` 等在 Wayland 下不可用或会截出黑屏。
- **无法按任意窗口 ID 截图**：Wayland 安全模型不允许通过 X11 window ID 抓取任意窗口；改用 `-a`（活动窗口）或 `-u`（光标下窗口），必要时配合 `-d <ms>` 让用户切焦。
- **多屏与缩放选型**：用 `kscreen-doctor -o` 查看显示器排列、物理分辨率、缩放比例与逻辑几何。看清文字细节用 `-m`/`-a`；跨屏概览用 `-f --scaled`；用 `-f` 截多屏高分图后若用于视觉自检，建议先看 `img.size` 并按需缩放或裁剪，避免超大分辨率拖慢读取。
- **会话与沙箱权限**：`spectacle` 需要访问当前 Wayland socket（`WAYLAND_DISPLAY` / `XDG_RUNTIME_DIR`）和用户 DBus。若运行在隔离沙箱中报 `Failed to create wl_display`，说明当前执行环境无图形会话权限。

---

### Windows 11

Windows 11 默认目录为 `$env:USERPROFILE\Pictures\Screenshots`，临时目录为 `$env:TEMP`。优先使用 skill 的 `uv` Python 环境（跨屏、裁剪、窗口框选最省事），无 Python 时可用纯 PowerShell 兜底。

#### 方案 A：Python（`uv` 环境：`pillow` + `mss`）

**关键前提**：任何截图或获取窗口坐标前，先调用 `SetProcessDpiAwarenessContext(-4)`（Per-Monitor V2），否则在 125%/150%/200% 缩放屏上画面会被裁切或模糊。

```python
import ctypes
from PIL import ImageGrab

ctypes.windll.user32.SetProcessDpiAwarenessContext(-4)

# 1) 全屏（所有显示器）
ImageGrab.grab(all_screens=True).save(r"C:\path\full.png")

# 2) 坐标区域 (x, y, w, h) —— 支持负坐标副屏
ImageGrab.grab(bbox=(x, y, x + w, y + h), all_screens=True).save(r"C:\path\region.png")
```

- **按显示器编号截取**（`mss`）：`monitors[0]` 为全部虚拟桌面，`monitors[1]` 为主屏，`monitors[2]` 等为副屏：

  ```python
  import ctypes, mss, mss.tools
  ctypes.windll.user32.SetProcessDpiAwarenessContext(-4)
  with mss.mss() as sct:
      shot = sct.grab(sct.monitors[1])
      mss.tools.to_png(shot.rgb, shot.size, output=r"C:\path\mon1.png")
  ```

- **活动窗口 / 指定窗口**：用 `ctypes.windll.user32.GetForegroundWindow()`（或 `EnumWindows` 按标题匹配句柄），再用 `dwmapi.DwmGetWindowAttribute(hwnd, 9, ctypes.byref(rect), ctypes.sizeof(rect))`（`DWMWA_EXTENDED_FRAME_BOUNDS = 9`）拿去阴影后的精确矩形，交给 `ImageGrab.grab(bbox=(left, top, right, bottom), all_screens=True)`。若目标窗口被遮挡，改用 `user32.PrintWindow(hwnd, hdc, 2)`（`PW_RENDERFULLCONTENT`）。

#### 方案 B：纯 PowerShell 兜底（零 Python 依赖）

需要 `Add-Type` 声明 `SetProcessDpiAwarenessContext(-4)`，再用 `System.Windows.Forms.SystemInformation::VirtualScreen` 与 `System.Drawing.Graphics::CopyFromScreen` 保存 PNG（适用于极简环境下的全屏/区域抓取）。

#### Windows 11 注意事项

- **必须开启 Per-Monitor DPI 感知**：缺少 `SetProcessDpiAwarenessContext(-4)` 是 Windows 11 截图偏位、裁切、发糊的头号原因。
- **副屏负坐标**：位于主屏左侧或上方的显示器坐标为负值；务必传 `all_screens=True` 或读取 `VirtualScreen` / `mss.monitors`。
- **窗口阴影边距**：`GetWindowRect` 包含 Win11 不可见阴影边框，优先用 `DwmGetWindowAttribute(..., 9, ...)`。
- **受保护画面**：DRM 视频、UAC 提权弹窗、部分独占全屏 DirectX 画面可能截成黑屏。

---

### 后处理速查（双端通用）

利用 skill 环境的 Pillow，可直接在一条命令内完成：

- 查尺寸：`Image.open(p).size`
- 裁剪：`img.crop((x, y, x + w, y + h))`
- 缩放减体积（如 4K 截屏用于视觉自检）：`img.thumbnail((1920, 1920))`
- 格式转换：`img.save("out.webp", quality=85)`
