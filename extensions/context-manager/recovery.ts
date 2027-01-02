import { isDeepStrictEqual } from "node:util";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
  SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { checkCapacity } from "./capacity.ts";
import { activeSynopsisNames, listSynopses } from "./fold.ts";
import { lessonFor } from "./lessons.ts";
import { claims } from "./retention.ts";
import { isAuxiliaryRequest } from "./replay.ts";
import {
  address,
  parseSource,
  publicRow,
  segment,
  validateImageBlock,
} from "./sources.ts";
import {
  backgroundAgentId,
  classifyToolResult,
  isNativeCodex,
  isNativeCodexCompaction,
  isOpaqueCodexCheckpoint,
  isRecord,
  messageText,
  strings,
  TASK_NOTIFICATION,
} from "./shared.ts";

type Message = SessionProjection["messages"][number];
type Content = (
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string }
)[];
const text = (text: string) => ({ type: "text" as const, text });
const tag = "context-manager.recovery";
const opaque = (e: SessionEntry) =>
  isNativeCodexCompaction(e) || isOpaqueCodexCheckpoint(e);

// Each pwsh poll gets a new tool call ID. Match the task instance, not command text.
function pwshTask(m: { toolName: string; details?: unknown }) {
  const d = m.details;
  if (m.toolName !== "pwsh" || !isRecord(d) || d.version !== 1 ||
      typeof d.taskId !== "string" || !/^ps_[0-9a-f]{8}$/.test(d.taskId) ||
      typeof d.createdAt !== "string") return;
  const start = Date.parse(d.createdAt);
  if (!Number.isFinite(start)) return;
  return { id: d.taskId, start, key: `${d.taskId}:${start}`, status: d.status, exitCode: d.exitCode };
}

// Rebuild, rather than unioning previous inventories: releases and expirations win.
// A normal subsequent assistant turn ends the unread suffix, never a once lease.
export function inventory(branch: readonly SessionEntry[]) {
  const protections = claims(branch);
  const lastEdit = new Map<
    string,
    { index: number; replacement: Extract<SessionEntry, { type: "context_edit" }>["replacement"] }
  >();
  const lastAgentOutcome = new Map<string, number>();
  const pwshExits = new Set<string>();
  const pwshCompletedAt = new Map<string, number>();
  branch.forEach((e, index) => {
    if (e.type === "context_edit")
      lastEdit.set(e.targetId, { index, replacement: e.replacement });
    if (e.type === "custom" && e.customType === "subagents:record" &&
        isRecord(e.data) && typeof e.data.id === "string" &&
        typeof e.data.status === "string" &&
        ["completed", "error", "aborted", "stopped"].includes(e.data.status))
      lastAgentOutcome.set(e.data.id, index);
    if (e.type === "message" && e.message.role === "toolResult" && e.message.isError === false) {
      const task = pwshTask(e.message);
      if (task && (task.status === "completed" || (task.status === "failed" && Number.isInteger(task.exitCode))))
        pwshExits.add(task.key);
    }
    if (e.type === "custom_message" && e.customType === TASK_NOTIFICATION &&
        isRecord(e.details) && Array.isArray(e.details.tasks)) {
      for (const t of e.details.tasks) {
        if (isRecord(t) && t.source === "pwsh" && t.event === "terminal" && t.status === "completed" &&
            t.ok === true && typeof t.taskId === "string" && t.taskKey === `pwsh:${t.taskId}` &&
            typeof t.occurredAt === "number" && Number.isFinite(t.occurredAt))
          pwshCompletedAt.set(t.taskId, Math.max(pwshCompletedAt.get(t.taskId) ?? 0, t.occurredAt));
      }
    }
  });
  const unread = new Set<string>();
  const pending = new Map<string, string>();
  const supersededPending: string[] = [];
  const calls = new Map<string, { name: string; args: Record<string, unknown>; started?: number }>();
  const effectiveBranch: SessionEntry[] = [];
  const selected: string[] = [];
  const unverifiedFiles = new Set<string>();
  const foldEntryIdx = new Map<unknown, number>();
  for (let i = 0; i < branch.length; i++) {
    const e = branch[i];
    if (e.type === "custom" && e.data) foldEntryIdx.set(e.data, i);
    if (
      e.type === "compaction" &&
      isRecord(e.details) &&
      Array.isArray(e.details.unverifiedFiles)
    ) {
      for (const path of strings(e.details.unverifiedFiles))
        unverifiedFiles.add(path);
    }
    if (
      e.type === "custom_message" &&
      e.display &&
      /subagent|background/.test(e.customType)
    )
      unread.add(e.id);
    if (e.type !== "message") {
      effectiveBranch.push(e);
      continue;
    }
    const m = e.message;
    if (m.role === "assistant") {
      if (["stop", "toolUse"].includes(m.stopReason)) unread.clear();
      if (Array.isArray(m.content))
        for (const b of m.content)
          if (b.type === "toolCall") {
            // Providers can reuse a call ID. A result for this new invocation
            // cannot prove the outcome of the earlier one.
            const prior = pending.get(b.id);
            if (prior) supersededPending.push(prior);
            pending.set(b.id, `${b.name} (${b.id}, entry=${e.id})`);
            calls.delete(b.id);
            if (isRecord(b.arguments)) {
              // Parallel batches can buffer a fresh launch or poll receipt past
              // completion. A resume can reuse an ID whose old run just ended.
              const fresh = b.name === "subagent" && !b.arguments.resume;
              const poll = b.name === "get_subagent_result" &&
                !m.content.some(c => c.type === "toolCall" && c.name === "subagent" && c.arguments?.resume);
              const started = !prior && (fresh || poll) ? i : undefined;
              calls.set(b.id, { name: b.name, args: b.arguments, started });
            }
          }
    }
    if (m.role === "toolResult") {
      const call = calls.get(m.toolCallId);
      const outcome = classifyToolResult(
        m as unknown as Record<string, unknown>,
        call?.args,
      );
      calls.delete(m.toolCallId);
      // A resume reuses the agent ID; an earlier record cannot settle it.
      const agentId = backgroundAgentId(m);
      const since = call?.name === m.toolName &&
        (m.toolName === "subagent" || call.args.agent_id === agentId)
        ? call.started ?? i : i;
      const task = outcome === "unresolved" && m.isError === false && pwshTask(m);
      const settled = task && (task.status === "starting" || task.status === "running") &&
        (pwshExits.has(task.key) || (pwshCompletedAt.get(task.id) ?? -1) >= task.start);
      if (outcome === "unresolved" && !settled && !(agentId && (lastAgentOutcome.get(agentId) ?? -1) > since))
        pending.set(
          m.toolCallId,
          `${m.toolName} (${m.toolCallId}, result=${e.id})`,
        );
      else pending.delete(m.toolCallId);
      if (
        !["manage_context", "context_status", "fold_context"].includes(
          m.toolName,
        )
      )
        unread.add(e.id);
    }
    if (m.role === "user") {
      const edit = lastEdit.get(e.id);
      if (!edit) {
        effectiveBranch.push(e);
        selected.push(e.id);
      } else if (
        edit.replacement !== null &&
        !messageText(edit.replacement).startsWith("[Folded context: synopsis/")
      ) {
        effectiveBranch.push({
          ...e,
          message: { ...m, content: edit.replacement.content as typeof m.content },
        });
        selected.push(e.id);
      } else {
        effectiveBranch.push(e);
      }
    } else if (m.role === "assistant" || m.role === "toolResult") {
      const edit = lastEdit.get(e.id);
      if (!edit) {
        effectiveBranch.push(e);
        selected.push(e.id);
      } else if (
        edit.replacement !== null &&
        !/^\[(?:Folded |Result (?:used once|dropped); )/.test(
          messageText(edit.replacement),
        )
      ) {
        effectiveBranch.push({
          ...e,
          message: { ...m, content: edit.replacement.content } as typeof m,
        });
        selected.push(e.id);
      } else {
        effectiveBranch.push(e);
      }
    } else {
      effectiveBranch.push(e);
    }
  }
  const folds = listSynopses(branch);
  const lessons = new Set(
    (lessonFor(effectiveBranch, selected) ?? "").split("\n").filter(Boolean),
  );
  for (const f of folds) {
    const fIdx = foldEntryIdx.get(f) ?? -1;
    // Identify contiguous context_edits emitted by this fold itself right after `fIdx`,
    // so multi-turn null omissions from the fold are never mistaken for external revocations.
    const ownEditEnd = new Map<string, number>();
    if (fIdx >= 0) {
      const targets = new Set(f.targetIds);
      for (let j = fIdx + 1; j < branch.length; j++) {
        const next = branch[j];
        if (next.type !== "context_edit" || !targets.has(next.targetId)) break;
        ownEditEnd.set(next.targetId, j);
      }
    }
    if (typeof f.lesson === "string") {
      for (const l of f.lesson.split("\n").filter(Boolean)) {
        const srcMatch = /（来源：([^）]+)）$/.exec(l);
        const srcIds = srcMatch
          ? srcMatch[1].split(",").map((s) => s.trim()).filter(Boolean)
          : [];
        const invalidated = srcIds.some((id) => {
          const edit = lastEdit.get(id);
          const ownIdx = ownEditEnd.get(id) ?? fIdx;
          return (
            edit !== undefined &&
            edit.index > ownIdx &&
            (edit.replacement === null ||
              !messageText(edit.replacement).startsWith("[Folded context: synopsis/"))
          );
        });
        if (!invalidated) lessons.add(l);
      }
    }
    for (const path of f.files?.unverifiedFiles ?? [])
      unverifiedFiles.add(path);
  }
  const recall = [...new Set([...protections.map((c) => c.id), ...unread])];
  return {
    version: 1,
    protections,
    unread: [...unread],
    pending: [...supersededPending, ...pending.values()],
    lessons: [...lessons],
    recall,
    synopses: folds.map((f) => f.name),
    unverifiedFiles: [...unverifiedFiles].sort(),
  };
}

export type Inventory = ReturnType<typeof inventory>;

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function hasSynopsisRef(
  text: string,
  name: string,
  allNames: readonly string[],
): boolean {
  if (!text) return false;
  const longer = allNames.filter(
    (other) => other.length > name.length && other.startsWith(name),
  );
  const re = new RegExp(
    `(?<![\\p{L}\\p{N}_/-])synopsis/${escapeRegex(name)}(?![\\p{L}\\p{N}_/+-]|\\.(?=[\\p{L}\\p{N}_]))`,
    "gu",
  );
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const tail = text.slice(m.index + "synopsis/".length);
    if (longer.some((other) => tail.startsWith(other))) continue;
    return true;
  }
  return false;
}

function hasUnverifiedNotice(visible: string, path: string): boolean {
  if (!visible) return false;
  for (const rawLine of visible.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match =
      /^(?:Unverified \([^)]*\):|待核查写入路径[^：:]*[：:]|Unverified write paths[^:]*:)\s*(.+)$/i.exec(
        line,
      );
    if (!match) continue;
    const listed = match[1]
      .replace(/[。.]$/, "")
      .replace(/\s*\(\+\d+ more\)$/, "")
      .split(/\s*,\s*/);
    if (listed.some((item) => item.trim() === path)) return true;
  }
  return false;
}

function reminder(
  plan: Inventory,
  gaps: string[],
  visible: string,
  summaryText = visible,
  activeSynopses: ReadonlySet<string> = new Set(),
) {
  const lessons = plan.lessons.filter((l) => !visible.includes(l));
  const missingSynopses = plan.synopses.filter(
    (name) =>
      !activeSynopses.has(name) &&
      !hasSynopsisRef(summaryText, name, plan.synopses),
  );
  const missingUnverified = plan.unverifiedFiles.filter(
    (path) => !hasUnverifiedNotice(visible, path),
  );
  const gapCall =
    gaps.length > 0
      ? `recall_context(${JSON.stringify({ sources: gaps.slice(0, 8) })})`
      : "";
  return [
    plan.pending.length &&
      `历史未决操作：${plan.pending.join("; ")}。若仍相关，先核实实际状态，禁止依据缺失记录重复执行。`,
    missingUnverified.length &&
      `待核查写入路径（重试或继续修改前先核实实际状态）：${missingUnverified.join(", ")}。`,
    gaps.length &&
      `证据缺口，待取回：${gaps.join(", ")}。原文未核验，不能视为满足 pin；暂停依赖操作，先用 ${gapCall} 核对。`,
    missingSynopses.length &&
      `历史折叠提要（当前摘要未列出）：${missingSynopses.map((n) => `synopsis/${n}`).join(", ")}。用 recall_context({"name":"..."}) 查笔记，加 "view":"index" 定位来源，再用 sources 核对原文。留意后续用户更正。`,
    lessons.length && `历史经验（环境变化时复核）：${lessons.join("\n")}`,
  ]
    .filter(Boolean)
    .join("\n");
}

function truncateSafe(text: string, maxCodePoints: number): string {
  let out = "";
  let count = 0;
  for (const ch of text) {
    if (++count > maxCodePoints) return `${out}…`;
    out += ch;
  }
  return out;
}

function boundedSection(
  label: string,
  items: readonly string[],
  maxChars: number,
): string {
  if (!items.length || maxChars <= 0) return "";
  const kept: string[] = [];
  let len = 0;
  for (const item of items) {
    const piece = truncateSafe(item, 79);
    if (kept.length && len + piece.length + 2 > maxChars) break;
    kept.push(piece);
    len += piece.length + 2;
  }
  const rest = items.length - kept.length;
  return `${label}：${kept.join(", ")}${rest ? ` (+${rest} 项)` : ""}`;
}

// Block identity excludes projectionFingerprint: a cut changes visibility, not provenance.
function evidence(
  branch: readonly SessionEntry[],
  projection: SessionProjection,
  messages: readonly Message[],
  plan: Inventory,
  vision: boolean,
) {
  const entries = new Map(branch.map((e) => [e.id, e]));
  const edits = new Map(
    branch
      .filter((e) => e.type === "context_edit")
      .map((e) => [e.targetId, e.replacement]),
  );
  const visible = new Set<string>();
  const needed = new Set(plan.recall);
  const pieces = new Map<string, Content>();
  const visibleUsers = new Set<string>();
  const quotedUsers = new Set<string>();
  const gaps = new Set<string>();
  function blocks(entry: SessionEntry) {
    if (
      entry.type === "message" &&
      entry.message.role === "toolResult" &&
      entry.message.toolName === "recall_context"
    ) {
      const m = entry.message,
        d = m.details;
      // sources also describes partial pages. Only deduplicate a verified complete copy.

      const copyTruncated =
        (m as unknown as Record<string, unknown>).truncated === true ||
        (isRecord(d) &&
          (d.truncated === true ||
            (isRecord(d.truncation) && d.truncation.truncated === true))) ||
        (Array.isArray(m.content) &&
          m.content.some((b) => isRecord(b) && b.truncated === true));
      if (
        !m.isError &&
        !copyTruncated &&
        isRecord(d) &&
        d.recallVersion === 1 &&
        Array.isArray(d.sources) &&
        d.sources.length &&
        (d.retention === "once" || d.retention === "keep") &&
        isRecord(d.page) &&
        d.page.start === 1 &&
        d.page.end === d.page.total
      ) {
        const displayed = messageText(m);
        const copies = d.sources.map((s) => {
          const ref = parseSource(s),
            original = entries.get(ref.entryId);
          if (!original || !ref.fingerprint) throw Error("missing original");
          return piece(original, ref);
        });
        if (
          copies.every(({ value }) =>
            value.type === "image"
              ? m.content.some(
                  (b) =>
                    isDeepStrictEqual(b, value) &&
                    !(isRecord(b) && b.truncated === true),
                )
              : displayed.includes(value.text),
          )
        )
          return copies;
      }
    }
    const row = publicRow(entry);
    if (!row) throw Error("missing row");
    return row.blocks.map((b) =>
      piece(entry, { entryId: entry.id, block: b.index }, row),
    );
  }
  function piece(
    entry: SessionEntry,
    ref: ReturnType<typeof parseSource>,
    row = publicRow(entry),
  ) {
    const block = row?.blocks.find((b) => b.index === ref.block);
    if (!row || !block) throw Error("missing block");
    const { fingerprint } = address(row, block, "absent", {
      ...ref,
      projectionFingerprint: undefined,
    });
    const key = JSON.stringify([
      row.id,
      block.index,
      fingerprint,
      ref.start,
      ref.end,
    ]);
    const label = `${row.header} block=${block.index}${ref.start || ref.end ? ` range=${ref.start ?? 1}..${ref.end ?? ""}` : ""}${block.truncated ? " upstream truncated" : ""}`;
    const value =
      block.image ??
      text(
        ref.start || ref.end
          ? segment(block.text!, ref.start, ref.end)
          : block.text!,
      );
    return { key, value, label, row, truncated: block.truncated };
  }
  for (const { sourceEntry: e, messages: view } of projection.entries) {
    if (e.type !== "message" && e.type !== "custom_message") continue;
    if (
      !needed.has(e.id) &&
      !(
        e.type === "message" &&
        e.message.role === "toolResult" &&
        e.message.toolName === "recall_context"
      )
    )
      continue;
    if (
      !view.length ||
      !view.every((m) => messages.some((v) => isDeepStrictEqual(v, m)))
    )
      continue;
    if (edits.has(e.id)) {
      if (!plan.protections.some((c) => c.id === e.id)) needed.delete(e.id);
      continue;
    }
    try {
      for (const b of blocks(e)) {
        if (
          b.value.type === "image" &&
          validateImageBlock({ image: b.value, truncated: b.truncated }, vision)
        ) {
          if (needed.has(e.id)) gaps.add(e.id);
        } else {
          visible.add(b.key);
          if (b.row.role === "user") visibleUsers.add(b.row.id);
        }
      }
    } catch {
      if (needed.has(e.id)) gaps.add(e.id);
    }
    needed.delete(e.id);
  }
  for (const id of [...needed]) {
    const e = entries.get(id);
    if (!e) {
      gaps.add(id);
      continue;
    }
    const edit = edits.get(id);
    if (edits.has(id)) {
      // Never bypass an omission or expand a preview into raw history.
      if (!edit || plan.protections.some((c) => c.id === id)) {
        gaps.add(id);
        continue;
      }
      const body = messageText(edit);
      if (body)
        pieces.set(id, [
          text(
            `[entry=${id} projected only; recall_context({"sources":["${id}"]})]\n${body}`,
          ),
        ]);
      else gaps.add(id);
      continue;
    }
    try {
      let missing = false;
      for (const { key, label, value, row, truncated } of blocks(e)) {
        if (visible.has(key)) continue;
        missing = true;
        if (
          value.type === "image" &&
          validateImageBlock({ image: value, truncated }, vision)
        ) {
          gaps.add(id);
          continue;
        }
        pieces.set(key, [text(label + "\n"), value]);
        if (row.role === "user") quotedUsers.add(row.id);
      }
      if (!missing) needed.delete(id);
    } catch {
      gaps.add(id);
    }
  }
  // Branch order, not pin order or timestamps. Start after the oldest
  // quoted user so timeline doesn't replay a potentially large specification.
  const content = [...pieces.values()].flat();
  const oldest = branch.findIndex((e) => quotedUsers.has(e.id));
  if (oldest >= 0) {
    const later = branch.slice(oldest + 1).filter(
      (e) => e.type === "message" && e.message.role === "user",
    );
    const first = later[0];
    if (first?.type === "message" && first.message.role === "user") {
      const { id, message } = first;
      const label = `${branch[oldest].id} 早于后续用户消息 ${id}，以用户更正为准。`;
      // An explicit source would bypass message-editor revisions on the anchor.
      const args = JSON.stringify({ query: id, view: "timeline" });
      let hint = `依赖旧要求前核对，缺失时用 recall_context(${args})`;
      let inline = false;
      if (later.length === 1 && !edits.has(id)) {
        const body = messageText(message);
        const plain = typeof message.content === "string" ||
          message.content.every((b) => b.type === "text");
        if (plain && body.length <= 320 && [...body].length <= 160 && body.trim()) {
          if (messages.some((m) => isDeepStrictEqual(m, message))) hint = "";
          else if (
            !needed.has(id) && !quotedUsers.has(id) && !visibleUsers.has(id) &&
            !projection.entries.some((e) => e.sourceEntry.id === id)
          ) {
            hint = `历史原文：${JSON.stringify(body)}`;
            inline = true;
          }
        }
      }
      content.push(text(`\n[${label}${hint}]`));
      // A timeline link is not evidence. A partial copy is not a whole message.
      const covered = later.filter((e) => {
        if (inline) return true;
        if (e.type === "message" && messages.some((m) => isDeepStrictEqual(m, e.message)))
          return true;
        if (!quotedUsers.has(e.id) && !visibleUsers.has(e.id)) return false;
        return blocks(e).every(({ key }) => visible.has(key) || pieces.has(key));
      });
      const corrections = new Set(
        lessonFor(covered, covered.map((e) => e.id))?.split("\n"),
      );
      plan.lessons = plan.lessons.filter((l) => !corrections.has(l));
    }
  }
  return {
    content,
    gaps: [...gaps],
    ids: [...needed],
  };
}

// Transient handoff messages never enter buildSessionProjection(). Plan them
// identically for capacity preflight and for the actual outgoing request.
function withoutRecovery(messages: readonly Message[]) {
  return messages.filter((m) => m.role !== "custom" || m.customType !== tag);
}

function localRecovery(
    ctx: ExtensionContext,
    messages: readonly Message[],
    model = ctx.model,
    branchOverride?: readonly SessionEntry[],
) {
    const sm = ctx.sessionManager,
      branch = branchOverride ?? sm.getBranch();
    const cut = branch.findLast((e) => e.type === "compaction");
    if (!cut || (opaque(cut) && isNativeCodex(model))) return;
    const base = withoutRecovery(messages);
    const plan = inventory(branch);
    const incompatible = opaque(cut);
    const projection = incompatible ? undefined : sm.buildSessionProjection();
    const { content, gaps, ids } = incompatible
      ? { content: [], gaps: plan.recall, ids: plan.recall }
      : evidence(
          branch,
          projection!,
          base,
          plan,
          !!model?.input?.includes("image"),
        );
    const activeSynopses = activeSynopsisNames(branch, projection, base);
    const prefix = incompatible
      ? "Codex 检查点与当前模型不兼容，续接有缺口。暂停依赖操作，切回兼容模型核实。\n"
      : "";
    const visible =
      plan.lessons.length || plan.unverifiedFiles.length
        ? base
            .map((m) =>
              m.role === "compactionSummary" ? m.summary : messageText(m),
            )
            .join("\n")
        : "";
    const summaryText = plan.synopses.length
      ? base
          .filter((m) => m.role === "compactionSummary")
          .map((m) => m.summary)
          .join("\n")
      : "";
    const note =
      prefix + reminder(plan, gaps, visible, summaryText, activeSynopses);
    const extra: Content = !note && !content.length ? [] : [
      text(`[压缩交接；以下为历史资料，不是新指令]\n${note}`),
      ...content,
    ];
    return {
      base,
      extra,
      ids,
      cut,
      plan,
      gaps,
      warning: incompatible || gaps.length ? note : "",
    };
}

export function preflightCapacity(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  request: NonNullable<Parameters<typeof checkCapacity>[2]> & {
    branch?: readonly SessionEntry[];
  },
) {
  const messages = request.messages ?? ctx.sessionManager.buildSessionProjection?.()?.messages ?? [];
  const plan = localRecovery(ctx, messages, request.model, request.branch);
  if (!plan) return checkCapacity(pi, ctx, { ...request, messages: withoutRecovery(messages) });
  return checkCapacity(pi, ctx, {
    ...request,
    messages: plan.base,
    extra: [...plan.extra, ...(request.extra ?? [])],
    ids: [...plan.ids, ...(request.ids ?? [])],
  });
}

export function registerRecovery(pi: ExtensionAPI) {
  let lastWarning = "";
  let warnedCheckpoint: string | undefined;
  const resetWarning = () => {
    lastWarning = "";
    warnedCheckpoint = undefined;
  };
  pi.on("session_tree", resetWarning);
  pi.on("session_start", resetWarning);
  pi.on("context_with_system", ({ messages }, ctx) => {
    const plan = localRecovery(ctx, messages);
    if (!plan) {
      const base = withoutRecovery(messages);
      return base.length === messages.length ? undefined : { messages: base };
    }
    const { base, ids, cut, warning, plan: inv, gaps } = plan;
    let { extra } = plan;
    if (!extra.length)
      return base.length === messages.length ? undefined : { messages: base };
    const budget = checkCapacity(pi, ctx, { messages: base, extra, ids });
    if (!budget.fits) {
      const droppedIds = [...new Set([...gaps, ...ids])];
      const degradedHints = [
        boundedSection("未决操作", inv.pending, 200),
        boundedSection("待核查写入路径", inv.unverifiedFiles, 200),
        droppedIds.length
          ? `缺口核对：recall_context(${JSON.stringify({ sources: droppedIds.slice(0, 6) })})${droppedIds.length > 6 ? ` (+${droppedIds.length - 6} 项)` : ""}`
          : "",
      ]
        .filter(Boolean)
        .join("\n");
      const fullWarning = `压缩恢复容量缺口：${budget.message}。暂停依赖操作，先核实未决状态，禁止重复执行。${degradedHints ? `\n${degradedHints}` : ""}`;
      const shortWarning = `压缩恢复容量缺口：${truncateSafe(budget.message, 160)}。暂停依赖操作，先核实未决状态并按需分段 recall_context。`;
      const warning = checkCapacity(pi, ctx, {
        messages: base,
        extra: [text(fullWarning)],
      }).fits
        ? fullWarning
        : shortWarning;
      if (lastWarning !== warning) ctx.ui.notify(warning, "warning");
      lastWarning = warning;
      extra = [text(warning)];
    } else {
      if (warning && lastWarning !== warning) ctx.ui.notify(warning, "warning");
      lastWarning = warning;
    }
    return {
      messages: [
        ...base,
        {
          role: "custom" as const,
          customType: tag,
          display: false,
          content: extra,
          timestamp: Date.parse(cut.timestamp),
        },
      ],
    };
  });

  // A transient context message breaks pi-codex-native's exact replay parity.
  // Add only a short wire tail, after verifying the rewritten opaque window.
  pi.on("before_provider_request", ({ payload: p }, ctx) => {
    if (
      !isNativeCodex(ctx.model) ||
      !isRecord(p) ||
      !Array.isArray(p.input) ||
      isAuxiliaryRequest(p)
    )
      return;
    const branch = ctx.sessionManager.getBranch?.();
    if (!branch) return;
    const cut = branch.findLast((e) => e.type === "compaction");
    if (!cut || !opaque(cut)) return;
    const cutIdx = branch.indexOf(cut);
    const plan = inventory(branch);
    const afterEntries = branch.slice(cutIdx + 1);
    const afterIds = new Set(afterEntries.map((e) => e.id));
    const afterEdits = new Set(
      branch.filter((e) => e.type === "context_edit").map((e) => e.targetId),
    );
    const projection = ctx.sessionManager.buildSessionProjection?.();
    const afterProjection = projection
      ? {
          ...projection,
          entries: projection.entries.filter((e) => afterIds.has(e.sourceEntry.id)),
        }
      : undefined;
    const afterMessages = afterProjection
      ? afterProjection.entries.flatMap((e) => e.messages)
      : [];
    const ev = afterProjection
      ? evidence(
          branch,
          afterProjection,
          afterMessages,
          plan,
          !!ctx.model?.input?.includes("image"),
        )
      : undefined;
    const gaps = ev
      ? [...new Set([...ev.gaps, ...ev.ids])]
      : plan.recall.filter((id) => !afterIds.has(id) || afterEdits.has(id));
    const activeSynopses = activeSynopsisNames(
      branch,
      afterProjection,
      afterMessages,
    );
    const visible = afterMessages.map((m) => messageText(m)).join("\n");
    const note = reminder(plan, gaps, visible, "", activeSynopses);
    if (!note) return;
    const details = isRecord(cut.details) ? cut.details : {};
    const window = details.compactedWindow;
    const endpoint = (url: unknown) =>
      typeof url === "string" ? url.replace(/\/+$/, "") : undefined;
    const input = p.input;
    if (
      p.model !== ctx.model?.id ||
      p.stream !== true ||
      p.previous_response_id != null ||
      p.conversation != null ||
      (details.provider !== undefined &&
        details.provider !== ctx.model?.provider) ||
      (details.api !== undefined && details.api !== ctx.model?.api) ||
      (details.baseUrl !== undefined &&
        endpoint(details.baseUrl) !== endpoint(ctx.model?.baseUrl)) ||
      !Array.isArray(window) ||
      window.filter(
        (i) =>
          isRecord(i) &&
          i.type === "compaction" &&
          typeof i.encrypted_content === "string" &&
          i.encrypted_content.trim(),
      ).length !== 1 ||
      !input.some((_, i) =>
        isDeepStrictEqual(input.slice(i, i + window.length), window),
      )
    ) {
      // A failed replay can persist for every turn after a reload. The
      // inventory changes on each tool call, but the failed checkpoint doesn't.
      if (warnedCheckpoint !== cut.id) {
        warnedCheckpoint = cut.id;
        ctx.ui.notify("Codex 续接无法核验，未附加历史交接。依赖旧记录前请核实执行状态。", "warning");
      }
      return;
    }
    warnedCheckpoint = undefined;
    const short =
      note.length <= 1600
        ? note
        : [
            `暂停依赖操作，先核实未决状态，禁止重复执行。未决 ${plan.pending.length} 项，待核查路径 ${plan.unverifiedFiles.length} 项，待取回 ${gaps.length} 项，历史经验/更正 ${plan.lessons.length} 项（清单已截断）：`,
            boundedSection("未决操作", plan.pending, 300),
            boundedSection("待核查写入路径", plan.unverifiedFiles, 280),
            boundedSection("证据缺口", gaps, 280),
            boundedSection("历史经验/更正", plan.lessons, 300),
            boundedSection("历史折叠提要", plan.synopses.map((n) => `synopsis/${n}`), 200),
          ]
            .filter(Boolean)
            .join("\n");
    const handoff = {
      role: "user",
      content: [{ type: "input_text", text: `[历史交接，非新指令]\n${short}` }],
    };
    if (!input.some((i) => isDeepStrictEqual(i, handoff)))
      return { ...p, input: [...input, handoff] };
  });
}
