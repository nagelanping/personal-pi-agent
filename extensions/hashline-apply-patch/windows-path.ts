import { win32 } from "node:path";

const reserved = /^(?:CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|(?:COM|LPT)[1-9¹²³]) *(?:\.|$)/i;

// Win32 aliases trailing dots/spaces and treats colons as alternate streams.
// Reject these before canonicalization so preflight and writes agree.
export function checkWindowsPath(path: string): void {
  if (/^[\\/]{2}\.[\\/]/.test(path))
    throw new Error(`Invalid Windows device path: ${path}`);
  const root = win32.parse(path).root;
  // win32.parse treats the first extended namespace component as a UNC share.
  const device = /^[\\/]{2}\?[\\/]([^\\/]+)/.exec(root)?.[1];
  if (device && (reserved.test(device) || /^pipe$/i.test(device)))
    throw new Error(`Invalid Windows device path: ${path}`);
  for (const part of path.slice(root.length).split(/[\\/]/)) {
    if (!part || part === "." || part === "..") continue;
    if (
      /[<>:"|?*\x00-\x1f]|[. ]$/.test(part) ||
      reserved.test(part)
    ) {
      throw new Error(`Invalid Windows path component: ${part}`);
    }
  }
}
