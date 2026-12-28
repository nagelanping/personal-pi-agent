import { createHash } from "node:crypto";
import {
  closeSync, lstatSync, mkdirSync, openSync, readdirSync, readSync,
  realpathSync, rmdirSync, unlinkSync, type Stats,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

const day = 86_400_000;
const project = /^--.*--$/s;
// Pi 1.12: ISO timestamp with colons and dots replaced, then a UUID or --session-id.
const session = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)$/i;
const marker = /^\.pi-live-(\d+)-([0-9a-f]{32})-[0-9a-f]{32}$/;
const key = (stem: string) => createHash("sha256").update(stem.toLowerCase()).digest("hex").slice(0, 32);
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

// A resumed session may have a very old mtime. Protect its whole family across
// Pi processes without touching the JSONL or keeping file descriptors open.
export function protect(root: string, file: string) {
  // Pi preserves --session aliases. Match an existing transcript to the
  // physical path seen by inventory; new sessions may not be on disk yet.
  const logical = relative(root, file);
  // On Windows only the native resolver restores on-disk casing (e.g. TASKS or .JSONL aliases).
  const canonical = process.platform === "win32" ? realpathSync.native : realpathSync;
  const physical = stat(root)?.isDirectory() && stat(file)
    ? relative(canonical(root), canonical(file))
    : logical;
  const parts = physical.split(sep);
  if (!project.test(parts[0]) || !physical.endsWith(".jsonl")) return;
  if (parts.length !== 2 && !(parts.length === 4 && parts[2] === "tasks")) return;
  const stem = parts.length === 2 ? basename(physical, ".jsonl") : parts[1];
  if (!session.test(stem)) return;
  // Aliases receive protection, not additional authority to trigger cleanup.
  const main = parts.length === 2 && logical === physical;
  if (!stat(root)) mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!stat(root)?.isDirectory()) return;
  // A reload reuses this marker without an unprotected shutdown/start gap.
  const family = key(stem);
  const lease = join(root, `.pi-live-${process.pid}-${family}-${key(resolve(file))}`);
  mkdirSync(lease, { recursive: true, mode: 0o700 });
  return { main, family, release: () => { if (stat(lease)?.isDirectory()) rmdirSync(lease); } };
}

function activeFamilies(root: string, reap: boolean) {
  const active = new Set<string>();
  for (const name of readdirSync(root)) {
    const match = marker.exec(name);
    if (!match) continue;
    try {
      process.kill(Number(match[1]), 0); // Existence check only; sends no signal.
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        if (reap && stat(join(root, name))?.isDirectory()) rmdirSync(join(root, name));
        continue;
      }
    }
    active.add(match[2]); // Also retain on permission errors.
  }
  return active;
}

type Candidate = { path: string; id: string; family: string; before: Stats };

function inventory(root: string) {
  const files: Candidate[] = [];
  function visit(dir: string, parent?: string) {
    if (!stat(dir)?.isDirectory()) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (!parent && entry.isDirectory() && session.test(entry.name)) {
        visit(join(path, "tasks"), entry.name);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const stem = basename(path, ".jsonl");
        const id = session.exec(stem)?.[1];
        if (!id) continue;
        const before = stat(path);
        if (before?.isFile() && before.nlink === 1) files.push({ path, id, family: parent ?? stem, before });
      }
    }
  }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory() && project.test(entry.name)) visit(join(root, entry.name));
  }
  return files;
}

function unchanged({ path, before }: Candidate) {
  const current = stat(path);
  return current?.isFile() && current.nlink === 1 && before.dev === current.dev && before.ino === current.ino &&
    before.mtimeMs === current.mtimeMs && before.ctimeMs === current.ctimeMs && before.size === current.size &&
    relative(dirname(path), realpathSync(dirname(path))) === "";
}

// Only inspect headers under pressure. A foreign or broken file must not
// count towards reclaimable storage and cause unrelated deletions.
function validSession(file: Candidate, buffer: Buffer) {
  if (!unchanged(file)) return false;
  const fd = openSync(file.path, "r");
  try {
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    const end = buffer.subarray(0, bytes).indexOf(10);
    if (end < 0) return false;
    const header = JSON.parse(buffer.toString("utf8", 0, end));
    return header?.type === "session" && header.id === file.id;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  } finally {
    closeSync(fd);
  }
}

export function checkStorage(root: string, limit: number, owner?: ReturnType<typeof protect>) {
  if (!Number.isSafeInteger(limit) || limit <= 0) throw Error("会话容量上限无效");
  if (!stat(root)?.isDirectory()) return { bytes: 0, count: 0, removed: 0, freed: 0 };
  root = realpathSync(root);
  const files = inventory(root);
  const result = { bytes: files.reduce((sum, f) => sum + f.before.size, 0), count: files.length, removed: 0, freed: 0 };
  if (result.bytes <= limit) return result;

  // Only an over-budget main session takes the deletion lock. The header
  // pass below rechecks the snapshot, excluding files another process removed.
  const lock = join(root, ".pi-retention.lock");
  if (owner?.main) {
    const old = stat(lock);
    if (old?.isDirectory() && Date.now() - old.mtimeMs > day) rmdirSync(lock);
    try { mkdirSync(lock, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return result;
      throw error;
    }
  }
  try {
    const buffer = Buffer.alloc(8192);
    const sessions = files.filter(f => validSession(f, buffer));
    result.bytes = sessions.reduce((sum, f) => sum + f.before.size, 0);
    result.count = sessions.length;
    if (!owner?.main || result.bytes <= limit) return result;
    const active = activeFamilies(root, true);
    active.add(owner.family);
    const cutoff = Date.now() - day;
    sessions.sort((a, b) => a.before.mtimeMs - b.before.mtimeMs || (a.path < b.path ? -1 : 1));
    for (const file of sessions) {
      if (result.bytes <= limit || file.before.mtimeMs >= cutoff) break;
      const family = key(file.family);
      if (active.has(family)) continue;
      if (activeFamilies(root, false).has(family) || !unchanged(file)) break;
      unlinkSync(file.path);
      result.removed++;
      result.count--;
      result.bytes -= file.before.size;
      result.freed += file.before.size;
    }
    return result;
  } finally {
    if (owner?.main) rmdirSync(lock);
  }
}
