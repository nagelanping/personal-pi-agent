import { win32 } from "node:path";

const reserved = /^(?:CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|(?:COM|LPT)[1-9¹²³]) *(?:\.|$)/i;
const invalid = /[<>:"|?*\x00-\x1f]|[. ]$/;

// NTFS $UpCase predates many reversible Unicode pairs (e.g. Georgian
// Mtavruli). Restrict folding to ranges verified on Windows 11 NTFS by
// creating each BMP lowercase name and checking its uppercase alias.
const ntfsCaseRanges = /[a-z\u00e0-\u019a\u019e-\u023c\u0242-\u0251\u0253-\u025b\u0260\u0263\u0268\u0269\u026b\u026f-\u0275\u027d\u0280\u0283\u0288-\u0292\u0371-\u03f2\u03f8-\u0523\u0561-\u0586\u1d79\u1d7d\u1e01-\u1ff3\u214e-\u24e9\u2c30-\u2c5e\u2c61-\u2ce3\u2d00-\u2d25\ua641-\ua65f\ua663-\ua697\ua723-\ua78c\uff41-\uff5a]/g;

// Approximate NTFS's per-UTF-16-unit upcase table with reversible pairs.
// Whole-string case conversion merges distinct names (K/K) and depends on
// surrounding letters for Greek sigma. Intentionally omit the Unicode flag.
export function windowsPathKey(path: string): string {
  return path.replace(ntfsCaseRanges, (unit) => {
    // Greek iota subscripts expand under full JS uppercasing. NTFS uses
    // their single-unit titlecase counterparts instead.
    if (/[\u1f80-\u1f87\u1f90-\u1f97\u1fa0-\u1fa7]/.test(unit))
      return String.fromCharCode(unit.charCodeAt(0) + 8);
    if (/[\u1fb3\u1fc3\u1ff3]/.test(unit))
      return String.fromCharCode(unit.charCodeAt(0) + 9);
    const upper = unit.toUpperCase();
    return upper.length === 1 && upper.toLowerCase() === unit ? upper : unit;
  });
}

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
