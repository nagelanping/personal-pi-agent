# 在 Pi 输入框附图

在终端里拖入图片，或按 **Ctrl+V** 粘贴截图。输入框出现 `[小图#…]` 才表示已经附图。按 Enter 后，图片数据和文字一同进入用户消息，模型不需要读取原文件。

- **F7** 在小图和原图之间切换，对这条消息的所有图片标记生效。新消息默认使用小图。
- **F8** 把末行的图片路径转成附件。终端拖放只打出路径、使用相对路径，或终端不支持分段粘贴时用它。含空格的路径加引号。举例：`"C:\Pictures\示例 1.png"`、`"/home/me/示例 1.png"`。
- 光标移到标记处可预览源图；在草稿末尾按退格键可删除末尾的附件。发送后可用 Pi 的工具展开键（默认 Ctrl+O）查看本次会话内的预览。实际图像显示取决于终端支持。

自动转换只识别终端以 bracketed paste 送入的整段本地图片绝对路径或 `file:///` 地址，不扫描说明文字里的路径。接受 PNG、JPEG、GIF、WebP。单图最多 24 MiB、4000 万像素，单次最多 12 张，草稿内图片编码合计不超过 64 MiB。输入失败时确认标记仍在再提交。标记不能在重载、切换分支或已发送后用来重新附图。

**小图**的长边至多 1024 像素，Base64 编码小于 1 MiB，已达标时不强制转码。**原图**按附图时的文件字节或剪贴板导出的字节判断。发送前用 Pi 自己的缩放函数核对；当前模型下会被缩放或转换的原图不发出，可按 F7 改发小图。原图限空闲状态下支持图像的非路由模型。模型切换、其他扩展和服务端仍可能处理图像。全局 `images.autoResize` 不变。

## 安装与冲突

Pi 自动发现 `extensions/image-input/index.ts`。它通过 `npm/node_modules/pi-image-paste/dist/index.js` 使用 1.0.0 的剪贴板和预览组件。在 `settings.json` 的 `packages` 中仅保留以下资源声明，不再启用这个包自己的编辑器：

```json
{ "source": "npm:pi-image-paste@1.0.0", "extensions": [] }
```

`pi-cc-extensions.json` 中设 `"enableEditorPrefix": false`。Pi 主输入框只能有一个编辑器，不要同时让其他插件接管。改完后 `/reload`。Linux 的截图粘贴依赖 `wl-paste` 或 `xclip`；Windows 使用 PowerShell，默认也可按 Alt+V。终端拦截快捷键时，仍可用本地文件路径附图。

从仓库根目录运行 `node extensions/tests/run.mjs image-input`。测试使用合成图片和模拟剪贴板。
