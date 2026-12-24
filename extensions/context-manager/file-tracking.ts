import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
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

// Only the leading ledger is authoritative. The following diff can itself contain status lines.
function patchFiles(
  input: unknown,
  failed: boolean,
  details: Payload,
  text: string,
  modified: Set<string>,
  pending: Set<string>,
) {
  const requested = Array.from(
    (pathOf(input) ?? "").matchAll(
      /^\*\*\* (?:(?:Update|Add|Delete) File|Move to): (.+)$/gm,
    ),
    (m) => m[1]!,
  );
  const ledger = Array.isArray(details.completed)
    ? details.completed
    : /(?:^|\n)(?:Completed operations \(not rolled back\):|Success\. Updated the following files:)\n((?:[AMD] .+(?:\n|$))+)/
        .exec(text)?.[1]
        ?.split("\n");
  const confirmed = new Set<string>();
  for (const line of ledger ?? []) {
    if (typeof line !== "string" || !/^[AMD] .+$/.test(line)) continue;
    const raw = line.slice(2);
    const path = requested.includes(raw)
      ? raw
      : raw.replace(/ \(changed despite error\)$/, "");
    confirmed.add(path);
    modified.add(path);
  }
  const unknown = text.split(
    "\nWrite outcome unknown; inspect these paths (the prepared undo was retained):\n",
  )[1];
  if (unknown) {
    for (const row of unknown.split("\n")) {
      if (row.startsWith("Inspect the affected paths")) break;
      const path =
        requested.find((p) => row.startsWith(p + ": ")) ?? row.split(": ")[0];
      if (path && row.includes(": ")) pending.add(path);
    }
  } else if (
    !text.includes("No operations completed.") &&
    (failed ||
      !ledger ||
      text.includes("Completed operations (not rolled back):"))
  ) {
    for (const path of requested) if (!confirmed.has(path)) pending.add(path);
  }
}

function anchorPaths(details: Payload, text: string) {
  const paths = new Set<string>();
  // A hunk can contain literal ---/+++ lines. Only accept file headers followed by a hunk header.
  for (const match of (pathOf(details.patch) ?? "").matchAll(
    /^--- (.+)\n\+\+\+ \1\n@@ /gm,
  ))
    paths.add(match[1]!);
  const move =
    /^Successfully moved \d+ line\(s\) from (.+?) to (.+)\.(?:\n|$)/.exec(text);
  if (move && paths.size < 2) {
    paths.add(move[1]!);
    paths.add(move[2]!);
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
    const unresolved = [details, structured].some(d =>
      d.pending || d.running || d.partial || d.complete === false || d.success === false ||
      d.error || d.isError || d.ok === false ||
      ["pending", "queued", "running", "unfinished", "partial", "failed", "error", "aborted", "cancelled"].includes(String(d.status)),
    );
    const ok = !unresolved && (status === "ok" || result?.isError === false);
    const failed =
      status === "error" || result?.isError === true || structured.ok === false;
    if (name === "apply_patch") {
      patchFiles(
        args.input,
        failed || unresolved,
        details,
        result ? messageText(result) : (pathOf(call.error) ?? ""),
        modified,
        pending,
      );
      return;
    }
    if (
      failed ||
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
      ? anchorPaths(details, messageText(result))
      : new Set<string>();
    if (!paths.size && path) paths.add(path);
    const target = !ok ? pending : name === "read" ? read : modified;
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
