import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";

// Accept only a whole drop, never search prose for image paths. No shell expansion.
export function imagePaths(text: string, cwd: string, explicit = false, windows = process.platform === "win32") {
  if (text.length > 32768) return;
  const paths: string[] = [];
  // On Windows a backslash is a separator, not a shell escape for a space.
  const tokens = windows
    ? /"([^"\r\n]+)"|'((?:''|[^'\r\n])+)'|(?!')[^\s"]+|\s+|./gu
    : /"([^"\r\n]+)"|'([^'\r\n]+)'|(?!')(?:\\ |[^\s"])+|\s+|./gu;
  for (const match of text.trim().matchAll(tokens)) {
    if (!match[0].trim()) continue;
    let path = windows
      ? match[1] ?? match[2]?.replaceAll("''", "'") ?? match[0]
      : match[1] ?? match[2] ?? match[0].replaceAll("\\ ", " ");
    if (/^file:\/\//i.test(path)) {
      if (!/^file:\/\/\//i.test(path) || /[?#]/.test(path)) return;
      try { path = fileURLToPath(path, { windows }); } catch { return; }
    }
    if (!/\.(?:png|jpe?g|gif|webp)$/i.test(path) || /\p{Cc}|^[\\/]{2}/u.test(path)) return;
    if (!(windows ? /^[a-z]:[\\/]/i.test(path) : posix.isAbsolute(path))) {
      if (!explicit || path.includes(":")) return;
      path = (windows ? win32 : posix).resolve(cwd, path);
      if (/\p{Cc}|^[\\/]{2}/u.test(path)) return;
    }
    paths.push(path);
  }
  return paths.length ? paths : undefined;
}
