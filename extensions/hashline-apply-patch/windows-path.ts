import { win32 } from "node:path";

// Win32 aliases trailing dots/spaces and treats colons as alternate streams.
// Reject these before canonicalization so preflight and writes agree.
export function checkWindowsPath(path: string): void {
  if (/^[\\/]{2}\.[\\/]/.test(path))
    throw new Error(`Invalid Windows device path: ${path}`);
  const root = win32.parse(path).root;
  for (const part of path.slice(root.length).split(/[\\/]/)) {
    if (!part || part === "." || part === "..") continue;
    if (
      /[<>:"|?*\x00-\x1f]|[. ]$/.test(part) ||
      /^(?:CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|(?:COM|LPT)[1-9¹²³]) *(?:\.|$)/i.test(part)
    ) {
      throw new Error(`Invalid Windows path component: ${part}`);
    }
  }
}
