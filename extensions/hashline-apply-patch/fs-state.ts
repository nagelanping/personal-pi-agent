import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rm,
} from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { TextDecoder } from "node:util";
import { MAX_BYTES } from "../../npm/node_modules/pi-hashline-edit-pro/src/constants.ts";
import type { Snapshot } from "./types.ts";
import { windowsPathKey } from "./windows-path.ts";

export function missing(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

export function pathKey(path: string): string {
  return process.platform === "win32" ? windowsPathKey(path) : path;
}

export async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!missing(error)) throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return resolve(await canonical(parent), basename(path));
  }
}

export async function snapshot(
  path: string,
  logicalPath = path,
): Promise<Snapshot> {
  try {
    const info = await lstat(path);
    if (!info.isFile()) throw new Error(`Not a regular file: ${logicalPath}`);
    if (info.size > MAX_BYTES)
      throw new Error(`File exceeds hashline's byte limit: ${logicalPath}`);
    const bytes = await readFile(path);
    let raw: string;
    try {
      raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch (cause) {
      throw new Error(`Invalid UTF-8 in ${logicalPath}. Only UTF-8 text files are supported.`, { cause });
    }
    if (raw.includes("\0"))
      throw new Error(`Binary files are not supported: ${logicalPath}`);
    return { path, logicalPath, info, mode: info.mode & 0o7777, raw };
  } catch (error) {
    if (!missing(error)) throw error;
    return { path, logicalPath, raw: undefined };
  }
}

export async function assertRemovalSource(source: Snapshot): Promise<void> {
  const info = await lstat(source.logicalPath);
  if (info.isSymbolicLink())
    throw new Error(
      `Delete/Move refuses a symlink source: ${source.logicalPath}`,
    );
  if (
    !info.isFile() ||
    pathKey(await canonical(source.logicalPath)) !== pathKey(source.path) ||
    (source.info &&
      (info.dev !== source.info.dev ||
        info.ino !== source.info.ino ||
        info.mode !== source.info.mode))
  )
    throw new Error(`File changed before Delete/Move: ${source.logicalPath}`);
}

export async function assertUnchanged(source: Snapshot): Promise<Snapshot> {
  const current = await snapshot(source.path, source.logicalPath);
  if (
    pathKey(await canonical(source.logicalPath)) !== pathKey(source.path) ||
    current.raw !== source.raw ||
    (source.info &&
      (current.info?.dev !== source.info.dev ||
        current.info?.ino !== source.info.ino ||
        current.info?.mode !== source.info.mode ||
        current.info?.mtimeMs !== source.info.mtimeMs))
  )
    throw new Error(
      `File changed during patch preparation: ${source.logicalPath}. Read it again.`,
    );
  return current;
}

const UNSUPPORTED_LINK_CODES = new Set([
  "EACCES",
  "EINVAL",
  "EPERM",
  "ENOSYS",
  "ENOTSUP",
  "EOPNOTSUPP",
  "EXDEV",
]);

/**
 * Publishes a fully written temporary file as a new target without overwriting.
 * POSIX uses a hard link; Windows volumes without hard links (FAT32/exFAT, some shares)
 * fall back to an exclusive create plus direct write.
 */
async function publishNewFile(
  temporary: string,
  targetPath: string,
  contents: string,
  mode: number,
): Promise<void> {
  try {
    await link(temporary, targetPath);
    return;
  } catch (error) {
    if (
      process.platform !== "win32" ||
      !(error instanceof Error) ||
      !("code" in error) ||
      typeof error.code !== "string" ||
      !UNSUPPORTED_LINK_CODES.has(error.code)
    ) {
      throw error;
    }
  }
  const handle = await open(targetPath, "wx", mode);
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(targetPath, { force: true });
    throw error;
  }
  await handle.close();
}

export async function createFile(
  target: Snapshot,
  contents: string,
  mode: number,
  signal?: AbortSignal,
): Promise<void> {
  await mkdir(dirname(target.path), { recursive: true });
  const temporary = resolve(
    dirname(target.path),
    `.pi-apply-patch-${randomUUID()}`,
  );
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(contents, "utf8");
      await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    signal?.throwIfAborted();
    await assertUnchanged(target);
    signal?.throwIfAborted();
    await publishNewFile(temporary, target.path, contents, mode);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function checkWritableParent(path: string): Promise<void> {
  let parent = dirname(path);
  while (true) {
    try {
      if (!(await lstat(parent)).isDirectory()) {
        parent = dirname(parent);
        continue;
      }
      await access(parent, constants.W_OK | constants.X_OK);
      return;
    } catch (error) {
      if (!missing(error) || parent === dirname(parent)) throw error;
      parent = dirname(parent);
    }
  }
}
