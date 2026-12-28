import { execFile } from "node:child_process";
import { release } from "node:os";
import { promisify } from "node:util";
import type { ImageContent } from "@earendil-works/pi-ai";
import { convertToPng } from "@earendil-works/pi-coding-agent";
import { getNativeClipboard } from "@earendil-works/pi-tui";

export const maxBytes = 24 * 1024 * 1024;
export const maxPixels = 40_000_000;
const tooLarge = "图片超过 24 MiB。";

// File names and advertised clipboard types are hints, not proof of the format.
export function imageFromBytes(bytes: Buffer): ImageContent {
  if (bytes.length > maxBytes) throw Error(tooLarge);
  const header = bytes.toString("hex", 0, 12);
  let mimeType: string;
  if (header.startsWith("89504e470d0a1a0a")) mimeType = "image/png";
  else if (header.startsWith("ffd8ff")) mimeType = "image/jpeg";
  else if (/^GIF8[79]a/.test(bytes.toString("latin1", 0, 6))) mimeType = "image/gif";
  else if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") mimeType = "image/webp";
  else throw Error("只支持 PNG、JPEG、GIF 和 WebP 图片。");
  return { type: "image", mimeType, data: bytes.toString("base64") };
}

// Native Windows wraps CF_DIB in a BMP. A 32-bit 4K desktop already needs
// 32 MiB uncompressed. Bound the raw bitmap before conversion, then cap the PNG.
async function bitmapToPng(image: Buffer): Promise<ImageContent> {
  if (image.length < 26) throw Error("剪贴板位图不完整。");
  const core = image.readUInt32LE(14) === 12;
  const width = core ? image.readUInt16LE(18) : image.readInt32LE(18);
  const height = core ? image.readUInt16LE(20) : Math.abs(image.readInt32LE(22));
  if (width <= 0 || !height || width * height > maxPixels || image.length > maxPixels * 4 + 4096) {
    throw Error("剪贴板位图尺寸无效或超过 4000 万像素。");
  }
  const png = await convertToPng(image.toString("base64"), "image/bmp");
  if (!png) throw Error("剪贴板位图转为 PNG 失败。");
  if (Buffer.byteLength(png.data, "base64") > maxBytes) throw Error(tooLarge);
  return { type: "image", ...png };
}

const exec = promisify(execFile);
async function run(program: string, args: string[], signal: AbortSignal) {
  try {
    const { stdout } = await exec(program, args, {
      cwd: "/", encoding: "buffer", windowsHide: true, signal, killSignal: "SIGKILL", maxBuffer: maxBytes,
    });
    return stdout;
  } catch (error) {
    // Do not pass clipboard contents, command lines or stderr through to the TUI.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw Error(tooLarge);
    if (code === "ENOENT") throw Error(`找不到 ${program}。`);
    throw Error(`${program} 无法读取剪贴板。`);
  }
}

// Use a binary stream, not a temporary file or a console-code-page-dependent string.
const windowsPaste = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$out = [Console]::OpenStandardOutput()
$image = [System.Windows.Forms.Clipboard]::GetImage()
if ($image) {
  $buffer = New-Object System.IO.MemoryStream
  $image.Save($buffer, [Drawing.Imaging.ImageFormat]::Png)
  $buffer.WriteTo($out)
} else {
  $text = [Text.Encoding]::UTF8.GetBytes([Windows.Forms.Clipboard]::GetText())
  $out.WriteByte(0)
  $out.Write($text, 0, $text.Length)
}`;

// null: the selected clipboard is empty. undefined: let Pi handle files or an
// unsupported platform. Never probe a second display just because the first is empty.
export async function readClipboard(signal: AbortSignal, {
  platform = process.platform, env = process.env, kernel = release(),
  native = getNativeClipboard, command = run,
} = {}): Promise<ImageContent | string | null | undefined> {
  const linux = platform === "linux";
  const wsl = linux && (env.WSL_DISTRO_NAME || env.WSL_INTEROP || /microsoft|wsl/i.test(kernel));
  const wayland = linux && (env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === "wayland");
  if (env.TERMUX_VERSION) return;

  if (!wsl && !wayland) {
    const clipboard = native();
    // Preserve Pi's Finder file handling, including quoting and spacing.
    if ((await clipboard?.getFilePaths?.())?.length) return;
    const bytes = await clipboard?.getImage();
    signal.throwIfAborted();
    if (bytes?.length) {
      const image = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return image.toString("latin1", 0, 2) === "BM" ? bitmapToPng(image) : imageFromBytes(image);
    }
    if (bytes !== undefined) {
      const text = await clipboard?.getText();
      if (text !== undefined) return text;
    }
  }

  if (platform === "win32" || wsl) {
    const bytes = await command("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", windowsPaste], signal);
    return bytes[0] === 0 ? bytes.toString("utf8", 1) || null : imageFromBytes(bytes);
  }
  if (!linux || (!wayland && !env.DISPLAY)) return;

  const read = (type?: string) => wayland
    ? command("wl-paste", type ? ["--no-newline", "--type", type] : ["--list-types"], signal)
    : command("xclip", ["-selection", "clipboard", "-out", "-target", type ?? "TARGETS"], signal);
  const types = (await read()).toString("utf8").split(/\r?\n/);
  const type = ["image/png", "image/jpeg", "image/webp", "image/gif"].find(t => types.includes(t));
  if (type) return imageFromBytes(await read(type));
  const text = types.find(t => /^text\/plain(?:;|$)/i.test(t)) ?? types.find(t => t === "UTF8_STRING" || t === "STRING");
  if (text) return (await read(text)).toString("utf8");
  if (types.some(t => t.startsWith("image/"))) throw Error("请将剪贴板图片另存为 PNG 后拖入。");
  return null;
}
