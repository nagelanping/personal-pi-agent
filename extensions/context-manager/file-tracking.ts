import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { matchesPatchPath } from "./archive-arguments.ts";
import {
  classifyNestedCallStatus,
  classifyToolResult,
  isRecord,
  mergeFiles,
  messageText,
  type Files,
  type Payload,
} from "./shared.ts";

const anchors = new Set([
  "replace",
  "replace_match",
  "insert",
  "copy",
  "move",
  "undo_last_change",
]);
const pathOf = (value: unknown) =>
  typeof value === "string" && value ? value : undefined;

// Preflight errors quote arbitrary input. Only trust the success header or
// the execution failure trailer, never ledger-like lines inside a diff or quote.
function patchFiles(
  input: unknown,
  failed: boolean,
  details: Payload,
  text: string,
  modified: Set<string>,
  pending: Set<string>,
) {
  text = text.replaceAll("\r\n", "\n");
  const requested = Array.from(
    (pathOf(input) ?? "").replaceAll("\r\n", "\n").matchAll(
      /^\*\*\* (?:(?:Update|Add|Delete) File|Move to): (.+)$/gm,
    ),
    (m) => m[1]!,
  );
  const footer = failed ? /\nInspect the affected paths before retrying\.[^\n]*\n?$/.exec(text) : null;
  const [progress = "", unknown] = (footer ? text.slice(0, footer.index) : "").split(
    "\nWrite outcome unknown; inspect these paths (the prepared undo was retained):\n",
  );
  const rows = failed
    ? /(?:^|\n)Completed operations \(not rolled back\):\n([AMD] .+(?:\n[AMD] .+)*)$/.exec(progress)?.[1]
    : /^Success\. Updated the following files:\n([AMD] .+(?:\n[AMD] .+)*)/.exec(text)?.[1];
  const ledger = Array.isArray(details.completed) ? details.completed : rows?.split("\n");
  const matches = (path: string, receipt: string) => path === receipt || matchesPatchPath(path, receipt);
  const confirmed = new Set<string>();
  for (const line of ledger ?? []) {
    if (typeof line !== "string" || !/^[AMD] .+$/.test(line)) continue;
    const raw = line.slice(2);
    const suffix = " (changed despite error)";
    const path = failed && raw.endsWith(suffix) && !requested.some(p => matches(p, raw))
      ? raw.slice(0, -suffix.length) : raw;
    confirmed.add(path);
    modified.add(path);
    if (failed) {
      // Without the historical cwd, a suffix shared by two requests is ambiguous.
      const candidates = requested.filter(p => matches(p, path));
      if (candidates.length === 1) confirmed.add(candidates[0]!);
    }
  }
  if (unknown) {
    // A filename may itself contain the ledger separator ": ".
    for (const row of unknown.split("\n")) {
      let end = row.lastIndexOf(": ");
      while (end > 0) {
        const path = row.slice(0, end);
        const prev = row.lastIndexOf(": ", end - 1);
        if (prev < 0 || requested.some(p => matches(p, path))) {
          pending.add(path);
          break;
        }
        end = prev;
      }
    }
  } else if ((failed || !ledger) && !/(?:^|\n)No operations completed\.$/.test(progress)) {
    for (const path of requested) if (!confirmed.has(path)) pending.add(path);
  }
}

function anchorPaths(details: Payload, text: string, destination?: string) {
  text = text.replaceAll("\r\n", "\n");
  const paths = new Set<string>();
  // A hunk can contain literal ---/+++ lines. Only accept file headers followed by a hunk header.
  for (const match of (pathOf(details.patch) ?? "").replaceAll("\r\n", "\n").matchAll(
    /^--- (.+)\n\+\+\+ \1\n@@ /gm,
  ))
    paths.add(match[1]!);
  const move = /^Successfully moved \d+ line\(s\) from (.+)\.(?:\n|$)/.exec(text)?.[1];
  if (move && paths.size < 2) {
    // The patch lists the source first; truncation may drop the destination.
    const [source] = paths;
    if (destination && move.endsWith(` to ${destination}`)) {
      paths.add(move.slice(0, -` to ${destination}`.length));
      paths.add(destination);
    } else if (source && move.startsWith(`${source} to `)) {
      paths.add(move.slice(`${source} to `.length));
    } else {
      const pair = move.split(" to ");
      if (pair.length === 2) pair.forEach(path => paths.add(path));
    }
  }
  if (!paths.size) {
    const path =
      /^Successfully (?:replaced|inserted|copied|moved) in (.+?)\.(?: Added \d+ line|\n|$)/.exec(
        text,
      )?.[1];
    if (path) paths.add(path);
  }
  return paths;
}

export function collectFoldFiles(
  branch: readonly SessionEntry[],
  targetIds: readonly string[],
): Files {
  const selected = new Set(targetIds),
    read = new Set<string>(),
    modified = new Set<string>(),
    pending = new Set<string>();
  function record(
    call: Payload,
    result?: Payload,
    status: unknown = undefined,
  ) {
    const name = call.name;
    if (typeof name !== "string") return;
    const args = isRecord(call.arguments) ? call.arguments : {};
    const details = isRecord(result?.details) ? result.details : {};
    const structured = isRecord(result?.structuredContent)
      ? result.structuredContent
      : {};
    const outcome = result
      ? classifyToolResult(result, args)
      : classifyNestedCallStatus(status);
    if (name === "apply_patch") {
      patchFiles(
        args.input,
        outcome !== "confirmed",
        details,
        result ? messageText(result) : (pathOf(call.error) ?? ""),
        modified,
        pending,
      );
      return;
    }
    if (
      outcome === "failed" ||
      (!anchors.has(name) &&
        name !== "write" &&
        name !== "edit" &&
        name !== "read")
    )
      return;
    if (
      details.classification === "noop" ||
      structured.classification === "noop" ||
      (isRecord(details.batch) && details.batch.last === false)
    )
      return;
    const path =
      pathOf(structured.path) ?? pathOf(details.path) ??
      (!anchors.has(name) || name === "undo_last_change" ? pathOf(args.path) : undefined);
    const paths = anchors.has(name)
      ? anchorPaths(details, messageText(result), pathOf(structured.path))
      : new Set<string>();
    if (!paths.size && path) paths.add(path);
    const target = outcome !== "confirmed" ? pending : name === "read" ? read : modified;
    for (const file of paths) target.add(file);
  }
  // Parallel calls are separate toolCall blocks. Nested calls instead carry their own status, never a result body.
  const calls = new Map<string, Payload>();
  // Result-only folds leave the assistant in place. Pair just their calls,
  // without attributing any unselected siblings to this synopsis.
  const resultCalls = new Set(branch.flatMap(e =>
    selected.has(e.id) && e.type === "message" && e.message.role === "toolResult"
      ? [e.message.toolCallId] : []));
  for (const entry of branch) {
    if (entry.type !== "message") continue;
    const m: unknown = entry.message;
    if (!isRecord(m)) continue;
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const block of m.content)
        if (isRecord(block) && block.type === "toolCall") {
          if (!selected.has(entry.id) && !resultCalls.has(String(block.id))) continue;
          if (typeof block.id === "string") calls.set(block.id, block);
          else record(block);
        }
    } else if (m.role === "toolResult" && selected.has(entry.id)) {
      if (typeof m.toolCallId === "string") {
        const call = calls.get(m.toolCallId);
        if (call && call.name === m.toolName) {
          record(call, m);
          calls.delete(m.toolCallId);
          resultCalls.delete(m.toolCallId);
        }
      }
      if (isRecord(m.nestedCalls) && Array.isArray(m.nestedCalls.calls))
        for (const nested of m.nestedCalls.calls)
          if (isRecord(nested)) record(nested, undefined, nested.status);
    }
  }
  for (const call of calls.values()) record(call);
  const files = mergeFiles(undefined, read, modified);
  if (pending.size) files.unverifiedFiles = [...pending].sort();
  return files;
}
