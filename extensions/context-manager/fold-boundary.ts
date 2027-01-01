import { isDeepStrictEqual } from "node:util";
import type { Tool, ToolCall, validateToolArguments } from "@earendil-works/pi-ai";
import type { SessionEntry, SessionProjection, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { isRecord, toolText, type Payload } from "./shared.ts";
import { fingerprint } from "./operations.ts";

type Queued = {
  toolCallId: string;
  opId: string;
  args: string;
  receipt: string;
};
type Receipt = { id?: string; result: TurnEndEvent["toolResults"][number] };

function directCall(content: unknown, id: string): ToolCall | undefined {
  if (!Array.isArray(content)) return;
  const calls = content.filter(c => isRecord(c) && c.type === "toolCall" && c.id === id);
  const call = calls[0];
  if (calls.length === 1 && call.name === "fold_context" && !call.parentToolCallId && !call.nestedCalls)
    return call;
}

// Pi validates a copy before tool_call hooks run. Revalidate the transcript,
// so legitimate coercions pass but a hook cannot redirect s1 to s2.
export function callVersion(
  branch: readonly SessionEntry[], id: string, executed: Payload, tool: Tool,
  validate?: typeof validateToolArguments,
) {
  const last = branch.findLast(e => e.type === "message" && e.message.role !== "toolResult");
  const raw = last?.type === "message" && last.message.role === "assistant"
    ? directCall(last.message.content, id) : undefined;
  // Hosts that persist only after execution must match the executed arguments
  // exactly at turn_end. There is no trusted pre-execution snapshot to coerce.
  if (!raw) return fingerprint(executed);
  const expected = validate ? validate(tool, raw) : raw.arguments;
  if (!isDeepStrictEqual(expected, executed)) throw Error("fold arguments differ from the recorded call");
  return fingerprint(raw.arguments);
}

export function turnVersion(projection: SessionProjection, targets: readonly string[]) {
  const ids = new Set(targets);
  return fingerprint(projection.entries.flatMap(({sourceEntry, messages}) =>
    ids.has(sourceEntry.id) ? [[sourceEntry.id, messages]] : []));
}

function nested(result: unknown) {
  return isRecord(result) && (result.parentToolCallId !== undefined || result.nestedCalls !== undefined);
}

/** Join by call ID, never by result order. A receipt can be missing from
 * toolResultEntryIds, and another extension can edit the boundary preview. */
export function foldBoundary(
  event: TurnEndEvent,
  branch: readonly SessionEntry[],
  visible: ReadonlyMap<string, SessionProjection["entries"][number]["messages"]>,
  edited: ReadonlySet<string>,
  baseContent: unknown[] | undefined,
) {
  const index = branch.findIndex(e => e.id === event.messageEntryId);
  const assistant = branch[index];
  const projected = visible.get(event.messageEntryId);
  const stored = index < 0 ? [] : branch.slice(index + 1).flatMap(e =>
    e.type === "message" && e.message.role === "toolResult" ? [{ id: e.id, result: e.message }] : []);
  const foldIds = new Set(event.message.role === "assistant"
    ? event.message.content.flatMap(c => c.type === "toolCall" && c.name === "fold_context" ? [c.id] : [])
    : []);
  const receipts = stored.flatMap(({id, result}) =>
    foldIds.has(result.toolCallId) || result.toolName === "fold_context" ? visible.get(id) ?? [] : []);

  function verify(plan: Queued, legacy: boolean): Receipt | undefined {
    // Old hosts may supply only the event, without a preview or receipt IDs.
    // Allow one plain whole-turn fold, but never ignore conflicting history.
    const preview = !!event.context?.contextEntries;
    if (!preview && (!legacy || event.toolResultEntryIds?.length || event.toolResults.length !== 1)) return;
    const id = plan.toolCallId;
    const expected = toolText(plan.receipt);
    function validReceipt(r: Receipt["result"]) {
      const opId = isRecord(r.details) ? r.details.opId : undefined;
      return r.role === "toolResult" && r.toolName === "fold_context" && r.toolCallId === id && !nested(r) &&
        (r.isError === false || (!preview && r.isError === undefined)) &&
        (opId === plan.opId || (!preview && opId === undefined)) && isDeepStrictEqual(r.content, expected);
    }
    const results = event.toolResults.filter(r => r.toolCallId === id);
    const result = results[0];
    if (results.length !== 1 || !validReceipt(result) || event.message.role !== "assistant") return;
    const call = directCall(event.message.content, id);
    if (!call || !isRecord(call.arguments) || fingerprint(call.arguments) !== plan.args ||
        !isDeepStrictEqual(call, directCall(baseContent, id))) return;
    if (preview || assistant) {
      // Without a boundary preview, the projection doesn't include pending drafts.
      if (assistant?.type !== "message" || assistant.message.role !== "assistant" ||
          !isDeepStrictEqual(call, directCall(assistant.message.content, id)) ||
          projected?.length !== 1 || projected[0].role !== "assistant" ||
          !isDeepStrictEqual(projected[0].content, preview ? baseContent : assistant.message.content)) return;
    }

    const matches = stored.filter(row => row.result.toolCallId === id);
    if (!preview && !matches.length) return { result };
    const row = matches[0];
    if (matches.length !== 1 || edited.has(row.id) || !validReceipt(row.result)) return;
    if (preview && event.toolResultEntryIds?.filter(entryId => entryId === row.id).length !== 1) return;
    const view = visible.get(row.id);
    if (view?.length !== 1 || view[0].role !== "toolResult" || !validReceipt(view[0])) return;
    return row;
  }
  return { verify, receipts };
}
