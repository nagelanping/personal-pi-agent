import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import type { ContextEditEntry, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

type Message = UserMessage | AssistantMessage;
export type Context = Pick<ExtensionCommandContext, "sessionManager" | "isIdle" | "hasPendingMessages">;
export type SessionReader = Pick<
  Context["sessionManager"],
  "getSessionId" | "getSessionFile" | "getLeafId" | "getBranch" | "buildSessionProjection"
>;
export const source = "message-editor/v1";

export interface Target {
  sessionId: string;
  sessionFile: string | undefined;
  leafId: string | null;
  targetId: string;
  revisionId: string | null;
  role: Message["role"];
  original: string;
  text: string;
  content: Message["content"];
  readonlyReason?: string;
}

export function idle(ctx: Context) {
  return ctx.isIdle() && !ctx.hasPendingMessages();
}

// Editor.setText normalizes CR and tabs. Never silently alter existing Markdown.
export const unsupported = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/;

function body(message: Message) {
  const { role, content } = message;
  if (
    role === "assistant" &&
    (message.stopReason !== "stop" || message.endTurn === false || message.errorMessage || message.deferred)
  )
    return;
  if (typeof content === "string") return role === "user" ? { text: content } : undefined;
  if (!Array.isArray(content)) return;
  let text: string | undefined;
  let reason: string | undefined;
  for (const block of content) {
    if (block?.type === "text") {
      if (text !== undefined || typeof block.text !== "string") return;
      text = block.text;
      if (
        Object.keys(block).some(
          (k) => k !== "type" && k !== "text" && (block as unknown as Record<string, unknown>)[k] !== undefined,
        )
      )
        reason = "正文含签名或额外元数据";
    } else if (role === "assistant" && block?.type === "thinking") {
      if (block.thinkingSignature !== undefined || block.redacted) reason = "思考内容带签名或已隐藏";
    } else if (role !== "user" || block?.type !== "image") return;
  }
  if (text !== undefined) return { text, reason };
}

export function replace(content: Message["content"], text: string): Message["content"] {
  if (typeof content === "string") return text;
  const copy = structuredClone(content);
  for (const block of copy) if (block.type === "text") block.text = text;
  return copy;
}

export function targets(ctx: { sessionManager: SessionReader }, purpose: "edit" | "display" = "edit"): Target[] {
  const sm = ctx.sessionManager;
  const scope = { sessionId: sm.getSessionId(), sessionFile: sm.getSessionFile(), leafId: sm.getLeafId() };
  const { entries } = sm.buildSessionProjection();
  // Pi puts the latest checkpoint first. Codex replays its frozen window instead
  // of the retained prefix; existing revisions still belong in the chat view.
  const head = entries[0]?.sourceEntry;
  const details = head?.type === "compaction" ? head.details : undefined;
  const frozen = purpose === "edit" && head && details && typeof details === "object" &&
    "strategy" in details && details.strategy === "openai-responses-compaction-v2" &&
    "compactedWindow" in details && Array.isArray(details.compactedWindow) && details.compactedWindow.length
    ? new Set(sm.getBranch(head.id).map(e => e.id))
    : undefined;
  const edits = new Map<string, ContextEditEntry>();
  const ids = new Set<string>();
  for (const { sourceEntry: entry } of entries) {
    if (!entry.id || ids.has(entry.id)) throw Error("Ambiguous projection");
    ids.add(entry.id);
    if (entry.type === "context_edit") edits.set(entry.targetId, entry);
  }
  const rows: Target[] = [];
  for (const { sourceEntry: entry, messages } of entries) {
    if (entry.type !== "message" || messages.length !== 1) continue;
    const raw = entry.message,
      current = messages[0];
    if ((raw.role !== "user" && raw.role !== "assistant") || current.role !== raw.role) continue;
    const original = body(raw),
      effective = body(current);
    if (!original?.text.trim() || !effective?.text.trim()) continue;
    const edit = edits.get(entry.id);
    let readonlyReason = original.reason || effective.reason;
    if (unsupported.test(original.text) || unsupported.test(effective.text))
      readonlyReason = "含制表符或控制字符";
    if (edit && (!("source" in edit) || edit.source !== source)) readonlyReason = "其他或未知来源修订";
    else if (
      edit
        ? !isDeepStrictEqual(edit.replacement?.content, current.content) ||
          !isDeepStrictEqual(replace(raw.content, effective.text), current.content)
        : !isDeepStrictEqual(raw.content, current.content)
    )
      readonlyReason = "修订结构不一致";
    if (frozen?.has(entry.id)) readonlyReason = "已纳入 Codex 检查点，请另发更正";
    rows.push({
      ...scope,
      targetId: entry.id,
      revisionId: edit?.id ?? null,
      role: current.role,
      original: original.text,
      text: effective.text,
      content: structuredClone(current.content),
      readonlyReason,
    });
  }
  return rows;
}

export function unchanged(ctx: Context, expected: Target) {
  if (!idle(ctx) || expected.readonlyReason) return false;
  const live = targets(ctx).find((t) => t.targetId === expected.targetId);
  return isDeepStrictEqual(expected, live);
}
