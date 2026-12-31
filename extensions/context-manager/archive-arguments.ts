import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { posix, win32 } from "node:path";
import { classifyToolResult, isRecord, messageText, type Payload } from "./shared.ts";

const long = (v: unknown): v is string => typeof v === "string" && v.length >= 1024;
const present = (v: unknown): v is string => typeof v === "string" && v.length > 0;

// Replay may run on a different OS. Only a drive or UNC receipt makes
// backslashes separators; on POSIX they and colons are filename characters.
export function matchesPatchPath(requested: string, receipt: string): boolean {
  const paths = /^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(receipt) ? win32 : posix;
  if (!paths.isAbsolute(receipt)) return false;
  const expected = paths.normalize(requested);
  // The tool reports resolve(cwd, path), never a path with unresolved parents.
  const actual = paths === win32 ? receipt.replaceAll("/", "\\") : receipt;
  if (actual.split(paths.sep).includes("..")) return false;
  if (paths.isAbsolute(requested)) return expected === actual;
  // No historical cwd: compare complete components below the volume root
  // only for relative paths whose parent references were fully resolved.
  if (paths.parse(requested).root || expected === "." || expected === ".." ||
    expected.startsWith(".." + paths.sep)) return false;
  const relative = actual.slice(paths.parse(actual).root.length);
  return relative === expected || relative.endsWith(paths.sep + expected);
}

// Only single-file Add/Update. The local patch tool reports absolute paths and
// may perform nested hashline reads. Never infer completion from the diff.
function patchHeader(input: string, result: Payload, completed: unknown): string | undefined {
  const nested = result.nestedCalls;
  if (nested !== undefined && (!isRecord(nested) || nested.complete !== true ||
    !Array.isArray(nested.calls) || nested.calls.some(c => !isRecord(c) || c.name !== "read" || c.status !== "ok"))) return;
  const header = /^\*\*\* Begin Patch\r?\n(\*\*\* (Add|Update) File: (.+))\r?\n/.exec(input);
  if (!header || !/\n\*\*\* End Patch(?:\r?\n)?$/.test(input) ||
    /\n[^\S\r\n]*\*\*\* (?:Move to|(?:Add|Update|Delete) File): /.test(input.slice(header[0].length - 1))) return;
  if (!Array.isArray(completed) || completed.length !== 1 || !present(completed[0])) return;
  const row = completed[0], path = header[3]!;
  const [receipt, operation, separator] = messageText(result).split(/\r?\n/, 3);
  if (receipt !== "Success. Updated the following files:" || operation !== row || separator ||
    !row.startsWith(header[2] === "Add" ? "A " : "M ")) return;
  if (matchesPatchPath(path, row.slice(2))) return header[1];
}

export function hasOpaqueArguments(call: Payload): boolean {
  return Object.keys(call).some(k => call[k] !== undefined && /signature|opaque|encrypted|argumentsError|rawArguments|encoding/i.test(k));
}

/** Project a paired historical call, never an executable replacement or a mutation of its source. */
export function archiveArguments(call: Payload, result: Payload, entryId: string, block: number): Payload | undefined {
  const { name, id, arguments: args } = call;
  if (call.type !== "toolCall" || !present(id) || !isRecord(args) || !entryId || !Number.isSafeInteger(block) || block < 0 ||
    result.role !== "toolResult" || result.toolCallId !== id || result.toolName !== name || result.parentToolCallId ||
    hasOpaqueArguments(call) ||
    args.encoding !== undefined || call.parentToolCallId || call.nestedCalls ||
    (name !== "apply_patch" && (id.includes("|ctc_") || result.nestedCalls !== undefined)) ||
    classifyToolResult(result, args) !== "confirmed") return;

  const details = isRecord(result.details) ? result.details : {};
  const structured = isRecord(result.structuredContent) ? result.structuredContent : {};
  for (const meta of [result, details, structured]) {
    if (meta.batch || meta.partial || meta.pending || meta.running || meta.complete === false ||
      (meta.status !== undefined && (!present(meta.status) || !/^(completed|succeeded|done|ok)$/i.test(meta.status))) ||
      (meta.classification !== undefined && meta.classification !== "applied")) return;
  }
  const recall = JSON.stringify({ sources: [{ entryId, block }], view: "original" });
  const marker = `[Body archived; original: recall_context(${recall})]`;
  const shorten = (v: unknown) => long(v) ? marker : v;
  const next = { ...args };
  switch (name) {
    case "write": {
      if (!present(args.path) || !long(args.content)) return;
      // Hashline may append an auto-read containing arbitrary file contents.
      const receipt = messageText(result).split(/\r?\n\r?\n--- Auto-read \(hashline anchors\) ---\r?\n/, 1)[0]!;
      if (receipt !== `Successfully wrote to ${args.path}` && !/^(ok|done|written)$/i.test(receipt) &&
        receipt !== `Successfully wrote ${Buffer.byteLength(args.content, "utf8")} bytes to ${args.path}`) return;
      next.content = marker;
      break;
    }
    case "edit": {
      if (!present(args.path) || !present(details.diff) || !Array.isArray(args.edits) ||
        args.edits.some(e => !isRecord(e) || !present(e.oldText) || typeof e.newText !== "string")) return;
      next.edits = args.edits.map(e => ({ ...e, oldText: shorten(e.oldText), newText: shorten(e.newText) }));
      break;
    }
    case "replace":
    case "replace_match":
    case "insert": {
      const metrics = isRecord(details.metrics) ? details.metrics : {};
      if (![structured.classification, details.classification, metrics.classification].includes("applied") ||
        metrics.classification === "noop" || metrics.edits_noop) return;
      const key = name === "replace_match" ? "replacement" : "text";
      if (!long(args[key])) return;
      next[key] = marker;
      break;
    }
    case "apply_patch": {
      // Codex recovers the custom input property from the one string argument.
      if (Object.keys(args).length !== 1 || !long(args.input)) return;
      const header = patchHeader(args.input, result, details.completed);
      if (!header) return;
      next.input = `${marker}\n${header}`;
      break;
    }
    default: return;
  }
  if (JSON.stringify(next).length < JSON.stringify(args).length) return { ...call, arguments: next };
}

/** Never rewrite an assistant partially selected across two different folds. */
export function archivedContent(
  entry: Extract<SessionEntry, { type: "message" }>,
  results: ReadonlyMap<string, Payload>,
) {
  const m = entry.message;
  if (m.role !== "assistant" || !Array.isArray(m.content)) return;
  let changed = false;
  const content: AssistantMessage["content"] = [];
  for (const [block, c] of m.content.entries()) {
    if (c.type !== "toolCall") {
      content.push(c);
      continue;
    }
    const result = results.get(c.id);
    if (!result || result.toolName !== c.name || !isRecord(c)) return;
    const shorter = archiveArguments(c, result, entry.id, block);
    changed ||= !!shorter;
    content.push(shorter ? { ...c, arguments: shorter.arguments as typeof c.arguments } : c);
  }
  if (changed) return content;
}
