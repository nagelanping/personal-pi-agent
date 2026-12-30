import { preflightCapacity } from "./recovery.ts";
import type {
  ExtensionAPI,
  ExtensionContext,
  TurnEndEvent,
  SessionBoundaryDraft,
  SessionEntry,
  SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { inspectGroups, planSpent, selectResults, validatePlan, inbound, resultEdits, editDrafts, type GroupPlan } from "./workset.ts";
import { fingerprint, makeOperation, operationState } from "./operations.ts";
import { claims, registerRetention } from "./retention.ts";
import { retireResults, retireStatus } from "./retire.ts";
import { lessonFor } from "./lessons.ts";
import { selectFocus } from "./focus.ts";
import { USAGE_REMINDER, workingSetTarget } from "./usage-reminder.ts";
import {
  AUTO_PREVIEW,
  FOLD_ENTRY,
  LEGACY_FOLD_ENTRY,
  MAX_FOLD_BODY,
  MAX_FOLD_CORE,
  MAX_FOLD_NAME,
  PROTECTED_TURNS,
} from "./config.ts";
import {
  type Files,
  type FoldRecord,
  type FoldSpan,
  type FoldTurn,
  type M,
  type PendingFold,
  activeTools,
  isNativeCodexCompaction,
  isRecord,
  mergeFiles,
  messageText,
  toolErr,
  toolText,
} from "./shared.ts";

// ───────────────────────── Context Folding Core ─────────────────────────

const isContextEntry = (e: SessionEntry): boolean =>
  e.type === "message" ||
  (e.type === "custom_message" && e.customType !== USAGE_REMINDER) ||
  e.type === "branch_summary" ||
  e.type === "compaction";

export function normalizeFoldName(raw: string): string | undefined {
  const cleaned = raw
    .trim()
    .replace(/(?:\.md)+$/i, "")
    .replace(/[\r\n\t]+/g, " ")
    .trim();
  if (
    !cleaned ||
    cleaned.length > MAX_FOLD_NAME ||
    /[\x00-\x1f\x7f]/.test(cleaned)
  )
    return undefined;
  return cleaned;
}

function boundedList(values: readonly string[]) {
  const shown = values.slice(0, 6);
  const rest = values.length - shown.length;
  return shown.join(", ") + (rest ? ` (+${rest} more)` : "");
}

export function foldDisclosure(
  name: string,
  core: string,
  entryCount: number,
  tokens: number,
  hasBody = true,
  modifiedFiles?: readonly string[],
  unverifiedFiles?: readonly string[],
  firstId?: string,
  focused = false,
): string {
  const lines = [
    `[Folded context: synopsis/${name} (${entryCount} entries, ~${tokens} tokens)]`,
    `Agent synopsis (not original output): ${core.trim()}`,
  ];
  if (modifiedFiles?.length) lines.push(`Modified: ${boundedList(modifiedFiles)}`);
  if (unverifiedFiles?.length)
    lines.push(`Unverified (check before retrying): ${boundedList(unverifiedFiles)}`);
  const notes = hasBody ? ` Notes: recall_context(${JSON.stringify({ name })}).` : "";
  const small = entryCount <= 3 && tokens < 1000;
  const lookup = focused ? { name, view: "focus" } : small ? { name, query: "" } : { name, view: "index" };
  const label = focused ? "Selected lines" : small ? "Text" : "Source IDs & ranges";
  lines.push(`${firstId ? `First source: ${firstId}. ` : ""}${label}: recall_context(${JSON.stringify(lookup)}).${notes} Verify via sources; check later user changes.`);
  return lines.join("\n");
}

/** Legacy JSON character count. Never use this for token budgets. */
export const projectedChars = (
  messages: readonly unknown[] | undefined,
): number => (messages?.length ? JSON.stringify(messages).length : 0);

/** Pi's chars/4 and 1200 tokens/image heuristic, plus visible message envelopes.
 * Count only the foldable roles. This is not provider usage. */
export function projectedTokens(messages: readonly unknown[] | undefined): number {
  let tokens = 0;
  for (const m of messages ?? []) {
    if (!isRecord(m)) continue;
    const { role, content, toolName, toolCallId, isError } = m;
    let chars = JSON.stringify({ role, toolName, toolCallId, isError, content: [] }).length;
    if (typeof content === "string") chars += content.length;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!isRecord(block)) continue;
        if (block.type === "text" && typeof block.text === "string")
          chars += block.text.length;
        else if (block.type === "image") tokens += 1200;
        else if (block.type === "toolCall") {
          const { type, id, name, arguments: args } = block;
          chars += JSON.stringify({ type, id, name, arguments: args }).length;
        }
      }
    }
    tokens += Math.ceil(chars / 4);
  }
  return tokens;
}

function isFoldRecord(data: unknown): data is FoldRecord {
  if (!isRecord(data)) return false;
  return (
    data.version === 1 &&
    typeof data.opId === "string" &&
    typeof data.name === "string" &&
    typeof data.core === "string" &&
    typeof data.body === "string" &&
    Array.isArray(data.targetIds) &&
    data.targetIds.every((id) => typeof id === "string")
  );
}

export function activeBoundaryIndex(branch: readonly SessionEntry[]): number {
  let latestCompaction:
    | Extract<SessionEntry, { type: "compaction" }>
    | undefined;
  let latestCompIdx = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i];
    if (e.type === "compaction") {
      latestCompaction = e;
      latestCompIdx = i;
      break;
    }
  }
  if (!latestCompaction) return 0;
  // Native Codex server compaction replaces pre-compaction kept turns with an opaque
  // `compactedWindow`; only turns after the compaction entry remain live and foldable.
  if (isNativeCodexCompaction(latestCompaction)) {
    return latestCompIdx + 1;
  }
  if (latestCompaction.firstKeptEntryId) {
    const idx = branch.findIndex(
      (e) => e.id === latestCompaction!.firstKeptEntryId,
    );
    return idx >= 0 ? idx : latestCompIdx + 1;
  }
  return branch.length;
}

export function listSynopses(branch: readonly SessionEntry[]): FoldRecord[] {
  const records: FoldRecord[] = [];
  for (const entry of branch) {
    if (
      entry.type === "custom" &&
      (entry.customType === FOLD_ENTRY ||
        entry.customType === LEGACY_FOLD_ENTRY) &&
      isFoldRecord(entry.data)
    ) {
      records.push(entry.data);
    }
  }
  return records;
}

/**
 * Synopses whose disclosure marker is genuinely present in the active projection
 * (and, when supplied, in the outgoing message array).
 */
export function activeSynopsisNames(
  branch: readonly SessionEntry[],
  projection?: SessionProjection,
  visibleMessages?: readonly unknown[],
): Set<string> {
  const active = new Set<string>();
  if (!projection) return active;
  const projectedById = new Map(
    projection.entries.map((e) => [e.sourceEntry.id, e.messages]),
  );
  const visibleSet = visibleMessages ? new Set(visibleMessages) : undefined;
  for (const f of listSynopses(branch)) {
    const firstId = f.targetIds[0];
    if (!firstId) continue;
    const msgs = projectedById.get(firstId);
    if (!msgs?.length) continue;
    const marker = `[Folded context: synopsis/${f.name} (`;
    if (
      msgs.some(
        (m) =>
          (!visibleSet || visibleSet.has(m)) &&
          messageText(m).includes(marker),
      )
    ) {
      active.add(f.name);
    }
  }
  return active;
}

/**
 * Identify complete, self-contained user turns eligible for folding.
 * Protects the latest `k` user turns, never crosses compaction/system/custom boundaries,
 * never splits tool calls from their results, and allows previously body-shortened
 * `fold_context` turns to be folded once they age out of the protected window.
 */
export function foldableTurns(
  branch: readonly SessionEntry[],
  projection: SessionProjection,
  k = PROTECTED_TURNS,
  ownedPreviews = operationState(branch, projection).owned,
): FoldTurn[] {
  if (!Number.isSafeInteger(k) || k < 0)
    throw new Error("invalid protection count");
  const records = listSynopses(branch);
  const allowedBodyTargets = new Set<string>();
  const receipts = new Map<string, FoldRecord>();
  const blocked = new Set(claims(branch).map(c=>c.id));
  for (const rec of records) {
    for (const id of rec.targetIds) blocked.add(id);
    if (rec.bodyTargetId) allowedBodyTargets.add(rec.bodyTargetId);
    if (rec.focusReceipt) receipts.set(rec.focusReceipt.id, rec);
  }
  const byId = new Map(branch.map((e) => [e.id, e]));
  const lastEdits = new Map<
    string,
    Extract<SessionEntry, { type: "context_edit" }>
  >();
  for (const entry of branch) {
    if (entry.type === "context_edit") lastEdits.set(entry.targetId, entry);
  }
  for (const [targetId, entry] of lastEdits) {
    const isAllowedBodyEdit =
      allowedBodyTargets.has(targetId) &&
      entry.replacement !== null &&
      Array.isArray(entry.replacement.content);
    const target = byId.get(targetId);
    const receipt = receipts.get(targetId);
    const isFocusReceipt = receipt && target?.type === "message" &&
      target.message.role === "toolResult" && target.message.toolName === "fold_context" &&
      isRecord(target.message.details) && target.message.details.opId === receipt.opId &&
      entry.replacement && fingerprint(entry.replacement.content) === receipt.focusReceipt?.fingerprint;
    const isRetireStub =
      target?.type === "message" &&
      target.message.role === "toolResult" &&
      entry.replacement !== null &&
      /^\[Result (?:used once|dropped); /.test(messageText(entry.replacement));
    const isOwnedPreview = ownedPreviews.has(targetId) && entry.replacement !== null;
    if (!isAllowedBodyEdit && !isRetireStub && !isOwnedPreview && !isFocusReceipt) {
      blocked.add(targetId);
    }
  }

  const boundary = activeBoundaryIndex(branch);

  const visible = new Map(
    projection.entries.map((e) => [e.sourceEntry.id, e.messages]),
  );
  const starts: number[] = [];
  for (let i = 0; i < branch.length; i++) {
    const e = branch[i];
    if (e.type === "message" && e.message.role === "user") starts.push(i);
  }

  const result: FoldTurn[] = [];
  const limit = starts.length - Math.max(1, k);
  let group = 0;
  let prevEndBranchIdx = -1;
  for (let n = 0; n < limit; n++) {
    const start = starts[n];
    const span = branch.slice(start, starts[n + 1]);
    const context = span.filter(isContextEntry);
    if (
      start < boundary ||
      context.some((e) => blocked.has(e.id) || !visible.get(e.id)?.length)
    )
      continue;
    if (
      context.some(
        (e) =>
          e.type !== "message" ||
          !["user", "assistant", "toolResult"].includes(e.message.role),
      )
    )
      continue;

    const pendingCalls = new Map<string, string>();
    const seenCalls = new Set<string>();
    let valid = true;
    for (const e of context) {
      if (e.type !== "message") continue;
      const m = visible.get(e.id)![0] as Record<string, unknown>;
      if (m.role === "assistant") {
        const stopReason = String(m.stopReason ?? "");
        if (pendingCalls.size || !["stop", "toolUse"].includes(stopReason))
          valid = false;
        if (Array.isArray(m.content)) {
          for (const b of m.content) {
            if (!isRecord(b) || b.type !== "toolCall") continue;
            const callId = String(b.id ?? "");
            const callName = String(b.name ?? "");
            if (!callId || seenCalls.has(callId)) valid = false;
            seenCalls.add(callId);
            pendingCalls.set(callId, callName);
          }
        }
      } else if (m.role === "toolResult") {
        const callId = String(m.toolCallId ?? "");
        const callName = String(m.toolName ?? "");
        if (pendingCalls.get(callId) !== callName) valid = false;
        pendingCalls.delete(callId);
      }
    }
    const last = context[context.length - 1];
    if (
      !valid ||
      pendingCalls.size ||
      last?.type !== "message" ||
      last.message.role !== "assistant" ||
      last.message.stopReason !== "stop"
    )
      continue;

    const endBranchIdx = start + span.lastIndexOf(last);
    const contiguous =
      prevEndBranchIdx >= 0 &&
      branch
        .slice(prevEndBranchIdx + 1, start)
        .every((e) => !isContextEntry(e));
    if (!contiguous) group++;
    prevEndBranchIdx = endBranchIdx;

    const first = branch[start];
    const excerpt = Array.from(
      messageText(first.type === "message" ? first.message : undefined)
        .replace(/\s+/g, " ")
        .trim(),
    )
      .slice(0, 80)
      .join("");
    const replyExcerpt = Array.from(
      messageText(last.type === "message" ? last.message : undefined)
        .replace(/\s+/g, " ")
        .trim(),
    )
      .slice(0, 80)
      .join("");
    const chars = context.reduce(
      (sum, e) => sum + projectedChars(visible.get(e.id)),
      0,
    );
    const tokens = context.reduce(
      (sum, e) => sum + projectedTokens(visible.get(e.id)),
      0,
    );
    result.push({
      startId: first.id,
      endId: last.id,
      entryIds: context.map((e) => e.id),
      excerpt,
      ...(replyExcerpt ? { replyExcerpt } : {}),
      chars,
      tokens,
      group,
      toolCalls: seenCalls.size,
    });
  }
  return result;
}

export function foldSpans(turns: readonly FoldTurn[]): FoldSpan[] {
  const spans: FoldSpan[] = [];
  for (const t of turns) {
    const cur = spans[spans.length - 1];
    if (cur && cur.group === t.group) {
      cur.endId = t.endId;
      cur.turnCount += 1;
      cur.entryCount += t.entryIds.length;
      cur.tokens += t.tokens;
    } else {
      spans.push({
        group: t.group,
        startId: t.startId,
        endId: t.endId,
        turnCount: 1,
        entryCount: t.entryIds.length,
        tokens: t.tokens,
      });
    }
  }
  return spans;
}

export function selectFoldRange(
  branch: readonly SessionEntry[],
  projection: SessionProjection,
  startId: string,
  endId: string,
  k = PROTECTED_TURNS,
): { entryIds: string[]; turnCount: number; chars: number; tokens: number } {
  const turns = foldableTurns(branch, projection, k);
  const start = turns.findIndex((t) => t.startId === startId);
  if (start < 0)
    throw new Error(
      `startId "${startId}" is not a foldable turn start; call context_status to inspect eligible candidates`,
    );
  const end = turns.findIndex((t) => t.endId === endId);
  if (end < 0)
    throw new Error(
      `endId "${endId}" is not a foldable turn end; call context_status to inspect eligible candidates`,
    );
  if (end < start)
    throw new Error(`endId "${endId}" precedes startId "${startId}"`);
  const selected = turns.slice(start, end + 1);
  const entryIds = selected.flatMap((t) => t.entryIds);
  const from = branch.findIndex((e) => e.id === startId);
  const to = branch.findIndex((e) => e.id === endId);
  const rawContext = branch.slice(from, to + 1).filter(isContextEntry);
  if (
    rawContext.length !== entryIds.length ||
    rawContext.some((e, i) => e.id !== entryIds[i])
  ) {
    throw new Error(
      "fold range crosses a non-foldable boundary; fold contiguous groups separately (see spans/group in context_status)",
    );
  }
  const chars = selected.reduce((sum, t) => sum + t.chars, 0);
  return {
    entryIds,
    turnCount: selected.length,
    chars,
    tokens: selected.reduce((sum, t) => sum + t.tokens, 0),
  };
}

import { collectFoldFiles } from "./file-tracking.ts";
export { collectFoldFiles };

/** Collect fold records whose target entries fall inside the active compaction region. */
export function compactedFoldRecords(
  branch: readonly SessionEntry[],
  firstKeptEntryId: string | null | undefined,
): FoldRecord[] {
  const cutIdx = firstKeptEntryId
    ? branch.findIndex((e) => e.id === firstKeptEntryId)
    : branch.length;
  const endIdx = cutIdx < 0 ? branch.length : cutIdx;
  let prevCompIdx = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    if (branch[i].type === "compaction") {
      prevCompIdx = i;
      break;
    }
  }
  let startIdx = 0;
  if (prevCompIdx >= 0) {
    const prevComp = branch[prevCompIdx] as Extract<
      SessionEntry,
      { type: "compaction" }
    >;
    if (isNativeCodexCompaction(prevComp)) {
      startIdx = prevCompIdx + 1;
    } else if (prevComp.firstKeptEntryId) {
      const idx = branch.findIndex((e) => e.id === prevComp.firstKeptEntryId);
      startIdx = idx >= 0 ? idx : prevCompIdx + 1;
    } else {
      startIdx = prevCompIdx + 1;
    }
  }
  const compactedIds = new Set(
    branch.slice(Math.max(0, startIdx), endIdx).map((e) => e.id),
  );
  return listSynopses(branch).filter((rec) =>
    rec.targetIds.some((id) => compactedIds.has(id)),
  );
}

/** Collect file operations from folded spans that fall inside the active compaction region. */
export function collectCompactedFoldFiles(
  branch: readonly SessionEntry[],
  firstKeptEntryId: string | null | undefined,
): Files {
  const read = new Set<string>();
  const modified = new Set<string>();
  const unverified = new Set<string>();
  for (const rec of compactedFoldRecords(branch, firstKeptEntryId)) {
    const files = rec.files ?? collectFoldFiles(branch, rec.targetIds);
    for (const f of files.readFiles) read.add(f);
    for (const f of files.modifiedFiles) modified.add(f);
    for (const f of files.unverifiedFiles ?? []) unverified.add(f);
  }
  return mergeFiles(undefined, read, modified, unverified);
}

/** Compatibility estimate for callers that still need JSON characters. */
export function estimateFoldAfterChars(
  firstProjectedMessages: readonly unknown[] | undefined,
  startId: string,
  endId: string,
  name: string,
  core: string,
  entryCount: number,
  beforeTokens: number,
  model?: Pick<M, "api" | "provider" | "id">,
  hasBody = true,
  modifiedFiles?: readonly string[],
): number {
  const disclosure = foldDisclosure(
    name,
    core,
    entryCount,
    beforeTokens,
    hasBody,
    modifiedFiles,
  );
  const replacedFirst = firstProjectedMessages?.length
    ? firstProjectedMessages.map((m) =>
        isRecord(m) ? { ...m, content: disclosure } : m,
      )
    : [{ role: "user", content: disclosure, timestamp: 0 }];
  const callArgs: Record<string, unknown> = {
    startId,
    endId,
    name,
    core: `[inline in synopsis/${name}]`,
    ...(hasBody ? { body: `[saved to synopsis/${name}]` } : {}),
  };
  const shortenedAssistant = [
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "call_fold_context_0000",
          name: "fold_context",
          arguments: callArgs,
        },
      ],
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      api: model?.api ?? "openai-completions",
      provider: model?.provider ?? "provider",
      model: model?.id ?? "model",
      timestamp: 0,
    },
  ];
  const resultText = `Queued fold synopsis/${name} (1 turn(s), ${entryCount} entries, ~${beforeTokens} tokens). Will commit at turn end.`;
  const resultEntry = [
    {
      role: "toolResult",
      toolCallId: "call_fold_context_0000",
      toolName: "fold_context",
      content: [{ type: "text", text: resultText }],
      isError: false,
      timestamp: 0,
    },
  ];
  return (
    projectedChars(replacedFirst) +
    projectedChars(shortenedAssistant) +
    projectedChars(resultEntry)
  );
}

export type FoldCallReplacement = string | { core?: string; body?: string };

/** Shorten `arguments.core` and `arguments.body` on committed `fold_context` calls so duplicate summaries and full notes do not linger in LLM context. */
export function shortenFoldCallArgs(
  content: unknown[],
  replacements: ReadonlyMap<string, FoldCallReplacement>,
): { content: unknown[]; changed: boolean } {
  let changed = false;
  const next = content.map((block) => {
    if (
      !isRecord(block) ||
      block.type !== "toolCall" ||
      block.name !== "fold_context" ||
      typeof block.id !== "string" ||
      !isRecord(block.arguments)
    )
      return block;
    const replacement = replacements.get(block.id);
    if (!replacement) return block;
    const spec =
      typeof replacement === "string" ? { body: replacement } : replacement;
    let nextArgs: Record<string, unknown> | undefined;
    if (
      spec.core !== undefined &&
      typeof block.arguments.core === "string" &&
      block.arguments.core !== spec.core
    ) {
      nextArgs = { ...(nextArgs ?? block.arguments), core: spec.core };
    }
    if (
      spec.body !== undefined &&
      typeof block.arguments.body === "string" &&
      block.arguments.body !== spec.body
    ) {
      nextArgs = { ...(nextArgs ?? block.arguments), body: spec.body };
    }
    if (!nextArgs) return block;
    if (typeof nextArgs.lesson === "string") nextArgs.lesson = "[inline in synopsis]";
    delete nextArgs.focus;
    changed = true;
    return {
      ...block,
      arguments: nextArgs,
    };
  });
  return { content: next, changed };
}

// ───────────────────────── Fold Tools, Command & Turn-End Hook ─────────────────────────

function replacementMessages(projection: SessionProjection, ids: string[], disclosure: string, name: string, grouped: boolean) {
  if (!grouped) return [{ role: 'user', content: disclosure }];
  const visible = new Map(projection.entries.map(e => [e.sourceEntry.id, e.messages]));
  return resultEdits(ids, disclosure, name).flatMap(({id,content}) =>
    (visible.get(id) ?? []).map(m=>({...m,content})));
}
type FoldRange = ReturnType<typeof selectFoldRange> & Partial<ReturnType<typeof selectResults>>;

// Preserve chronological paging and stable plan IDs. Flag overlap rather than
// burying a much larger complete-turn opportunity behind a small segment.
function segmentOptions(plan: GroupPlan, turns: FoldTurn[]) {
  const whole = new Map(turns.map(({startId, endId, tokens}) => [startId, {startId, endId, tokens}]));
  let best: { id: string; offset: number; estimatedSavings: number } | undefined;
  const segments = plan.segments.map(({summary}, offset) => {
    const wholeTurn = whole.get(summary.request);
    if (wholeTurn) return { ...summary, wholeTurn };
    if (summary.estimatedSavings > (best?.estimatedSavings ?? 0))
      best = { id: summary.id, offset, estimatedSavings: summary.estimatedSavings };
    return summary;
  });
  return {segments, best};
}

function activeCapabilities(pi: ExtensionAPI) {
  const active = activeTools(pi);
  return {
    fold: active?.has("fold_context") ?? true,
    manage: active?.has("manage_context") ?? true,
    recall: active?.has("recall_context") ?? true,
  };
}

export function registerFold(
  pi: ExtensionAPI,
  options: { onCommitted: () => void; autoPreview?: boolean; delivered?:(event:TurnEndEvent,ctx:ExtensionContext)=>Set<string> },
): { clearPendingFolds: () => void } {
  type Plan = PendingFold & { groups?: GroupPlan; segments?: string[]; except?: string[]; ancestor?: string; lesson?:string; suspend?:string;
    focus?: ReturnType<typeof selectFocus>; literals?: unknown[]; receipt: string };
  const pendingFolds = new Map<string, Plan>();
  let latest: (GroupPlan & { segmentsOnly: boolean }) | undefined;
  const retention = registerRetention(pi, (plan, targets, branch) => {
    if (!latest || latest.id !== plan) throw Error("stale context_status plan");
    validatePlan(latest, branch);
    if (targets.some(id => /^s\d+$/.test(id))) throw Error("segments can only be used with fold_context");
    const snapshot = latest;
    return targets.flatMap(id => snapshot.candidates.find(g=>g.id===id)?.targets ?? [id]);
  });
  let lastWarning = "";
  const clearPendingFolds = () => {
    lastWarning = "";
    retention.clear();
    latest = undefined;
    pendingFolds.clear();
  };
  pi.on("session_tree", clearPendingFolds);
  pi.on("model_select", ({ model }, ctx) => {
    const ids = claims(ctx.sessionManager.getBranch()).map(c => c.id);
    const { message } = preflightCapacity(pi, ctx, { model, ids });
    if (message && message !== lastWarning && ctx.hasUI) ctx.ui.notify(message, "warning");
    lastWarning = message;
  });

  pi.registerTool({
    name: "context_status",
    label: "Context Status",
    description: [
      "Use view:'segments' at milestones, even in one long request. A closed step is not necessarily finished. bestSegment.offset locates a large saving; shortReads samples cheap originals to consider keeping via except.",
      "Use wholeTurn only if the request and answer can leave the window. Segments preserve both but prevent folding that turn whole. Amounts overlap. Default adds groups, old turns, protections and synopses. Each query replaces the previous plan.",
      "workingSet is a soft review target, not window capacity. estimatedSavings assumes all listed and off-page work is done; never fold live evidence to reach it.",
    ].join("\n"),
    promptSnippet:
      "Inspect context usage, execution segments, current-request tool groups and older foldable turns",
    parameters: {
      type: "object",
      properties: {
        view: { type: "string", enum: ["all", "segments", "summary", "history"], description: "Default all; history pages synopsis metadata newest first." },
        offset: {
          type: "integer",
          minimum: 0,
          description:
            "0-based page offset into the requested lists (default 0).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description:
            "Maximum items per list (default 20, max 50).",
        },
      },
    } as never,
    async execute(_id, rawParams, _signal, _onUpdate, ctx) {
      try {
        const params: Record<string, unknown> = isRecord(rawParams) ? rawParams : {};
        const view = params.view ?? "all";
        const all = view === "all";
        const offset =
          typeof params.offset === "number" &&
          Number.isSafeInteger(params.offset)
            ? Math.max(0, params.offset)
            : 0;
        const limit =
          typeof params.limit === "number" && Number.isSafeInteger(params.limit)
            ? Math.max(1, Math.min(50, params.limit))
            : 20;
        const branch = ctx.sessionManager.getBranch();
        const projection = ctx.sessionManager.buildSessionProjection();
        const activeNames = activeSynopsisNames(branch, projection);
        const state = operationState(branch, projection);
        latest = { ...inspectGroups(branch, projection, state), segmentsOnly: view === "segments" };
        const statuses = new Map(latest.operations.map(op => [op.opId, op.status]));
        const synopses = listSynopses(branch).reverse().map((s) => ({
          name: s.name,
          status: statuses.get(s.opId),
          entryCount: s.targetIds.length,
          turnCount: s.turnCount,
          ...(s.suspend ? {suspend:s.suspend,retained:s.retained} : {}),
          tokens: s.tokens,
          active: activeNames.has(s.name),
          hasNotes: Boolean(s.body),
          ...(Array.isArray(s.focus) && s.focus.length ? {focusLines:s.focus.length} : {}),
        }));
        const turns = foldableTurns(branch, projection, PROTECTED_TURNS, state.owned);
        const spans = foldSpans(turns);
        const page = turns.slice(offset, offset + limit);
        const groupPage = latest.candidates.slice(offset, offset + limit);
        const protections = claims(branch);
        const { segments, best } = segmentOptions(latest, turns);
        const totalPaged = all ? Math.max(turns.length, latest.candidates.length, segments.length, protections.length)
          : view === "history" ? synopses.length : view === "segments" ? segments.length : 0;
        const nextOffset =
          offset + limit < totalPaged ? offset + limit : null;
        const capabilities = activeCapabilities(pi);
        const usage = ctx.getContextUsage();
        const target = workingSetTarget(usage?.contextWindow ?? ctx.model?.contextWindow ?? 0);
        // Count each eligible source once. Whole turns subsume their segments.
        // Each span, like a segment, pays an approximate synopsis overhead.
        const estimatedSavings = spans.reduce((n, s) => n + Math.max(0, s.tokens - 250), 0) +
          segments.reduce((n, s) => n + ("wholeTurn" in s ? 0 : s.estimatedSavings), 0);
        const over = usage?.tokens != null && Number.isFinite(usage.tokens)
          ? Math.max(0, usage.tokens - target) : null;
        const content = toolText(JSON.stringify({
          usage: usage ?? null,
          workingSet: { target, over, estimatedSavings: capabilities.fold ? estimatedSavings : 0 },
          capacity: preflightCapacity(pi, ctx, { messages: projection.messages, ids: protections.map(c => c.id) }),
          plan: latest.id,
          totalProtections: protections.length,
          protections: all ? protections.slice(offset, offset + limit).map(({ id, action, owner, scope, taskId }) => ({
            id, action, owner, scope, taskId,
            ...(action === "once" ? { reason: "Retained pending verified complete delivery and successful response; unavailable on unverified adapters." } : {}),
          })) : undefined,
          segments: all || view === "segments" ? segments.slice(offset, offset + limit) : undefined,
          totalSegments: segments.length,
          bestSegment: best,
          totalSegmentTokens: segments.reduce((n, s) => n + s.resultTokens + s.argumentSavings, 0),
          groups: all ? groupPage : undefined,
          totalGroups: latest.candidates.length,
          totalGroupTokens: latest.candidates.reduce((sum, group) => sum + group.tokens, 0),
          operations: all ? latest.operations.slice(0, 5) : undefined,
          foldingSupported: capabilities.fold,
          capabilities,
          protectedTurns: PROTECTED_TURNS,
          completedFolds: synopses.filter(s => !s.status || s.status === "applied").length,
          totalSynopses: synopses.length,
          synopses: all ? synopses.slice(0, 4) : view === "history" ? synopses.slice(offset, offset + limit) : undefined,
          totalCandidates: turns.length,
          totalFoldableTokens: turns.reduce((n, t) => n + t.tokens, 0),
          emptyReason: all && !turns.length
            ? `No eligible completed turns outside the latest ${PROTECTED_TURNS} protected user turns.`
            : undefined,
          offset,
          nextOffset,
          truncated: nextOffset !== null,
          spans: all ? spans.slice(offset, offset + limit) : undefined,
          candidates: all ? page.map(t => ({
            group: t.group,
            startId: t.startId,
            endId: t.endId,
            excerpt: t.excerpt,
            ...(t.replyExcerpt ? { replyExcerpt: t.replyExcerpt } : {}),
            tokens: t.tokens,
            entryCount: t.entryIds.length,
            toolCalls: t.toolCalls,
          })) : undefined,
        }));
        return { content, details: { statusVersion: 1, plan: latest.id, fingerprint: fingerprint(content) } };
      } catch (err) {
        return toolErr(err);
      }
    },
  });

  pi.registerTool({
    name: "fold_context",
    label: "Fold Context",
    description: [
      "Fold finished work at turn end. Use the latest plan + targets: adjacent segments of ONE run (also shortens confirmed large write arguments), OR current-request group/result IDs (results only). Use except to leave critical results visible. Only groups/results support suspend.",
      `For older complete turns use startId/endId within one group instead. Latest ${PROTECTED_TURNS} requests cannot be folded whole. Segments never change user text. Calls stay paired; originals remain in history.`,
      "Write core for a successor who may never look back. Distinguish adopted decisions from drafts, including why alternatives failed, what was verified, open risks and next action. For omitted details leave an exact search phrase and when to check it. Prefer a narrower fold if unsure.",
      "Batch for net savings. Do not restate the fold in prose. Queued is not committed: look for the inline synopsis next turn.",
    ].join("\n"),
    promptSnippet:
      "Fold completed execution segments, current tool results or older turns; recover originals via recall_context",
    promptGuidelines: [
      "At a phase boundary after heavy tool use, check context_status({view:'segments'}). Batch finished work with fold_context; skip marginal savings and do not poll. Keep live evidence visible (except result IDs or pin, then refresh).",
      "Write core so work can continue without recall: binding constraints, adopted result vs drafts, reasons, verification limits and next step. Never infer approval from recency or success from an attempt. For omitted details say when to check which exact source words. Use focus to keep short original lines among drafts.",
    ],
    executionMode: "sequential",
    parameters: {
      type: "object",
      required: ["name", "core"],
      properties: {
        plan: { type:"string" },
        targets: { type:"array", items:{type:"string"}, minItems:1 },
        except: { type:"array", items:{type:"string"}, description:"Selected result IDs to leave visible this fold, e.g. a shortReads rule. Not a pin." },
        focus: {
          type: "array", maxItems: 4, items: { anyOf: [
            { type: "string", minLength: 1, maxLength: 160 },
            { type: "object", additionalProperties: false, required: ["entryId","literal"], properties: {
              entryId: {type:"string"}, literal: {type:"string", minLength:1, maxLength:160},
              block: {type:"integer", minimum:0}, occurrence: {type:"integer", minimum:1},
            } },
          ] },
          description: "Keep short original lines from selected visible text, not call arguments. Exact case-sensitive literals; disambiguate with {entryId,literal,block?,occurrence?} (block from 0, matching line from 1). Omit to sample labelled lines on large folds; [] for noise. Samples may be drafts.",
        },
        lesson: {type:"string",maxLength:600,description:"Reusable condition, correct action and counterexample. Do not infer cause from a retry."},
        suspend: {type:"string",minLength:1,description:"Task ID. Hand off only selected results pinned exclusively to this task. Put goals, constraints, unresolved actions and next checks in core/body."},
        startId: {
          type: "string",
          description: "Start entry ID from a context_status candidate or span.",
        },
        endId: {
          type: "string",
          description:
            "End entry ID from the same or a later candidate in the same contiguous group.",
        },
        name: {
          type: "string",
          description:
            "Short descriptive kebab-case or readable synopsis name, unique on this branch (<= 60 chars; trailing .md stripped).",
        },
        core: {
          type: "string",
          maxLength: MAX_FOLD_CORE,
          description:
            "Self-contained handoff. Keep essential facts and reasons here, not just pointers. Use as much detail as needed within the limit; noise needs only a short note.",
        },
        body: {
          type: "string",
          maxLength: MAX_FOLD_BODY,
          description:
            "Optional off-context reference material. Do not put the only copy of a decision, constraint, rationale or open issue here.",
        },
      },
    } as never,
    async execute(toolCallId, rawParams, signal, _onUpdate, ctx) {
      try {
        if (signal?.aborted) throw new Error("aborted");
        const p: Record<string, unknown> = isRecord(rawParams) ? rawParams : {};
        const startId = typeof p.startId === "string" ? p.startId : "";
        const endId = typeof p.endId === "string" ? p.endId : "";
        const name =
          typeof p.name === "string" ? normalizeFoldName(p.name) : undefined;
        const core = typeof p.core === "string" ? p.core.trim() : "";
        const body = typeof p.body === "string" ? p.body.trim() : "";
        if (!name) {
          throw new Error(
            `invalid name: must be 1..${MAX_FOLD_NAME} printable chars`,
          );
        }
        if (!core || core.length > MAX_FOLD_CORE) {
          throw new Error(
            `invalid core: must be non-empty and <= ${MAX_FOLD_CORE} chars`,
          );
        }
        if (p.body !== undefined && typeof p.body !== "string") {
          throw new Error("invalid body: must be a string when provided");
        }
        if (body.length > MAX_FOLD_BODY) {
          throw new Error(`invalid body: must be <= ${MAX_FOLD_BODY} chars`);
        }
        const branch = ctx.sessionManager.getBranch();
        const existing = listSynopses(branch);
        if (existing.some((s) => s.name === name)) {
          throw new Error(
            `synopsis "${name}" already exists on this branch; choose a distinct name`,
          );
        }
        for (const q of pendingFolds.values()) {
          if (q.name === name)
            throw new Error(`synopsis "${name}" is already queued this turn`);
        }
        const projection = ctx.sessionManager.buildSessionProjection();
        const grouped = p.plan !== undefined || p.targets !== undefined || p.except !== undefined;
        if (grouped && (p.startId !== undefined || p.endId !== undefined || !latest || latest.id !== p.plan))
          throw Error("use either startId/endId or the latest plan with targets");
        const groups = grouped ? latest : undefined;
        const suspend = typeof p.suspend==="string" ? p.suspend.trim() : undefined;
        if (p.suspend!==undefined && (!suspend || !groups || !body))
          throw Error("suspend requires task ID, plan, targets and handoff body");
        const range: FoldRange = groups ? selectResults(groups,branch,projection,p.targets,p.except,suspend)
          : selectFoldRange(branch, projection, startId, endId);
        const rawLesson = p.lesson;
        if (
          rawLesson !== undefined &&
          (typeof rawLesson !== "string" || rawLesson.length > 600)
        ) {
          throw new Error("invalid lesson: must be a string <= 600 chars");
        }
        const files = collectFoldFiles(branch, range.entryIds);
        const lesson = lessonFor(branch, range.entryIds, rawLesson);
        const focus = selectFocus(branch, projection, range.resultIds ?? range.entryIds, p.focus, range.tokens);
        const handoff = suspend ? `[Suspended ${suspend}; review later corrections and current files before resuming]\n` : "";
        const disclosure = foldDisclosure(
          name,
          handoff + (lesson ? `${core}\nLesson: ${lesson}` : core),
          range.entryIds.length,
          range.tokens,
          Boolean(body),
          files.modifiedFiles,
          files.unverifiedFiles,
          range.entryIds[0],
          !!focus,
        );
        const opId = randomUUID();
        const skipped = range.skipped ?? [];
        const receipt =
          `Queued fold synopsis/${name} (${range.entryIds.length} entries, ~${range.tokens} tokens). opId=${opId}. Subject to final validation and net savings.` +
          (skipped.length ? ` Not selected: ${boundedList(skipped)}.` : "");
        const content = toolText(focus ? `${receipt}\n${focus.text}` : receipt);
        const call = {
          type: "toolCall", id: toolCallId, name: "fold_context",
          arguments: {
            ...p, focus: undefined, core: `[inline in synopsis/${name}]`,
            ...(p.lesson ? {lesson:"[inline in synopsis]"} : {}),
            ...(body ? { body: `[saved to synopsis/${name}]` } : {}),
          },
        };
        const afterTokens = projectedTokens([
          ...replacementMessages(projection, range.resultIds ?? range.entryIds, disclosure, name, !!groups),
          { role: "toolResult", toolCallId, toolName: call.name, content, isError: false },
          { role: "assistant", content: [call] },
        ]) - (pendingFolds.size ? projectedTokens([{ role: "assistant", content: [] }]) : 0);
        if (range.tokens <= afterTokens) {
          throw new Error(
            `fold would not reduce context (~${range.tokens} tokens before vs ~${afterTokens} tokens after); combine more contiguous turns or shorten core`,
          );
        }
        const targetSet = new Set(range.entryIds);
        for (const q of pendingFolds.values()) {
          if (q.targetIds.some((id) => targetSet.has(id))) {
            throw new Error("fold range overlaps another pending fold");
          }
        }
        const plan: Plan = {
          opId, groups, lesson, suspend, ancestor: branch.at(-1)?.id,
          receipt, focus, literals: Array.isArray(p.focus) ? structuredClone(p.focus) : undefined,
          segments: range.steps?.length ? [...p.targets as string[]] : undefined,
          except: range.steps?.length ? skipped : undefined,
          toolCallId,
          name,
          core:handoff+core,
          body,
          startId,
          endId,
          targetIds: range.entryIds,
          turnCount: range.turnCount,
          tokens: range.tokens,
        };
        pendingFolds.set(toolCallId, plan);
        return {
          content: toolText(receipt),
          details: {
            opId,
            synopsis: {
              name,
              turnCount: range.turnCount,
              entryCount: range.entryIds.length,
              tokens: range.tokens,
            },
          },
        };
      } catch (err) {
        return toolErr(err);
      }
    },
  });

  pi.registerCommand("fold", {
    description:
      "Ask the model to fold completed older turns or execution segments (/fold [optional focus])",
    async handler(args, ctx) {
      if (!ctx.isIdle()) {
        ctx.ui.notify(
          "context-manager: agent is busy; run /fold when idle.",
          "warning",
        );
        return;
      }
      const active = activeTools(pi);
      if (active && !active.has("fold_context")) {
        ctx.ui.notify(
          "context-manager: fold_context is not active in the current tool set.",
          "warning",
        );
        return;
      }
      const branch = ctx.sessionManager.getBranch();
      const projection = ctx.sessionManager.buildSessionProjection();
      const state = operationState(branch, projection);
      const turns = foldableTurns(branch, projection, PROTECTED_TURNS, state.owned);
      const spans = foldSpans(turns);
      const focus = args.trim();
      const available = active?.has("context_status") ?? true;
      const best = available ? segmentOptions(inspectGroups(branch, projection, state), turns).best : undefined;
      const biggestSpan = spans.reduce((max, span) => Math.max(max, span.tokens), 0);
      // A fresh status and manual instruction also occupy context. Do not
      // start an extra request for a marginal saving or pass a stale plan.
      if (best && best.estimatedSavings >= 512 && best.estimatedSavings > biggestSpan) {
        await pi.sendUserMessage([
          "[CONTEXT FOLD REQUEST]",
          `Call context_status({view:'segments',offset:${best.offset},limit:8}). Fold adjacent finished segments of one run. Keep live evidence via except. In core leave enough facts and reasons to continue without recall, plus literal clues for omissions. Reply briefly.`,
          ...(focus ? [`User focus: ${focus}`] : []),
        ].join("\n"), { expandPromptTemplates: false });
        return;
      }
      if (!turns.length) {
        ctx.ui.notify(
          `context-manager: no older turns or worthwhile execution segments available to /fold.`,
          "info",
        );
        return;
      }
      const usage = ctx.getContextUsage();
      const previewLimit = 20;
      const existingSynopses = listSynopses(branch).slice(-previewLimit).map((s) => s.name);
      const snapshot = {
        usage: usage ?? null,
        ...(existingSynopses.length ? { existingSynopses } : {}),
        totalCandidates: turns.length,
        totalFoldableTokens: turns.reduce((n, t) => n + t.tokens, 0),
        offset: 0,
        nextOffset: turns.length > previewLimit ? previewLimit : null,
        truncated: turns.length > previewLimit,
        spans: spans.slice(0, previewLimit),
        candidates: turns.slice(0, previewLimit).map((t) => ({
          group: t.group,
          startId: t.startId,
          endId: t.endId,
          excerpt: t.excerpt,
          ...(t.replyExcerpt ? { replyExcerpt: t.replyExcerpt } : {}),
          tokens: t.tokens,
          toolCalls: t.toolCalls,
        })),
      };
      const prompt = [
        "[CONTEXT FOLD REQUEST]",
        "1. Use the foldable candidates below directly (use `excerpt` + `replyExcerpt` to align turn boundaries; avoid reusing any name in `existingSynopses`). If `truncated` is true and you need later turns, call `context_status` with the provided `nextOffset`.",
        "2. Fold only completed work in one contiguous `group` per call (at most 2 calls). Use segments instead if requests or answers must stay visible. In `core` preserve decisions vs drafts, reasons, active limits, verified scope and pending checks so work can continue without recall. Give exact search phrases for omissions. Reply briefly.",
        ...(best && best.estimatedSavings >= 512
          ? [`Other work: ~${best.estimatedSavings} tokens in an execution segment. To inspect it call context_status({view:'segments',offset:${best.offset},limit:8}).`]
          : []),
        "3. If nothing is worth folding yet, explain briefly without calling `fold_context`.",
        ...(focus ? [`User focus: ${focus}`] : []),
        "",
        "Foldable status:",
        JSON.stringify(snapshot, null, 2),
      ].join("\n");
      await pi.sendUserMessage(prompt, { expandPromptTemplates: false });
    },
  });

  pi.on("turn_end", (event, ctx) => {
    const auto = options.autoPreview ?? AUTO_PREVIEW;
    try {
      const delivered = options.delivered?.(event,ctx) ?? new Set<string>();
      if (event.outcome !== "completed" || ctx.signal?.aborted) return;
      if (event.entries.some(d=>d.type==="compaction")) return;
      const changes = retention.prepare(event,ctx);
      const protectedIds = new Set(changes.active.map(c=>c.id));
      const drafts: SessionBoundaryDraft[] = [...event.entries,...changes.drafts];
      const finish = (folded?: ReadonlySet<string>, fresh?: GroupPlan) => {
        if (latest && event.context?.contextEntries && (folded || event.toolResults.some(r => r.toolName === "context_status"))) {
          const exhausted = !!folded && planSpent(latest, latest.segmentsOnly, folded, fresh);
          retireStatus(ctx, event, drafts, protectedIds, latest.id, !!folded, exhausted);
        }
        if (event.context?.contextEntries && (delivered.size || changes.drop.length))
          retireResults(ctx,event,drafts,changes,delivered);
        if (drafts.length === event.entries.length) return;
        if (drafts.slice(event.entries.length).some(d=>d.type==="context_edit")) options.onCommitted();
        return {entries:drafts};
      };
      const succeeded: Plan[] = [];
      for (const result of event.toolResults) {
        const plan = pendingFolds.get(result.toolCallId);
        pendingFolds.delete(result.toolCallId);
        if (!plan || result.isError || result.toolName!=="fold_context") continue;
        if (plan.groups && (!isRecord(result.details) || result.details.opId!==plan.opId)) continue;
        succeeded.push(plan);
      }
      if (!succeeded.length && !auto) return finish();

      const branch = ctx.sessionManager.getBranch();
      const current = ctx.sessionManager.buildSessionProjection();
      const preview = event.context?.contextEntries;
      const projection = preview ? { ...current, entries: preview } : current;
      if (!succeeded.length) {
        try {
          drafts.push(...inbound(event, branch, projection, protectedIds));
        } catch (err) {
          ctx.ui.notify(
            `context-manager: skipped inbound preview: ${err instanceof Error ? err.message : String(err)}`,
            "warning",
          );
        }
        return finish();
      }
      const visible = new Map(
        projection.entries.map((e) => [e.sourceEntry.id, e.messages]),
      );
      const resultByCallId = new Map<string, readonly unknown[]>();
      for (const r of event.toolResults) {
        if (!preview) resultByCallId.set(r.toolCallId, [r]);
      }
      if (preview) {
        for (const id of event.toolResultEntryIds) {
          const messages = visible.get(id);
          for (const m of messages ?? []) {
            if (messages && m.role === "toolResult")
              resultByCallId.set(m.toolCallId, messages);
          }
        }
      }
      const existingEditTargets = new Set(
        drafts
          .filter(
            (d): d is Extract<SessionBoundaryDraft, { type: "context_edit" }> =>
              d.type === "context_edit",
          )
          .map((d) => d.targetId),
      );

      // Inspect the last prior `context_edit` targeting `event.messageEntryId` (Pi projection
      // uses last-write-wins): preserve `null` deletions and non-array replacements.
      let lastEditIdx = -1;
      if (event.messageEntryId) {
        for (let i = drafts.length - 1; i >= 0; i--) {
          const d = drafts[i];
          if (
            d.type === "context_edit" &&
            d.targetId === event.messageEntryId
          ) {
            lastEditIdx = i;
            break;
          }
        }
      }
      const existingAssistantDraft =
        lastEditIdx >= 0 ? drafts[lastEditIdx] : undefined;
      const assistantDeleted =
        existingAssistantDraft?.type === "context_edit" &&
        existingAssistantDraft.replacement === null;
      const baseAssistantContent: unknown[] | undefined =
        existingAssistantDraft?.type === "context_edit"
          ? existingAssistantDraft.replacement !== null &&
            Array.isArray(existingAssistantDraft.replacement.content)
            ? existingAssistantDraft.replacement.content
            : undefined
          : isRecord(event.message) && Array.isArray(event.message.content)
            ? event.message.content
            : undefined;

      const usedTargets = new Set<string>();
      const callReplacements = new Map<
        string,
        { core?: string; body?: string }
      >();
      const staged: {
        plan: Plan;
        range: FoldRange;
        files: Files;
        disclosure: string;
        receiptEdit?: {id: string; content: ReturnType<typeof toolText>};
        afterTokens: number;
      }[] = [];

      // Revalidate every queued selection against the same boundary preview.
      const state = succeeded.some(p => p.groups) ? operationState(branch, projection) : undefined;
      const fresh = state && inspectGroups(branch, projection, state);
      const revised = branch.some(e => e.type === "message" && e.message.role === "user" && existingEditTargets.has(e.id));
      for (const plan of succeeded) {
        if (plan.targetIds.some(id=>changes.extended.has(id) ||
            changes.active.some(c=>c.id===id && !(plan.suspend && c.taskId===plan.suspend &&
              c.action==="pin" && c.owner==="agent" && c.scope==="task")))) continue;
        if (!branch.some(e=>e.id===plan.ancestor)) continue;
        if (plan.groups && (!preview || !baseAssistantContent?.some(b=>isRecord(b) && b.type==="toolCall" && b.id===plan.toolCallId && b.name==="fold_context")
          || !visible.get(event.messageEntryId)?.some(m=>m.role==="assistant" && m.content.some(b=>b.type==="toolCall" && b.id===plan.toolCallId && b.name==="fold_context"))
          || listSynopses(branch).some(s=>s.name===plan.name)
          || revised || state?.seen.has(plan.opId))) continue;
        // Re-verify against current branch before emitting boundary drafts.
        let range: FoldRange;
        try {
          range = plan.groups ? selectResults(plan.groups,branch,projection,plan.segments ?? plan.targetIds,plan.except,plan.suspend,fresh)
            : selectFoldRange(branch, projection, plan.startId, plan.endId);
          if (plan.focus) {
            const checked = selectFocus(branch, projection, range.resultIds ?? range.entryIds, plan.literals, range.tokens);
            if (fingerprint(checked ?? null) !== fingerprint(plan.focus)) continue;
          }
        } catch {
          continue;
        }
        if (
          range.entryIds.length !== plan.targetIds.length ||
          range.entryIds.some((id, i) => id !== plan.targetIds[i])
        ) {
          continue;
        }
        if (
          plan.targetIds.some(
            (id) => existingEditTargets.has(id) || usedTargets.has(id),
          )
        ) {
          continue;
        }
        if (range.steps?.some(id => protectedIds.has(id) || changes.extended.has(id) ||
          existingEditTargets.has(id) || usedTargets.has(id))) continue;
        const files = collectFoldFiles(branch, plan.targetIds);
        const disclosure = foldDisclosure(
          plan.name,
          plan.lesson ? `${plan.core}\nLesson: ${plan.lesson}` : plan.core,
          plan.targetIds.length,
          range.tokens,
          Boolean(plan.body),
          files.modifiedFiles,
          files.unverifiedFiles,
          range.entryIds[0],
          !!plan.focus,
        );
        const replacedFirst = replacementMessages(projection,range.resultIds ?? plan.targetIds,disclosure,plan.name,!!plan.groups);
        const results = resultByCallId.get(plan.toolCallId);
        if (!results) continue;
        // Excerpts belong in a tool result, not the user-role disclosure.
        // Only publish them with the validated fold; rejected/aborted queues
        // must never leave stale quotations in the active projection.
        let receiptEdit: {id: string; content: ReturnType<typeof toolText>} | undefined;
        if (plan.focus) {
          const ids = event.toolResultEntryIds.filter(id => visible.get(id) === results);
          const id = ids[0], m = results[0];
          if (ids.length !== 1 || results.length !== 1 || !isRecord(m) || m.toolName !== "fold_context" ||
              m.isError !== false || !isRecord(m.details) || m.details.opId !== plan.opId ||
              messageText(m) !== plan.receipt || existingEditTargets.has(id) || protectedIds.has(id) ||
              changes.extended.has(id)) continue;
          receiptEdit = {id, content:toolText(`${plan.receipt}\n${plan.focus.text}`)};
        }
        const afterTokens = projectedTokens(replacedFirst) + projectedTokens(receiptEdit
          ? [{ ...results[0] as object, content:receiptEdit.content }] : results);
        if (range.tokens <= afterTokens) continue;

        for (const id of plan.targetIds) usedTargets.add(id);
        callReplacements.set(plan.toolCallId, {
          core: `[inline in synopsis/${plan.name}]`,
          ...(plan.body ? { body: `[saved to synopsis/${plan.name}]` } : {}),
        });
        staged.push({
          plan,
          range,
          files,
          disclosure,
          receiptEdit,
          afterTokens,
        });
      }

      if (!staged.length) return finish();

      // Charge the shortened assistant message once across the whole batch.
      // Exclude unrelated toolCalls (e.g. write/edit on a mixed work turn) while keeping assistant text
      // so verbose prose that restates folded content still counts against net savings.
      const shortenedResult =
        baseAssistantContent && callReplacements.size
          ? shortenFoldCallArgs(baseAssistantContent, callReplacements)
          : undefined;
      const rawAssistantContent =
        shortenedResult?.content ??
        baseAssistantContent ??
        (isRecord(event.message) ? event.message.content : undefined);
      const foldOverheadContent = Array.isArray(rawAssistantContent)
        ? rawAssistantContent.filter(
            (block) =>
              !isRecord(block) ||
              block.type !== "toolCall" ||
              block.name === "fold_context",
          )
        : rawAssistantContent;
      const effectiveAssistantAfter = assistantDeleted
        ? undefined
        : existingAssistantDraft?.type === "context_edit" &&
            !baseAssistantContent
          ? isRecord(event.message)
            ? {
                ...event.message,
                content: existingAssistantDraft.replacement?.content,
              }
            : undefined
          : isRecord(event.message)
            ? {
                ...event.message,
                content: foldOverheadContent,
              }
            : undefined;
      const savedTokens = staged.reduce(
        (sum, item) => sum + item.range.tokens - item.afterTokens,
        0,
      );
      if (savedTokens <= projectedTokens([effectiveAssistantAfter])) {
        ctx.ui.notify(
          "context-manager: skipped fold (no net context savings after assistant turn).",
          "warning",
        );
        return finish();
      }

      const committedNames: string[] = [];
      const batchStart = drafts.length;
      for (const { plan, range, files, disclosure, receiptEdit } of staged) {
        const record: FoldRecord = {
          version: 1,
          opId: plan.opId,
          name: plan.name,
          core: plan.core,
          ...(plan.focus && receiptEdit && {
            focus: plan.focus.refs,
            focusReceipt: {id:receiptEdit.id, fingerprint:fingerprint(receiptEdit.content)},
          }),
          lesson: plan.lesson,
          ...(plan.suspend ? {
            suspend:plan.suspend,
            retained:[...new Set(changes.active.filter(c=>c.action==="pin" && c.taskId===plan.suspend && !usedTargets.has(c.id)).map(c=>c.id))],
          } : {}),
          body: plan.body,
          targetIds: plan.targetIds,
          bodyTargetId:
            shortenedResult?.changed && event.messageEntryId
              ? event.messageEntryId
              : undefined,
          turnCount: plan.turnCount,
          tokens: range.tokens,
          files,
          createdAt: new Date().toISOString(),
        };
        const planDrafts: SessionBoundaryDraft[] = [];
        try {
          const edits = range.resultIds
            ? [...resultEdits(range.resultIds, disclosure, plan.name), ...range.edits ?? []]
            : undefined;
          if (edits) planDrafts.push(makeOperation(branch, projection, plan.opId, "fold", edits, plan.name, state));
          planDrafts.push({
            type: "custom",
            customType: FOLD_ENTRY,
            data: record,
          });
          if (edits) planDrafts.push(...editDrafts(edits));
          else planDrafts.push({
            type: "context_edit",
            targetId: plan.targetIds[0],
            replacement: { content: disclosure },
          });
          for (let i = 1; !edits && i < plan.targetIds.length; i++) {
            planDrafts.push({
              type: "context_edit",
              targetId: plan.targetIds[i],
              replacement: null,
            });
          }
          if (receiptEdit) planDrafts.push(...editDrafts([receiptEdit]));
          // Keep the task manifest in the handoff. Release only after its edits.
          if (plan.suspend) planDrafts.push({
            type: "custom",
            customType: "context-manager.retention",
            data: {
              version: 1,
              opId: `suspend:${plan.opId}`,
              items: plan.targetIds.map(id => ({
                id,
                scope: "task",
                taskId: plan.suspend,
                owner: "agent",
                action: "unpin",
                release: changes.active.find(c => c.id === id && c.taskId === plan.suspend && c.action === "pin")?.opId,
              })),
            },
          });
          drafts.push(...planDrafts);
          committedNames.push(
            `synopsis/${plan.name} (~${Math.max(1, Math.round(range.tokens / 1000))}k)`,
          );
        } catch (err) {
          // A failed journal would otherwise leave the shortened call pointing
          // to a missing synopsis and invalidate the batch savings calculation.
          drafts.length = batchStart;
          ctx.ui.notify(
            `context-manager: skipped fold batch at synopsis/${plan.name}: ${err instanceof Error ? err.message : String(err)}`,
            "warning",
          );
          return finish();
        }
      }

      if (
        event.messageEntryId &&
        shortenedResult?.changed &&
        !assistantDeleted
      ) {
        const editDraft: SessionBoundaryDraft = {
          type: "context_edit",
          targetId: event.messageEntryId,
          replacement: { content: shortenedResult.content as never },
        };
        drafts.push(editDraft);
      }

      ctx.ui.notify(`Proposed folds: ${committedNames.join(", ")}`, "info");
      return finish(usedTargets, fresh);
    } finally {
      retention.clear();
      pendingFolds.clear();
    }
  });

  return {
    clearPendingFolds,
  };
}
