import { lstat } from "node:fs/promises";
import { basename, dirname, resolve, sep } from "node:path";
import { checkWindowsPath } from "./windows-path.ts";
import { MAX_BYTES } from "../../npm/node_modules/pi-hashline-edit-pro/src/constants.ts";
import { ANCHOR_COUNT } from "../../npm/node_modules/pi-hashline-edit-pro/src/hashline/alphabet.ts";
import {
  assertRemovalSource,
  canonical,
  missing,
  pathKey,
  snapshot,
} from "./fs-state.ts";
import { applyChunks, parsePatch } from "./patch.ts";
import type { Change, Snapshot } from "./types.ts";

function tooManyLines(text: string): boolean {
  if (text.length <= ANCHOR_COUNT) return false;
  let count = /[\r\n]$/.test(text) ? 0 : 1;
  const ending = /\r\n?|\n/g;
  while (ending.test(text)) if (++count > ANCHOR_COUNT) return true;
  return false;
}

export async function planPatch(input: string, cwd: string, signal?: AbortSignal): Promise<Change[]> {
  signal?.throwIfAborted();
  const hunks = parsePatch(input);
  const states = new Map<string, Snapshot>();
  const originalModes = new Map<string, number | undefined>();
  const directories = new Set<string>();
  const take = async (path: string): Promise<Snapshot> => {
    // resolve() strips directory-only suffixes, even for Delete and Move.
    const leaf = basename(path);
    if (path.endsWith("/") || path.endsWith(sep) || leaf === "." || leaf === "..")
      throw new Error(`Patch file path uses directory syntax: ${path}`);
    // POSIX resolves '..' after traversing the preceding component. A lexical
    // collapse across a file or symlink could select a different victim.
    if (process.platform !== "win32" && path.split("/").includes("..")) {
      let prefix = path.startsWith("/") ? "/" : cwd;
      for (const part of path.split("/")) {
        if (part === ".." && !(await lstat(prefix)).isDirectory())
          throw new Error(`Invalid patch directory traversal: ${path}`);
        prefix = resolve(prefix, part);
      }
    }
    const logicalPath = resolve(cwd, path);
    if (process.platform === "win32") checkWindowsPath(logicalPath);
    const target = await canonical(logicalPath);
    if (directories.has(pathKey(target)))
      throw new Error(`Patch path is a directory: ${path}`);
    const previous = states.get(pathKey(target));
    // realpath still sees the original on disk, but after a planned removal
    // it cannot follow a leaf symlink to the now missing target.
    if (
      previous && previous.raw === undefined &&
      originalModes.get(pathKey(target)) !== undefined &&
      (await lstat(logicalPath)).isSymbolicLink()
    )
      throw new Error(`Patch would use a dangling symlink: ${path}`);
    if (previous && previous.path !== target && previous.info) {
      const actual = await snapshot(target, logicalPath);
      if (
        actual.info &&
        (actual.info.dev !== previous.info.dev ||
          actual.info.ino !== previous.info.ino)
      )
        throw new Error(
          `Case-sensitive Windows path aliases are not supported: ${path}`,
        );
    }
    const state = previous ?? (await snapshot(target, logicalPath));
    if (!originalModes.has(pathKey(target)))
      originalModes.set(pathKey(target), state.mode);
    return { ...state, logicalPath };
  };
  const ensureParents = async (target: Snapshot) => {
    for (let parent = dirname(target.path); ; parent = dirname(parent)) {
      const planned = states.get(pathKey(parent));
      // An original file must remain restorable by per-path undo after Delete/Move.
      if (planned?.raw !== undefined || originalModes.get(pathKey(parent)) !== undefined)
        throw new Error(`Patch parent is a file: ${parent}`);
      if (!planned && !directories.has(pathKey(parent))) {
        try {
          if (!(await lstat(parent)).isDirectory())
            throw new Error(`Patch parent is not a directory: ${parent}`);
        } catch (error) {
          if (!missing(error)) throw error;
        }
      }
      directories.add(pathKey(parent));
      if (dirname(parent) === parent) break;
    }
  };
  const changes: Change[] = [];
  for (const hunk of hunks) {
    signal?.throwIfAborted();
    const source = await take(hunk.path);
    signal?.throwIfAborted();
    if (hunk.kind !== "add" && source.raw === undefined)
      throw new Error(`File does not exist: ${hunk.path}`);
    if (
      (hunk.kind === "delete" || hunk.movePath !== undefined) &&
      originalModes.get(pathKey(source.path)) !== undefined
    )
      await assertRemovalSource(source);
    const contents =
      hunk.kind === "delete"
        ? undefined
        : hunk.kind === "add"
          ? hunk.contents
          : hunk.chunks.length === 0
            ? source.raw
            : applyChunks(source.raw!, source.logicalPath, hunk.chunks);
    if (contents?.includes("\0"))
      throw new Error("Patch contents cannot contain NUL bytes.");
    if (
      contents !== undefined &&
      Buffer.byteLength(contents, "utf8") > MAX_BYTES
    )
      throw new Error(
        `Patch result exceeds hashline's byte limit: ${source.logicalPath}`,
      );
    if (contents !== undefined && tooManyLines(contents))
      throw new Error(
        `Patch result exceeds hashline's ${ANCHOR_COUNT}-line limit: ${source.logicalPath}`,
      );
    const destination =
      hunk.movePath === undefined ? undefined : await take(hunk.movePath);
    if (
      destination &&
      (pathKey(destination.path) === pathKey(source.path) ||
        (source.info &&
          destination.info &&
          source.info.dev === destination.info.dev &&
          source.info.ino === destination.info.ino))
    )
      throw new Error(
        `Move source and destination are the same file: ${hunk.path}`,
      );
    const target = destination ?? source;
    // Newly created paths are owned by this process, with the mode inherited by Move.
    if (
      contents !== undefined &&
      contents !== target.raw &&
      target.raw !== undefined &&
      target.info === undefined &&
      target.mode !== undefined &&
      (target.mode & 0o200) === 0 &&
      (process.platform === "win32" || process.getuid?.() !== 0)
    )
      throw new Error(`Patch target will be read-only: ${target.logicalPath}`);
    const mode =
      target.raw !== undefined
        ? target.mode
        : (originalModes.get(pathKey(target.path)) ??
          (destination ? source.mode : undefined) ??
          0o666 & ~process.umask());
    if (contents !== undefined) await ensureParents(target);
    changes.push({ source, destination, contents, kind: hunk.kind });
    states.set(pathKey(source.path), {
      ...source,
      info: destination || contents === undefined ? undefined : source.info,
      mode: destination || contents === undefined ? undefined : mode,
      raw: destination ? undefined : contents,
    });
    if (destination)
      states.set(pathKey(destination.path), {
        ...destination,
        mode,
        raw: contents,
      });
  }
  // writeAtomic updates hardlinks in place. Path-only virtual states cannot model
  // a write through one alias changing a second path mentioned by this patch.
  const aliases = new Map<string, Set<string>>();
  const writes = new Set<string>();
  for (const change of changes) {
    for (const source of [change.source, change.destination]) {
      if (!source?.info) continue;
      const identity = `${source.info.dev}:${source.info.ino}`;
      const paths = aliases.get(identity) ?? new Set<string>();
      paths.add(pathKey(source.path));
      aliases.set(identity, paths);
    }
    const target = change.destination ?? change.source;
    if (change.contents !== undefined && change.contents !== target.raw)
      writes.add(pathKey(target.path));
  }
  for (const paths of aliases.values())
    if (paths.size > 1 && [...paths].some((path) => writes.has(path)))
      throw new Error(
        `Patch writes through hardlink aliases: ${[...paths].join(", ")}. Patch one alias at a time.`,
      );
  return changes;
}
