import { win32 } from "node:path";

const reserved = /^(?:CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|(?:COM|LPT)[1-9¹²³]) *(?:\.|$)/i;
const invalid = /[<>:"|?*\x00-\x1f]|[. ]$/;

// Win32 aliases trailing dots/spaces and treats colons as alternate streams.
// Reject these before canonicalization so preflight and writes agree.
export function checkWindowsPath(path: string): void {
  // Parse extended UNC as a share too: win32.parse stops at "\\?\UNC\".
  const normalized = path.replaceAll("\\", "/");
  const unc = normalized.replace(/^\/\/\?\/UNC\//i, "//");
  if (unc.startsWith("//?/")) {
    if (!/^\/\/\?\/(?:[a-z]:|Volume\{[0-9a-f-]+\})\//i.test(unc))
      throw new Error(`Invalid Windows device path: ${path}`);
  } else if (unc.startsWith("//")) {
    const [server, share] = unc.slice(2).split("/", 2);
    if (!server || server === "." || !share || /^(pipe|mailslot)$/i.test(share))
      throw new Error(`Invalid Windows device path: ${path}`);
    if (invalid.test(share))
      throw new Error(`Invalid Windows path component: ${share}`);
  }
  const root = win32.parse(unc).root;
  for (const part of unc.slice(root.length).split("/")) {
    if (!part || part === "." || part === "..") continue;
    if (invalid.test(part) || reserved.test(part)) {
      throw new Error(`Invalid Windows path component: ${part}`);
    }
  }
}
