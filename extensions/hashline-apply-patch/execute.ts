import {
  truncateHead,
  withFileMutationQueue,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { constants } from "node:fs";
import { access, unlink } from "node:fs/promises";
import { writeAtomic } from "../../npm/node_modules/pi-hashline-edit-pro/src/fs-write.ts";
import {
  deleteUndo,
  getSnapshot,
  getUndoEntry,
  loadHashStore,
  upsertUndo,
  type HashStore,
} from "../../npm/node_modules/pi-hashline-edit-pro/src/hash-store.ts";
import {
  stripBOM,
  toLF,
} from "../../npm/node_modules/pi-hashline-edit-pro/src/normalize.ts";
import { genDiff } from "../../npm/node_modules/pi-hashline-edit-pro/src/replace-diff.ts";
import { splitSeparators } from "../../npm/node_modules/pi-hashline-edit-pro/src/line-endings.ts";
import {
  assertRemovalSource,
  assertUnchanged,
  checkWritableParent,
  createFile,
  snapshot,
} from "./fs-state.ts";
import { planPatch } from "./plan.ts";
import type { Snapshot } from "./types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const HASHLINE_READ_REQUIRED = "apply_patch requires the active hashline read tool.";

export function hasHashlineRead(
  tools: readonly { name: string; outputSchema?: unknown }[],
): boolean {
  const schema = tools.find((tool) => tool.name === "read")?.outputSchema;
  if (!isRecord(schema)) return false;
  const variants: unknown[] = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : [schema];
  return variants.some((variant) => {
    if (!isRecord(variant) || !isRecord(variant.properties)) return false;
    const { kind, lines } = variant.properties;
    return (
      isRecord(kind) &&
      kind.const === "read" &&
      isRecord(lines) &&
      lines.type === "array"
    );
  });
}

async function readAnchors(
  ctx: ExtensionToolContext,
  source: Snapshot,
  signal?: AbortSignal,
  offset = 1,
  limit = 1,
  expected?: string[],
): Promise<string> {
  const end = offset + limit;
  let first = "";
  while (offset < end) {
    signal?.throwIfAborted();
    const outcome = await ctx.executeTool(
      "read",
      { path: source.path, offset, limit: end - offset, anchors: true },
      { signal },
    );
    if (outcome.isError)
      throw new Error(
        outcome.result.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n"),
      );
    const read = outcome.result.structuredContent;
    if (
      !isRecord(read) ||
      read.kind !== "read" ||
      // Hashline flags even literal U+FFFD. snapshot() decodes strictly,
      // and assertUnchanged below rechecks the bytes after the nested read.
      (read.hadUtf8DecodeErrors && !source.raw?.includes("\uFFFD")) ||
      !Array.isArray(read.lines)
    )
      throw new Error(
        "apply_patch requires the active hashline read tool and valid UTF-8 text.",
      );
    await assertUnchanged(source);
    if (!read.lines.length || read.lines.length > end - offset)
      throw new Error(
        `Hashline read did not serve the requested rows: ${source.logicalPath}`,
      );
    for (const row of read.lines) {
      if (!isRecord(row) || row.line !== offset || typeof row.anchor !== "string" ||
          !/^[a-z]{5}$/.test(row.anchor) || (expected && row.anchor !== expected[offset - 1]))
        throw new Error(`Hashline anchor mismatch: ${source.logicalPath}:${offset}. Read the file again.`);
      first ||= row.anchor;
      offset++;
    }
  }
  return first;
}

function saveUndo(
  store: HashStore,
  original: Snapshot,
  hashes: string[],
  result: string | undefined,
): void {
  if (original.raw === undefined) return;
  const before = stripBOM(original.raw);
  const after = stripBOM(result ?? "");
  // The existing undo format has one BOM field for both sides.
  const bom =
    result === undefined || before.bom === after.bom ? before.bom : "";
  const content = original.raw.slice(bom.length);
  const resulting = (result ?? bom).slice(bom.length);
  const separators = splitSeparators(content);
  upsertUndo(store, original.path, {
    content: toLF(content),
    bom,
    ending: separators[0] ?? "\n",
    separators,
    hashes,
    resultContent: toLF(resulting),
    resultSeparators: splitSeparators(resulting),
    mode:
      original.info?.mode === undefined
        ? undefined
        : original.info.mode & 0o7777,
  });
}

async function withQueues<T>(
  paths: string[],
  run: () => Promise<T>,
  index = 0,
): Promise<T> {
  const path = paths[index];
  return path === undefined
    ? run()
    : withFileMutationQueue(path, () => withQueues(paths, run, index + 1));
}

export async function executePatch(
  input: string,
  ctx: ExtensionToolContext,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (!hasHashlineRead(ctx.tools)) throw new Error(HASHLINE_READ_REQUIRED);
  const changes = await planPatch(input, ctx.cwd, signal);
  const originals = new Map<string, Snapshot>();
  for (const change of changes)
    for (const source of [change.source, change.destination])
      if (source && !originals.has(source.path))
        originals.set(source.path, source);
  const completed: string[] = [];
  const uncertain: string[] = [];
  try {
    // Pi's Windows queue lowercases paths even for distinct NTFS files
    // (e.g. K and K). Lock each queue once, in queue-key order.
    const queues = new Map<string, string>();
    for (const path of originals.keys())
      queues.set(process.platform === "win32" ? path.toLowerCase() : path, path);
    const paths = [...queues.keys()].sort().map((key) => queues.get(key)!);
    return await withQueues(paths, async () => {
      signal?.throwIfAborted();
      if (!hasHashlineRead(ctx.tools)) throw new Error(HASHLINE_READ_REQUIRED);
      const store = await loadHashStore();
      const originalHashes = new Map<string, string[]>();
      for (const source of originals.values()) {
        await assertUnchanged(source);
        if (source.raw !== undefined) {
          const first = await readAnchors(ctx, source, signal);
          const hashes = getSnapshot(
            store,
            source.path,
            toLF(stripBOM(source.raw).text),
          );
          if (!hashes || hashes[0] !== first)
            throw new Error(
              `Hashline did not register the original snapshot: ${source.logicalPath}`,
            );
          originalHashes.set(source.path, hashes);
        }
      }
      // Check all deterministic access failures before a Move can publish its target.
      for (const change of changes) {
        signal?.throwIfAborted();
        if (change.kind === "delete" || change.destination) {
          await checkWritableParent(change.source.path);
          // Windows refuses to unlink a read-only file even in a writable directory.
          if (process.platform === "win32" && change.source.info)
            await access(change.source.path, constants.W_OK);
        }
        const target = change.destination ?? change.source;
        if (change.contents !== undefined && change.contents !== target.raw) {
          if (target.raw !== undefined && target.info !== undefined)
            await access(target.path, constants.W_OK);
          await checkWritableParent(target.path);
        }
      }
      for (const source of originals.values()) await assertUnchanged(source);
      const finals = new Map(originals);
      const initialUndo = new Map<string, ReturnType<typeof getUndoEntry>>();
      const mutate = async (
        expected: Snapshot,
        contents: string | undefined,
        status: string,
        mode?: number,
      ) => {
        signal?.throwIfAborted();
        const current = await assertUnchanged(expected);
        if (contents === current.raw) {
          completed.push(`${status} ${current.logicalPath}`);
          return;
        }
        if (contents === undefined) await assertRemovalSource(current);
        if (contents !== undefined && current.raw !== undefined)
          await access(current.path, constants.W_OK);
        const original = originals.get(current.path)!;
        const previousUndo = getUndoEntry(store, current.path);
        if (original.raw !== undefined && !initialUndo.has(current.path))
          initialUndo.set(current.path, previousUndo);
        saveUndo(
          store,
          original,
          originalHashes.get(current.path) ?? [],
          contents,
        );
        let attempted = false;
        try {
          await assertUnchanged(current);
          signal?.throwIfAborted();
          attempted = true;
          if (contents === undefined) await unlink(current.path);
          else if (current.raw === undefined) {
            // Undo preserves an existing target's mode, so a recreated private path must stay private.
            const creationMode = original.info
              ? original.info.mode & 0o7777
              : (mode ?? 0o666 & ~process.umask());
            await createFile(current, contents, creationMode, signal);
          } else await writeAtomic(current.path, contents, current.info);
        } catch (error) {
          let failed: Snapshot | undefined = current;
          if (attempted) {
            try {
              failed = await snapshot(current.path, current.logicalPath);
            } catch (inspectionError) {
              failed = undefined;
              uncertain.push(
                `${current.logicalPath}: ${errorMessage(inspectionError)}`,
              );
            }
          }
          if (failed) {
            const changed = failed.raw !== current.raw;
            if (changed)
              completed.push(
                `${status} ${current.logicalPath} (changed despite error)`,
              );
            try {
              if (changed && original.raw !== undefined) {
                saveUndo(
                  store,
                  original,
                  originalHashes.get(current.path) ?? [],
                  failed.raw,
                );
              } else if (!changed && previousUndo) {
                upsertUndo(store, current.path, previousUndo);
              } else {
                deleteUndo(store, current.path);
              }
            } catch (undoError) {
              throw new AggregateError(
                [error, undoError],
                `${errorMessage(error)}\nCould not reconcile undo for ${current.logicalPath}: ${errorMessage(undoError)}`,
              );
            }
          }
          throw error;
        }
        completed.push(`${status} ${current.logicalPath}`);
        if (original.raw === undefined) {
          try {
            deleteUndo(store, current.path);
          } catch (error) {
            throw new Error(
              `Could not clear stale undo for ${current.logicalPath}: ${errorMessage(error)}`,
              { cause: error },
            );
          }
        }
        const final = await snapshot(current.path, current.logicalPath);
        if (final.raw !== contents)
          throw new Error(
            `File changed after patch commit: ${current.logicalPath}`,
          );
        finals.set(current.path, final);
        // One path has one shared undo slot. A later hunk can cancel an
        // earlier write; only restore the prior slot after verifying the bytes.
        if (original.raw !== undefined && final.raw === original.raw) {
          const prior = initialUndo.get(current.path);
          if (prior) upsertUndo(store, current.path, prior);
          else deleteUndo(store, current.path);
        }
      };
      for (const change of changes) {
        const source = {
          ...finals.get(change.source.path)!,
          logicalPath: change.source.logicalPath,
        };
        if (change.destination) {
          const currentSource = await assertUnchanged(source);
          await assertRemovalSource(currentSource);
          const target = finals.get(change.destination.path)!;
          await mutate(
            { ...target, logicalPath: change.destination.logicalPath },
            change.contents,
            "A",
            currentSource.info === undefined
              ? undefined
              : currentSource.info.mode & 0o7777,
          );
          await mutate(
            currentSource,
            undefined,
            "D",
          );
        } else
          await mutate(
            source,
            change.contents,
            change.kind === "add" ? "A" : change.kind === "delete" ? "D" : "M",
          );
      }
      const output = [
        `Success. Updated the following files:\n${completed.join("\n")}`,
      ];
      for (const [path, final] of finals) {
        const original = originals.get(path)!;
        const before = toLF(stripBOM(original.raw ?? "").text);
        const after = toLF(stripBOM(final.raw ?? "").text);
        let hashes: string[] = [];
        if (final.raw !== undefined) {
          const first = await readAnchors(ctx, final, signal);
          hashes = getSnapshot(store, path, after) ?? [];
          if (hashes[0] !== first)
            throw new Error(
              `Hashline did not register the patched snapshot: ${final.logicalPath}`,
            );
        }
        const oldHashes = originalHashes.get(path);
        // On large rewrites, let hashline split a single span by retained
        // anchors instead of running an unbounded shortest-edit search.
        const useSpan = before && after && before !== after && oldHashes &&
          oldHashes.length + hashes.length >= 4096;
        const diff = genDiff(
          before,
          after,
          2,
          hashes,
          oldHashes,
          undefined,
          useSpan ? [{ start: 0, end: oldHashes.length - 1, replacementCount: hashes.length }] : undefined,
        );
        const rows = diff.diff.split("\n");
        // Only the active reader can serve anchors in Pi's independently loaded hashline instance.
        const live = rows.flatMap((row, index) =>
          /^[+ ][a-z]{5}│/.test(row) && (diff.lineNumbers[index] ?? 0) > 1
            ? [diff.lineNumbers[index]!]
            : [],
        );
        for (let index = 0; index < live.length; ) {
          const start = live[index]!;
          let end = start;
          while (live[index + 1] === end + 1) end = live[++index]!;
          await readAnchors(ctx, final, signal, start, end - start + 1, hashes);
          index++;
        }
        const note = original.raw !== undefined && final.raw !== undefined && original.raw !== final.raw
          ? "BOM or line endings changed." : "No text changes.";
        output.push(`${final.logicalPath}\n${diff.diff || note}`);
        if (final.raw !== undefined && after === "")
          output.push(` ${hashes[0]}│`);
        if (original.raw === undefined && final.raw !== undefined)
          output.push("New file creation has no undo_last_change record.");
      }
      const truncated = truncateHead(output.join("\n\n"));
      return {
        content: [
          {
            type: "text" as const,
            text:
              truncated.content +
              (truncated.truncated
                ? "\n[Output truncated; use read for fresh anchors on remaining files.]"
                : ""),
          },
        ],
        details: { completed, truncated: truncated.truncated },
      };
    });
  } catch (error) {
    const progress = completed.length
      ? `Completed operations (not rolled back):\n${completed.join("\n")}`
      : uncertain.length
        ? "No operations confirmed completed."
        : "No operations completed.";
    const unknown = uncertain.length
      ? `\nWrite outcome unknown; inspect these paths (the prepared undo was retained):\n${uncertain.join("\n")}`
      : "";
    throw new Error(
      `${errorMessage(error)}\n${progress}${unknown}\nInspect the affected paths before retrying. Existing files may have per-path undo_last_change; new files must be removed separately.`,
      { cause: error },
    );
  }
}
