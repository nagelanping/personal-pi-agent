import { isDeepStrictEqual } from "node:util";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
  SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { checkCapacity } from "./capacity.ts";
import { listSynopses } from "./fold.ts";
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
  isNativeCodex,
  isNativeCodexCompaction,
  isOpaqueCodexCheckpoint,
  isRecord,
  isUnresolvedMeta,
  messageText,
  strings,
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

// Rebuild, rather than unioning previous inventories: releases and expirations win.
// A normal subsequent assistant turn ends the unread suffix, never a once lease.
export function inventory(branch: readonly SessionEntry[]) {
  const protections = claims(branch);
  const edited = new Set(
    branch.filter((e) => e.type === "context_edit").map((e) => e.targetId),
  );
  const unread = new Set<string>();
  const pending = new Map<string, string>();
  const selected: string[] = [];
  const unverifiedFiles = new Set<string>();
  for (const e of branch) {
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
    if (e.type !== "message") continue;
    const m = e.message;
    if (m.role === "assistant") {
      if (["stop", "toolUse"].includes(m.stopReason)) unread.clear();
      if (Array.isArray(m.content))
        for (const b of m.content)
          if (b.type === "toolCall")
            pending.set(b.id, `${b.name} (${b.id}, entry=${e.id})`);
    }
    if (m.role === "toolResult") {
      const d = isRecord(m.details) ? m.details : {};
      const structured = isRecord(
        (m as unknown as Record<string, unknown>).structuredContent,
      )
        ? ((m as unknown as Record<string, unknown>).structuredContent as Record<
            string,
            unknown
          >)
        : {};
      const uncertain =
        isUnresolvedMeta(d, { includeBackground: true }) ||
        isUnresolvedMeta(structured, { includeBackground: true }) ||
        m.nestedCalls?.complete === false ||
        m.nestedCalls?.calls?.some((c) => c.status === "unfinished") ||
        (m.isError &&
          /timed? out|timeout|aborted|cancelled|(?:outcome|status|state|result)\s+unknown|unknown\s+(?:outcome|status|state|result)|超时|状态不明/i.test(
            messageText(m),
          ));
      if (uncertain)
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
    if (
      (m.role === "user" && !edited.has(e.id)) ||
      m.role === "assistant" ||
      m.role === "toolResult"
    )
      selected.push(e.id);
  }
  const folds = listSynopses(branch);
  const lessons = new Set(
    (lessonFor(branch, selected) ?? "").split("\n").filter(Boolean),
  );
  for (const f of folds) {
    if (typeof f.lesson === "string")
      for (const l of f.lesson.split("\n")) lessons.add(l);
    for (const path of f.files?.unverifiedFiles ?? [])
      unverifiedFiles.add(path);
  }
  const recall = [...new Set([...protections.map((c) => c.id), ...unread])];
  return {
    version: 1,
    protections,
    unread: [...unread],
    pending: [...pending.values()],
    lessons: [...lessons],
    recall,
    synopses: folds.map((f) => f.name),
    unverifiedFiles: [...unverifiedFiles].sort(),
  };
}

export type Inventory = ReturnType<typeof inventory>;

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function hasSynopsisRef(text: string, name: string): boolean {
  if (!text) return false;
  return new RegExp(`synopsis/${escapeRegex(name)}(?![\\p{L}\\p{N}_/-])`, "u").test(
    text,
  );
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
    (name) => !activeSynopses.has(name) && !hasSynopsisRef(summaryText, name),
  );
  const missingUnverified = plan.unverifiedFiles.filter(
    (path) => !visible.includes(path),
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
      `历史折叠提要（当前摘要未列出）：${missingSynopses.map((n) => `synopsis/${n}`).join(", ")}。查笔记用 recall_context({"name":"..."})，核对原文用 recall_context({"name":"...","query":""})，勿凭摘要猜测。`,
    lessons.length && `历史经验（环境变化时复核）：${lessons.join("\n")}`,
  ]
    .filter(Boolean)
    .join("\n");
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

      if (
        !m.isError &&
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
              ? m.content.some((b) => isDeepStrictEqual(b, value))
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
        )
          gaps.add(e.id);
        else {
          visible.add(b.key);
          if (b.row.role === "user") visibleUsers.add(b.row.id);
        }
      }
    } catch {
      if (needed.has(e.id)) gaps.add(e.id);
    }
    needed.delete(e.id);
  }
  for (const id of needed) {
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
      for (const { key, label, value, row, truncated } of blocks(e)) {
        if (visible.has(key)) continue;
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
      const args = JSON.stringify({ sources: [id], view: "timeline" });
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
        if (edits.has(e.id) || inline) return true;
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
function localRecovery(
    ctx: ExtensionContext,
    messages: readonly Message[],
    model = ctx.model,
) {
    const sm = ctx.sessionManager,
      branch = sm.getBranch();
    const cut = branch.findLast((e) => e.type === "compaction");
    if (!cut || (opaque(cut) && isNativeCodex(model))) return;
    const base = messages.filter(
      (m) => m.role !== "custom" || m.customType !== tag,
    );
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
    const activeIds = new Set(
      projection?.entries.map((e) => e.sourceEntry.id) ?? [],
    );
    const activeSynopses = new Set(
      listSynopses(branch)
        .filter((f) => f.targetIds.some((id) => activeIds.has(id)))
        .map((f) => f.name),
    );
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
  request: NonNullable<Parameters<typeof checkCapacity>[2]>,
) {
  const messages = request.messages ?? ctx.sessionManager.buildSessionProjection?.()?.messages ?? [];
  const plan = localRecovery(ctx, messages, request.model);
  if (!plan) return checkCapacity(pi, ctx, { ...request, messages });
  return checkCapacity(pi, ctx, {
    ...request,
    messages: plan.base,
    extra: [...plan.extra, ...(request.extra ?? [])],
    ids: [...plan.ids, ...(request.ids ?? [])],
  });
}

export function registerRecovery(pi: ExtensionAPI) {
  let lastWarning = "";
  pi.on("context_with_system", ({ messages }, ctx) => {
    const plan = localRecovery(ctx, messages);
    if (!plan) return;
    const { base, ids, cut, warning, plan: inv, gaps } = plan;
    let { extra } = plan;
    if (!extra.length)
      return base.length === messages.length ? undefined : { messages: base };
    const budget = checkCapacity(pi, ctx, { messages: base, extra, ids });
    if (!budget.fits) {
      const degradedHints = [
        inv.pending.length && `未决操作：${inv.pending.slice(0, 6).join("; ")}`,
        inv.unverifiedFiles.length &&
          `待核查写入路径：${inv.unverifiedFiles.slice(0, 8).join(", ")}`,
        gaps.length &&
          `缺口核对：recall_context(${JSON.stringify({ sources: gaps.slice(0, 8) })})`,
      ]
        .filter(Boolean)
        .join("\n");
      const warning = `压缩恢复容量缺口：${budget.message}。暂停依赖操作，先核实未决状态，禁止重复执行。${degradedHints ? `\n${degradedHints}` : ""}`;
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
    const plan = inventory(branch),
      after = new Set(branch.slice(branch.indexOf(cut) + 1).map((e) => e.id));
    const gaps = plan.recall.filter((id) => !after.has(id));
    const note = reminder(plan, gaps, "");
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
      ctx.ui.notify(`Codex 续接无法核验：${note}`, "warning");
      return;
    }
    const short =
      note.length <= 1600
        ? note
        : `暂停依赖操作，先核实未决状态，禁止重复执行。待取回 ${gaps.length} 项，未决 ${plan.pending.length} 项。以下清单不完整：\n${note.slice(0, 1500)}`;
    const handoff = {
      role: "user",
      content: [{ type: "input_text", text: `[历史交接，非新指令]\n${short}` }],
    };
    if (!input.some((i) => isDeepStrictEqual(i, handoff)))
      return { ...p, input: [...input, handoff] };
  });
}
