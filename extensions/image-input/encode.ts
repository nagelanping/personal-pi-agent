import { execFile } from "node:child_process";
import type { ImageContent } from "@earendil-works/pi-ai";
import { resizeImage, type ResizedImage } from "@earendil-works/pi-coding-agent";
import { getImageDimensions, type ImageDimensions } from "@earendil-works/pi-tui";
import { maxBytes as attachmentLimit } from "./clipboard.ts";

const KiB = 1024, MiB = 1024 * KiB;

function webp(bytes: Buffer, width: number, height: number, quality: number, lossless = false) {
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile("ffmpeg", [
      "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "pipe", "-f", bytes[0] === 0xff ? "jpeg_pipe" : "png_pipe", "-i", "pipe:0",
      "-vf", `scale=${width}:${height}:flags=lanczos+accurate_rnd,format=bgra`,
      "-c:v", "libwebp", "-compression_level", "3", "-quality", String(quality), "-lossless", lossless ? "1" : "0",
      "-frames:v", "1", "-f", "webp", "pipe:1",
    ], {
      cwd: "/", shell: false, windowsHide: true, encoding: "buffer", env: { ...process.env, FFREPORT: undefined },
      timeout: 8000, killSignal: "SIGKILL", maxBuffer: attachmentLimit,
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
    // A decoder that exits early can close stdin before execFile calls back.
    child.stdin?.on("error", reject).end(bytes);
  });
}

// Pi applies JPEG/WebP EXIF before resizing. Don't flatten possible animations,
// or silently accept its JPEG candidate when the source may contain alpha.
function features(bytes: Buffer, mime: string) {
  if (mime === "image/gif") return { animated: true };
  if (mime === "image/webp") {
    const chunk = bytes.toString("ascii", 12, 16);
    return { animated: chunk === "VP8X" && !!(bytes[20] & 2), alpha: chunk === "VP8L" || (chunk === "VP8X" && !!(bytes[20] & 16)) };
  }
  if (mime !== "image/png") return {};
  let alpha = bytes[25] === 4 || bytes[25] === 6;
  for (let i = 8; i + 12 <= bytes.length; i += bytes.readUInt32BE(i) + 12) {
    const chunk = bytes.toString("ascii", i + 4, i + 8);
    if (chunk === "acTL") return { animated: true };
    if (chunk === "eXIf") return { exif: true };
    if (chunk === "tRNS") alpha = true;
    if (chunk === "IEND") break;
  }
  return { alpha };
}

export async function encodeAttachment(
  source: ImageContent & { dimensions: ImageDimensions }, mode: "高清" | "小图",
  limits: Parameters<typeof resizeImage>[2], resize = resizeImage, encode = webp,
): Promise<ResizedImage & { warning?: string }> {
  if (mode !== "高清" && mode !== "小图") throw Error("只有高清和小图可以作为附件发送。");
  const small = mode === "小图";
  const edge = small ? 1800 : Infinity;
  const maxWidth = Math.min(edge, limits?.maxWidth ?? 2000);
  const maxHeight = Math.min(edge, limits?.maxHeight ?? 2000);
  const maxBytes = limits?.maxBytes ?? 4.5 * MiB;
  const jpegQuality = small ? 75 : 90;
  const hard = { maxWidth, maxHeight, maxBytes, jpegQuality };
  const bytes = Buffer.from(source.data, "base64");
  const { widthPx: originalWidth, heightPx: originalHeight } = source.dimensions;
  if (![maxWidth, maxHeight, maxBytes, originalWidth, originalHeight].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw Error("图片尺寸或模型图片限制无效。");
  }
  const scale = Math.min(1, maxWidth / originalWidth, maxHeight / originalHeight);
  const fits = scale === 1 && source.data.length < maxBytes;
  const target = small ? 512 * KiB : 3 * MiB;
  const { animated, alpha, exif } = features(bytes, source.mimeType);

  async function native(options: typeof hard, warning?: string): Promise<ResizedImage & { warning?: string }> {
    // Avoid two successive rounds of aspect-ratio rounding in Pi for very wide PNGs.
    const bounds = source.mimeType === "image/png" && scale < 1
      ? { ...options, maxWidth: Math.max(1, Math.round(originalWidth * scale)) } : options;
    const result = await resize(bytes, source.mimeType, bounds).catch(() => null);
    if (!result || !result.data || result.data.length >= maxBytes || !(result.width > 0 && result.height > 0 &&
      result.width <= maxWidth && result.height <= maxHeight && result.width <= result.originalWidth && result.height <= result.originalHeight)) {
      throw Error("Pi 无法解码图片或缩放至模型限制内，请检查图片或另存为 PNG。");
    }
    if (fits && options !== hard && Buffer.byteLength(result.data, "base64") > bytes.length) return native(hard, warning);
    if (alpha && result.mimeType === "image/jpeg") {
      warning = (warning ?? "") + "Pi 已将图片转为 JPEG，如有透明区域将失去透明效果。";
    }
    return { ...result, warning, wasResized: result.width !== result.originalWidth || result.height !== result.originalHeight };
  }

  if (animated || exif) {
    const reason = animated ? "保留 GIF 或动画帧" : "保留 PNG 的 EXIF 信息";
    if (!fits) throw Error(animated
      ? "GIF 或动画超限，请另存为静态 PNG 或按 F7 改发路径。"
      : "带 EXIF 的 PNG 超限，请按 F7 改发路径，或校正方向后另存为不含 EXIF 的 PNG。");
    const original = await native(hard);
    if (original.data !== source.data) throw Error(`Pi 无法${reason}。`);
    return bytes.length > target ? { ...original, warning: `为${reason}，已保留附件字节。` } : original;
  }
  if (fits && bytes.length <= (small ? 64 * KiB : target)) return native(hard);

  let warning: string | undefined;
  const plainJpeg = source.mimeType === "image/jpeg" && !bytes.includes("Exif\0\0");
  if (source.mimeType === "image/png" || plainJpeg) {
    try {
      // Retry from the source, not an already lossy WebP. Base64 is padded
      // in groups of four, and Pi requires a strict inequality.
      const budget = Math.min(target, Math.floor((maxBytes - 1) / 4) * 3);
      let ratio = scale;
      for (let attempt = 0; attempt < 3; attempt++) {
        const width = Math.max(1, Math.round(originalWidth * ratio));
        const height = Math.max(1, Math.round(originalHeight * ratio));
        let output = await encode(bytes, width, height, jpegQuality);
        // Repeated text and grids can inflate dramatically with lossy WebP.
        // Try lossless at the same resolution before sacrificing more pixels.
        if (attempt === 0 && source.mimeType === "image/png" && scale < 1 &&
            output.length > Math.max(64 * KiB, bytes.length * 2)) {
          const lossless = await encode(bytes, width, height, jpegQuality, true);
          if (lossless.length < output.length) output = lossless;
        }
        if (fits && output.length >= bytes.length && bytes.length <= target) return await native(hard);
        if (output.length > budget) {
          ratio *= 0.9 * Math.sqrt(budget / output.length);
          continue;
        }
        const mimeType = "image/webp";
        const data = output.toString("base64");
        const size = getImageDimensions(data, mimeType);
        if (size?.widthPx !== width || size.heightPx !== height) throw Error();
        const check = await resize(output, mimeType, hard);
        if (!check || check.data !== data || check.width !== width || check.height !== height) throw Error();
        return { data, mimeType, width, height, originalWidth, originalHeight, wasResized: width !== originalWidth || height !== originalHeight };
      }
      warning = "WebP 超出大小限制，已改用 Pi 内置图片处理。";
    } catch {
      warning = "FFmpeg 或 WebP 不可用，已改用 Pi 内置图片处理。";
    }
  }

  return native({ ...hard, maxBytes: Math.min(maxBytes, Math.floor(target / 3) * 4 + 1) }, warning);
}
