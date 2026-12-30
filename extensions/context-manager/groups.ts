import type { SessionBoundaryDraft, SessionEntry, SessionProjection } from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";
import { activeBoundaryIndex } from "./fold.ts";
import { USAGE_REMINDER } from "./usage-reminder.ts";
import { classifyToolResult, isRecord, TASK_NOTIFICATION, type Payload } from "./shared.ts";

export interface ToolGroup {
  assistantId: string;
  items: { id: string; call: Payload; result: Payload; reason?: string }[];
}

const management = new Set(["context_status", "fold_context", "recall_context", "manage_context"]);
// Announcements are not a new human request. Keep them in place without
// making earlier, already paired results unreachable in long autonomous runs.
const notices = new Set([USAGE_REMINDER, "subagent-notification", "subagent-update", TASK_NOTIFICATION]);

function toolDeclaration(message: object): boolean {
  if (!isRecord(message) || message.role !== "system" || message.content !== "") return false;
  const { toolsAdded = [], toolsRemoved = [] } = message;
  return Array.isArray(toolsAdded) && Array.isArray(toolsRemoved) && toolsAdded.length + toolsRemoved.length > 0 &&
    Object.keys(message).every(key => ["role", "timestamp", "content", "toolsAdded", "toolsRemoved"].includes(key));
}

function requestBarrier(e: SessionEntry): boolean {
  return e.type === "branch_summary" || (e.type === "custom_message" && !notices.has(e.customType)) ||
    (e.type === "message" && !["assistant", "toolResult"].includes(e.message.role) && !toolDeclaration(e.message));
}

/** A message-editor revision need not append a new user message. */
export function requestVersion(branch: readonly SessionEntry[], drafts: readonly SessionBoundaryDraft[] = []) {
  const users = new Set(branch.flatMap(e => e.type === "message" && e.message.role === "user" ? [e.id] : []));
  if (drafts.some(d => d.type === "context_edit" && users.has(d.targetId))) return "pending revision";
  return JSON.stringify([
    branch.findLast(requestBarrier)?.id,
    branch.findLast(e => e.type === "context_edit" && users.has(e.targetId))?.id,
    branch.findLast(e => e.type === "compaction")?.id,
  ]);
}

function sameExceptShortenedFold(raw: readonly unknown[], projected: readonly unknown[]): boolean {
  if (raw.length !== projected.length) return false;
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i], b = projected[i];
    if (isDeepStrictEqual(a, b)) continue;
    if (
      isRecord(a) && isRecord(b) &&
      a.type === "toolCall" && b.type === "toolCall" &&
      a.name === "fold_context" && b.name === "fold_context" &&
      a.id === b.id
    ) continue;
    return false;
  }
  return true;
}

function protection(call: Payload, result: Payload, retiring: boolean): string | undefined {
  if (retiring && call.name==="recall_context" && result.isError===false) return;
  if (management.has(String(call.name))) return "management";
  if (result.isError) return "error";
  if (!Array.isArray(result.content) || !result.content.length) return "missing content";
  if (result.content.some(b => !isRecord(b) || b.type !== "text")) return "image or unsupported content";
  const args = isRecord(call.arguments) ? call.arguments : {};
  const outcome = classifyToolResult(result, args);
  if (outcome === "failed") return "error";
  if (outcome === "unresolved") {
    const d = isRecord(result.details) ? result.details : {};
    const structured = isRecord(result.structuredContent)
      ? result.structuredContent
      : {};
    if (
      args.async ||
      args.background ||
      d.async ||
      d.background ||
      d.mode === "background" ||
      structured.async ||
      structured.background ||
      structured.mode === "background"
    )
      return "background";
    return "unresolved";
  }
  const nested = result.nestedCalls;
  if (nested && (!isRecord(nested) || !nested.complete || !Array.isArray(nested.calls) ||
      nested.calls.some(c => !c || c.status !== "ok" || management.has(c.name) || c.arguments?.async || c.arguments?.background)))
    return "protected nested call";
}

/** A complete transcript pair need not be editable. Keep protected siblings in call order. */
export function toolGroups(
  branch: readonly SessionEntry[],
  projection: SessionProjection,
  owned: ReadonlySet<string>,
  blocked: ReadonlySet<string>,
  mode: "current" | "segments" | "retire" = "current",
): ToolGroup[] {
  const user = branch.findLastIndex(e => e.type === "message" && e.message.role === "user");
  if (user < 0) return [];
  let start = activeBoundaryIndex(branch);
  if (mode === "current") start = Math.max(start, user + 1);
  const edited = new Set<string>();
  for (let i = start; i < branch.length; i++) {
    const e = branch[i];
    if (e.type === "context_edit") edited.add(e.targetId);
    if (mode === "current" && requestBarrier(e)) start = i + 1;
  }
  const visible = new Map(projection.entries.map(e => [e.sourceEntry.id, e.messages]));
  // A notice between a call and its results still splits the pair.
  const messages = branch.slice(start).filter(e =>
    e.type === "message" || e.type === "compaction" || e.type === "custom_message" || e.type === "branch_summary");
  const groups: ToolGroup[] = [];
  const calls = new Set<string>(), results = new Set<string>(), ambiguous = new Set<string>();
  const track = (seen: Set<string>, id: string) => {
    if (!id || seen.has(id)) ambiguous.add(id);
    seen.add(id);
  };
  for (const e of messages) {
    if (e.type !== "message") continue;
    const m = e.message;
    if (m.role === "toolResult") track(results, m.toolCallId);
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const c of m.content) if (c.type === "toolCall") track(calls, c.id);
    }
  }
  for (let i = 0; i < messages.length; i++) {
    const e = messages[i];
    if (e.type !== "message" || e.message.role !== "assistant") continue;
    const m = e.message, projected = visible.get(e.id)?.[0];
    if (!Array.isArray(m.content) || !["toolUse", "stop"].includes(m.stopReason) || blocked.has(e.id) ||
        visible.get(e.id)?.length !== 1 ||
        projected?.role !== "assistant" || !Array.isArray(projected.content) ||
        (edited.has(e.id)
          ? !sameExceptShortenedFold(m.content, projected.content)
          : !isDeepStrictEqual(projected.content, m.content))) continue;
    const batch = m.content.filter(c => c.type === "toolCall");
    if (!batch.length || batch.some(c => !c.name || ambiguous.has(c.id))) continue;
    const byId = new Map(batch.map(c => [c.id, c]));
    const items = new Map<string, ToolGroup["items"][number]>();
    let valid = true;
    while (i + 1 < messages.length) {
      const next = messages[i + 1];
      if (next.type !== "message" || next.message.role !== "toolResult") break;
      i++;
      const { id, message: result } = next;
      const call = byId.get(result.toolCallId);
      const views = visible.get(id);
      const view = views?.length === 1 ? views[0] : undefined;
      if (!call || call.name !== result.toolName || view?.role !== "toolResult" ||
          view.toolCallId !== call.id || view.toolName !== call.name ||
          (result as Record<string, unknown>).excludeFromContext === true) {
        valid = false;
        break;
      }
      const external = !owned.has(id) && (edited.has(id) || !isDeepStrictEqual(view.content, result.content));
      if (!isRecord(call) || !isRecord(result)) break;
      const reason = blocked.has(id) ? "blocked" : external ? "external edit" : protection(call, result, mode === "retire");
      items.set(call.id, { id, call, result, reason });
    }
    if (valid && items.size === batch.length)
      groups.push({ assistantId: e.id, items: batch.map(c => items.get(c.id)!) });
  }
  return groups;
}
