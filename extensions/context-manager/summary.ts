import type { Inventory } from "./recovery.ts";
import {
  compact,
  convertToLlm,
  estimateTokens,
  type ExtensionContext,
  type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import {
  ANCHOR_WIDTHS,
  EFFORT_LEVELS,
  MARK,
  MAX_DIAGNOSTIC_CHARS,
  MIN_HEADROOM,
  NATIVE_SUMMARY_EFFORT,
  NATIVE_SUMMARY_MODEL,
  REASONING_LEVELS,
  SUMMARY_OUTPUT_TOKENS,
  TRIM_CHARS,
} from "./config.ts";
import { collectCompactedFoldFiles, compactedFoldRecords } from "./fold.ts";
import { capSummaryPayload, replay, summaryBudget } from "./replay.ts";
import { USAGE_REMINDER } from "./usage-reminder.ts";
import {
  type CompactStreamFnArg,
  type CompactThinking,
  type CompactUsage,
  type EffortLevel,
  type M,
  type NativePick,
  type Snapshot,
  type Stat,
  fileSection,
  isRecord,
  mergeFiles,
  messageText,
  modelKey,
  strings,
  stripFileSections,
} from "./shared.ts";

// ───────────────────────────── Prompt ─────────────────────────────
// 改提示词只改这一处。fillPrompt 填充两个占位符：`{{retention_boundary}}` 为保留区边界块，
// 有锚点时含锚点原文，无锚点时声明全部内容都要压缩；`{{focus_block}}` 为用户侧重。
// `## Goal` 首标题必须保留，后处理 cleanSummary 靠它截断前言。
// Pi also applies this guidance to split-turn prefixes, which have their own format.
const HANDOFF = `Write for a successor who may not read the originals. Within the material being summarized:
- Preserve the adopted answer, why alternatives were ruled out, and conditions that would change the decision. Later drafts and quoted excerpts are not proof of approval. Where detail is omitted, say what to check, when and with which exact source phrase.
- Apply the latest user corrections over earlier plans or summaries. Quote binding constraints verbatim when wording matters. Record any requirement to keep originals visible and where to retrieve them; a summary is not a substitute.
- Separate completed work from plans. Give the exact stopping point, blockers and next safe step if work remains.
- Report checks actually run, their scope and outcomes, and important gaps (mock vs live, changes since testing). Never infer a cause from a successful retry.
- For pending or interrupted operations, record known IDs, last confirmed effects and how to verify status before retrying. Missing results do not mean nothing happened.
- Use only supplied evidence; never invent facts, identifiers or next steps. Label assumptions and unknowns. Never reconstruct missing, truncated or folded details; keep synopsis names and exact search cues (key identifiers/error strings) so the next agent can retrieve originals via recall_context.`;

const COMPACTION_PROMPT = `[COMPACTION CHECKPOINT — SYSTEM INSTRUCTION, NOT A USER TURN]

Switch to compaction mode. Do not continue the conversation, answer prior questions, call tools, read files, or run commands. Output ONLY the Markdown checkpoint summary (starting directly with \`## Goal\`) and nothing else.

{{retention_boundary}}

{{focus_block}}
${HANDOFF}
Merge prior checkpoints into one current state as of the compaction boundary. Later retained messages take precedence. Preserve exact paths, symbols, commands and key errors needed to resume, not raw logs or long code blocks.
Choose the summary length based on the conversation length, how much information matters for resuming work, and the user's instructions. Any length up to 8,000 tokens is fine; there is no minimum or target. Go beyond 8,000 only when needed to preserve essential context, and stay strictly under 12,000 tokens. Keep decisions and binding constraints in the summary; for important details left out, include precise recall_context search cues rather than copying the full source.

Start with \`## Goal\`. Use the sections below as a default structure; omit any section that has nothing substantive to report (do not write filler or "(none)"), and adjust detail where the task demands it:

## Goal
[User's objective(s) and current scope.]

## Constraints & Preferences
- [Hard constraints, preferences, or boundaries established by the user or codebase]

## Current State & Progress
- **Done**: [Completed changes with exact file paths/symbols and verification status]
- **In Progress**: [Exact stopping point, partial changes, or active task]
- **Blocked / Open**: [Blockers, open questions, or items awaiting user decision]

## Key Decisions & Ruled-Out Paths
- **[Decision or Failed Attempt]**: [Rationale, trade-off, or observed failure and known cause, if established]

## Verification
- [Commands/tests run and exact outcomes (include key errors or minimal repro); explicitly note what remains unverified]

## Next Steps
1. [Only remaining steps within the agreed scope]

## Critical Context
- [Exact identifiers, schemas, env/runtime quirks, folded \`synopsis/<name>\` pointers, or \`recall_context\` search cues for omitted details]`;

/** No anchor means nothing is retained verbatim, so the boundary note must not claim a retained region. */
function boundaryBlock(anchor: string | undefined): string {
  if (!anchor)
    return "**Compaction boundary**: The entire conversation above is the compaction region. Nothing is retained verbatim; summarize all of it.";
  return `**Compaction boundary**: The message starting with the excerpt below, and everything after it, is the **retained region** and will be kept verbatim. Everything before it is the **compaction region** and will be replaced by your summary. Summarize the compaction region ONLY—do not restate content from the retained region.

>>> ${anchor}`;
}

function compactedFoldNote(
  branchEntries: SessionBeforeCompactEvent["branchEntries"],
  firstKeptEntryId: string | null | undefined,
): string {
  const compactedFolds = compactedFoldRecords(branchEntries, firstKeptEntryId);
  const foldedFiles = collectCompactedFoldFiles(branchEntries, firstKeptEntryId);
  const prevCompaction = [...branchEntries]
    .reverse()
    .find((e) => e.type === "compaction");
  const prevUnverified =
    prevCompaction?.type === "compaction" && isRecord(prevCompaction.details)
      ? strings(prevCompaction.details.unverifiedFiles)
      : [];
  const unverified = [
    ...new Set([...prevUnverified, ...(foldedFiles.unverifiedFiles ?? [])]),
  ].sort();
  const notes: string[] = [];
  if (compactedFolds.length) {
    notes.push(
      `Preserve these folded context synopses (${compactedFolds.map((f) => `synopsis/${f.name}`).join(", ")}) with outcomes only where supported.`,
    );
  }
  if (unverified.length) {
    notes.push(
      `Unverified write paths from prior/folded turns (must check actual state before retrying): ${unverified.join(", ")}.`,
    );
  }
  return notes.join("\n");
}

export function fillPrompt(
  anchor: string | undefined,
  focus: string,
  extraGuidance = "",
): string {
  const focusBlock = [
    focus ? `**Additional focus requested by the user:** ${focus}` : "",
    extraGuidance.trim(),
  ]
    .filter(Boolean)
    .join("\n\n");
  // Replacer functions: anchors are user text and may contain `$&` etc.
  return COMPACTION_PROMPT.replace(
    /{{(?:retention_boundary|focus_block)}}/g,
    (placeholder) =>
      placeholder === "{{retention_boundary}}"
        ? boundaryBlock(anchor)
        : focusBlock,
  );
}

const GOAL_HEADING = /^(?:#{1,3}[ \t]*Goal\b|\*\*[ \t]*Goal[ \t]*\*\*)/im;

/** Drop any preamble and code fence; the summary must start at `Goal` and carry real body text. */
export function cleanSummary(raw: string): string | undefined {
  const m = GOAL_HEADING.exec(raw);
  if (!m) return undefined;
  let openFence: { char: string; len: number } | undefined;
  for (const line of raw.slice(0, m.index).split(/\r?\n/)) {
    if (!openFence) {
      const fm = /^[ \t]*(`{3,}|~{3,})/.exec(line);
      if (fm) openFence = { char: fm[1][0], len: fm[1].length };
    } else {
      const closeLine = new RegExp(
        `^[ \\t]*${openFence.char}{${openFence.len},}[ \\t]*$`,
      );
      if (closeLine.test(line)) openFence = undefined;
    }
  }
  let text = raw.slice(m.index).trim();
  if (openFence) {
    const closeRe = new RegExp(
      `\\r?\\n[ \\t]*${openFence.char}{${openFence.len},}[ \\t]*$`,
    );
    text = text.replace(closeRe, "").trim();
  }
  if (!text) return undefined;
  const lines = text.split(/\r?\n/);
  const sameLineTail = lines[0]
    .slice(m[0].length)
    .replace(/^[ \t]*[:：\-—–]+[ \t]*/, "")
    .trim();
  if (/[\p{L}\p{N}\p{S}]/u.test(sameLineTail)) return text;
  const hasBody = lines
    .slice(1)
    .some(
      (line) =>
        !/^\s*(?:#{1,6}(?:\s|$)|\*\*.+\*\*\s*$|(?:`{3,}|~{3,}))/.test(line) &&
        /[\p{L}\p{N}\p{S}]/u.test(line.trim()),
    );
  return hasBody ? text : undefined;
}

// ───────────────────────── Args, Model & Effort Resolution ─────────────────────────

/**
 * Mirror of pi's `getSupportedThinkingLevels` (bundle-only, not exported). An unrecognised
 * level is clamped to `off`, which silently disables thinking, so `--effort` is validated
 * against this instead of being passed through.
 */
export function supportedEfforts(
  model: Pick<M, "reasoning" | "thinkingLevelMap">,
): EffortLevel[] {
  if (!model.reasoning) return ["off"];
  return EFFORT_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    return level === "xhigh" || level === "max" ? mapped !== undefined : true;
  });
}

export function parseArgs(text: string): {
  c: boolean;
  nc: boolean;
  codex: boolean;
  model?: string;
  effort?: string;
  focus: string;
} {
  const out: {
    c: boolean;
    nc: boolean;
    codex: boolean;
    model?: string;
    effort?: string;
    focus: string;
  } = { c: false, nc: false, codex: false, focus: "" };
  let rest = text.trim();
  for (;;) {
    let m: RegExpExecArray | null;
    if ((m = /^(?:-nc|--not-cached)(?:\s+|$)/.exec(rest))) out.nc = true;
    else if ((m = /^(?:-c|--cached)(?:\s+|$)/.exec(rest))) out.c = true;
    else if ((m = /^(?:-codex|--codex)(?:\s+|$)/.exec(rest))) out.codex = true;
    else if (
      (m = /^(?:-m|--model)\s+(?:"([^"]*)"|'([^']*)'|([^\s"']+))(?:\s+|$)/.exec(
        rest,
      ))
    )
      out.model = m[1] ?? m[2] ?? m[3] ?? undefined;
    else if (
      (m =
        /^(?:-e|--effort)\s+(?:"([^"]*)"|'([^']*)'|([^\s"']+))(?:\s+|$)/.exec(
          rest,
        ))
    )
      out.effort = m[1] ?? m[2] ?? m[3] ?? undefined;
    else break;
    rest = rest.slice(m[0].length);
  }
  out.focus = rest;
  return out;
}

/** Scoring follows @gotgenes/pi-subagents model-resolver; ties between distinct models are an error. */
export function resolveModel(input: string, all: M[]): M | string {
  const query = input.trim().toLowerCase();
  const formatCandidates = (models: M[]) =>
    models
      .map((model) => `  ${modelKey(model)}`)
      .sort()
      .join("\n");
  if (!query)
    return `Model not found: "${input}". Available models:\n${formatCandidates(all)}`;
  const exact = all.find((m) => modelKey(m).toLowerCase() === query);
  if (exact) return exact;
  const parts = query.split(/[\s\-/]+/).filter(Boolean);
  let best = 0;
  let hits: M[] = [];
  for (const model of all) {
    const id = model.id.toLowerCase();
    const name = (model.name ?? "").toLowerCase();
    const full = modelKey(model).toLowerCase();
    let score = 0;
    if (id === query) score = 100;
    else if (id.includes(query))
      score = 60 + (query.length / id.length) * 30;
    else if (full.includes(query))
      score = 60 + (query.length / full.length) * 30;
    else if (name.includes(query))
      score = 40 + (query.length / name.length) * 20;
    else if (
      parts.length > 0 &&
      parts.every(
        (part) =>
          id.includes(part) ||
          name.includes(part) ||
          model.provider.toLowerCase().includes(part),
      )
    )
      score = 20;
    if (score > best) [best, hits] = [score, [model]];
    else if (score === best && score > 0) hits.push(model);
  }
  if (best >= 20 && hits.length === 1) return hits[0];
  if (best >= 20)
    return `Ambiguous model "${input}". Candidates:\n${formatCandidates(hits)}`;
  return `Model not found: "${input}". Available models:\n${formatCandidates(all)}`;
}

/**
 * Resolve the configured native summary model and effort once at session start.
 * A typo must surface as a notification, not as a silent fallback on the first compaction.
 */
export function resolveNativeChoice(ctx: ExtensionContext): NativePick | null {
  if (!NATIVE_SUMMARY_MODEL && !NATIVE_SUMMARY_EFFORT) return null;
  let model: M | undefined;
  if (NATIVE_SUMMARY_MODEL) {
    const found = resolveModel(
      NATIVE_SUMMARY_MODEL,
      ctx.modelRegistry.getAvailable(),
    );
    if (typeof found === "string")
      ctx.ui.notify(`context-manager: ${found}`, "error");
    else model = found;
  }
  // Caching the model that happens to be active at session start would pin summaries to
  // the wrong model after a `/model` switch, so an unset constant stays undefined.
  const probe = model ?? ctx.model;
  let effort: CompactThinking;
  if (NATIVE_SUMMARY_EFFORT) {
    const wanted = EFFORT_LEVELS.find((name) => name === NATIVE_SUMMARY_EFFORT);
    if (!wanted)
      ctx.ui.notify(
        `context-manager: NATIVE_SUMMARY_EFFORT "${NATIVE_SUMMARY_EFFORT}" is not a thinking level. Valid: ${EFFORT_LEVELS.join(", ")}.`,
        "error",
      );
    else if (!probe)
      ctx.ui.notify(
        "context-manager: no active model to check the summary config against.",
        "error",
      );
    else if (!supportedEfforts(probe).includes(wanted))
      ctx.ui.notify(
        `context-manager: ${modelKey(probe)} does not support ${wanted}. Valid there: ${supportedEfforts(probe).join(", ")}.`,
        "error",
      );
    else effort = wanted;
  }
  return { model, effort };
}

// ───────────────────────── Retention Anchor Picking ─────────────────────────

/** Anchor fallback for a message with no text: every tool call with its first string argument. */
function toolLines(message: unknown): string[] {
  if (!isRecord(message) || !Array.isArray(message.content)) return [];
  return message.content.flatMap((block) => {
    if (
      !isRecord(block) ||
      (block.type !== "toolCall" && block.type !== "tool_use")
    )
      return [];
    const name = String(block.name ?? "");
    const args = isRecord(block.arguments)
      ? block.arguments
      : isRecord(block.input)
        ? block.input
        : {};
    const target = Object.values(args).find((v) => typeof v === "string" && v);
    return [target ? `${name} ${target}` : name];
  });
}

function occursOnce(text: string, needle: string): boolean {
  const first = text.indexOf(needle);
  return first >= 0 && text.indexOf(needle, first + 1) < 0;
}

/** Verbatim excerpt of the first retained message; lengthened until it is unique in the context. */
export function pickAnchor(
  first: unknown,
  messages: unknown[],
): string | undefined {
  const text = messageText(first);
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const rawLines = text.split(newline);
  const firstNonEmpty = rawLines.findIndex((segment) => segment.trim() !== "");
  const tools = toolLines(first);
  const corpus = messages
    .flatMap((message) => [messageText(message), ...toolLines(message)])
    .join("\n\u0000\n");

  if (firstNonEmpty >= 0) {
    const firstTrimmed = rawLines[firstNonEmpty].trim();
    for (const width of [...ANCHOR_WIDTHS, firstTrimmed.length]) {
      const candidate = firstTrimmed.slice(0, width).replace(/[\uD800-\uDBFF]$/, "");
      if (text.includes(candidate) && occursOnce(corpus, candidate))
        return candidate;
      if (candidate.length === firstTrimmed.length) break;
    }
    // Grow using raw lines from the first non-empty line so intermediate blank lines/indentation stay verbatim.
    let excerpt = rawLines[firstNonEmpty].trimStart();
    for (let i = firstNonEmpty + 1; i < rawLines.length; i++) {
      excerpt = `${excerpt}${newline}${rawLines[i]}`;
      const candidate = excerpt.trimEnd();
      if (
        candidate &&
        text.includes(candidate) &&
        occursOnce(corpus, candidate)
      )
        return candidate;
    }
  }

  for (const tool of tools) {
    if (tool && occursOnce(corpus, tool)) return tool;
  }
  return undefined;
}

// ───────────────────────── Append & Native Compaction Execution ─────────────────────────

/** Append-style summary; a string result is the reason it failed. */
export async function appendSummary(
  ctx: ExtensionContext,
  event: SessionBeforeCompactEvent,
  snap: Snapshot,
  model: M,
  focus: string,
  effort: string | undefined,
  takeParams: boolean,
): Promise<
  | string
  | { text: string; usage: CompactUsage; ratio: number; outputTokens: number }
> {
  const proj = ctx.sessionManager.buildSessionProjection();
  const retainedIndex = proj.entries.findIndex(
    (e) => e.sourceEntry.id === event.preparation.firstKeptEntryId,
  );
  if (retainedIndex < 0 && event.preparation.firstKeptEntryId)
    return "no-retention-anchor";
  const firstRetained =
    retainedIndex < 0
      ? undefined
      : proj.entries
          .slice(retainedIndex)
          .flatMap((entry) => entry.messages)
          .find((message) => message.role !== "system");
  const anchor = pickAnchor(firstRetained, proj.messages);
  // A missing boundary must not turn retained content into summarized content.
  if (firstRetained && !anchor) return "no-retention-anchor";
  const prompt = fillPrompt(
    anchor,
    focus,
    compactedFoldNote(event.branchEntries, event.preparation.firstKeptEntryId),
  );
  const outputTokens = summaryBudget(
    model,
    event.preparation.tokensBefore +
      estimateTokens({
        role: "user",
        content: prompt,
        timestamp: 0,
      }),
  );
  if (outputTokens < MIN_HEADROOM) return "headroom";
  const messages = [
    ...convertToLlm(proj.messages),
    {
      role: "user" as const,
      content: [{ type: "text" as const, text: prompt }],
      timestamp: Date.now(),
    },
  ];
  // Narrowed by lookup instead of a cast: an unexpected value means "no reasoning", not a
  // silently mangled request.
  const level = REASONING_LEVELS.find(
    (candidate) => candidate === (effort ?? ctx.thinkingLevel),
  );
  const msg = await ctx.modelRegistry
    .streamSimple(
      model,
      { messages },
      {
        sessionId: ctx.sessionManager.getSessionId(),
        cacheRetention:
          process.env.PI_CACHE_RETENTION === "long" ? "long" : "short",
        reasoning: level,
        maxTokens: outputTokens,
        signal: event.signal,
        onPayload: (p: unknown) =>
          capSummaryPayload(
            replay(snap.payload, p, takeParams, model.api),
            outputTokens,
          ),
      },
    )
    .result();
  if (msg.stopReason === "error") {
    const text = msg.errorMessage ?? "";
    const at = text.indexOf(MARK);
    return at >= 0
      ? `prefix: ${text
          .slice(at + MARK.length)
          .trim()
          .slice(0, MAX_DIAGNOSTIC_CHARS)}`
      : "request-failed";
  }
  if (msg.stopReason !== "stop") return `stop=${msg.stopReason}`;
  if (msg.content.some((b) => b.type === "toolCall")) return "tool-call";
  const text = cleanSummary(
    msg.content.map((b) => (b.type === "text" ? b.text : "")).join(""),
  );
  if (!text) return "no-goal-heading";
  const u = msg.usage;
  const total = u.input + u.cacheRead + u.cacheWrite;
  return {
    text,
    usage: u,
    outputTokens,
    ratio: total ? u.cacheRead / total : 0,
  };
}

const clip = (text: string): string => {
  if (text.length <= TRIM_CHARS) return text;
  const head = text.slice(0, TRIM_CHARS).replace(/[\uD800-\uDBFF]$/, "");
  return `${head}\n[... ${text.length - head.length} more characters truncated]`;
};

const clipArg = (value: unknown): unknown => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text !== undefined && text.length > TRIM_CHARS ? clip(text) : value;
};

/** Shortens long tool results, bash output and tool-call arguments; user and assistant text stay. */
export function trimMessages<T>(messages: T[]): T[] {
  return messages.map((message) => {
    if (!isRecord(message)) return message;
    if (message.role === "bashExecution" && typeof message.output === "string")
      return { ...message, output: clip(message.output) } as T;
    if (!Array.isArray(message.content)) return message;
    if (message.role === "toolResult")
      return {
        ...message,
        content: message.content.map((block) =>
          isRecord(block) && typeof block.text === "string"
            ? { ...block, text: clip(block.text) }
            : block,
        ),
      } as T;
    if (message.role === "assistant")
      return {
        ...message,
        content: message.content.map((block) =>
          isRecord(block) &&
          block.type === "toolCall" &&
          isRecord(block.arguments)
            ? {
                ...block,
                arguments: Object.fromEntries(
                  Object.entries(block.arguments).map(([k, v]) => [
                    k,
                    clipArg(v),
                  ]),
                ),
              }
            : block,
        ),
      } as T;
    return message;
  });
}

function repairReminderSplit(p: SessionBeforeCompactEvent["preparation"]) {
  const first = p.turnPrefixMessages[0];
  if (!p.isSplitTurn || first?.role !== "custom" || first.customType !== USAGE_REMINDER)
    return p;

  // Pi 1.12 treats custom messages as turn starts and serializes them as users.
  // Restore its last non-reminder turn start using only the prepared projection.
  const history = p.messagesToSummarize.filter(
    m => m.role !== "custom" || m.customType !== USAGE_REMINDER,
  );
  const start = history.findLastIndex(m =>
    m.role === "user" || m.role === "bashExecution" || m.role === "custom" ||
    m.role === "branchSummary" || m.role === "compactionSummary",
  );
  const rest = p.turnPrefixMessages.slice(1);
  // A prior compaction may have retained only the middle of the turn.
  if (start < 0)
    return { ...p, isSplitTurn: false, messagesToSummarize: history.concat(rest), turnPrefixMessages: [] };
  return {
    ...p,
    messagesToSummarize: history.slice(0, start),
    turnPrefixMessages: history.slice(start).concat(rest),
  };
}

/**
 * `-nc` and every failed append end here. Attempt 1 uses the configured summary model with pi's
 * default serialization. Attempt 2 uses the session's own model and level with long tool output
 * cut. If both fail the compaction is cancelled: pi's built-in path sends the same `compact()`
 * request, so handing over would only repeat the failure.
 */
export async function nativeCompact(
  ctx: ExtensionContext,
  event: SessionBeforeCompactEvent,
  pick: { model: M; effort: CompactThinking | undefined },
  cur: M,
  focus: string,
  stat: Stat,
  recovery: Inventory,
) {
  const foldPointerNote = compactedFoldNote(
    event.branchEntries,
    event.preparation.firstKeptEntryId,
  );
  const nativeFocus = [focus.trim(), foldPointerNote, HANDOFF]
    .filter(Boolean)
    .join("\n\n");
  const prepared = repairReminderSplit(event.preparation);
  const attempts = [
    { ...pick, trim: false },
    { model: cur, effort: undefined, trim: true },
  ];
  let failure = "";
  for (const attempt of attempts) {
    if (event.signal.aborted) break;
    const requestedEffort = attempt.effort ?? ctx.thinkingLevel;
    const effectiveEffort =
      requestedEffort !== undefined &&
      supportedEfforts(attempt.model).includes(requestedEffort)
        ? requestedEffort
        : "off";
    // The stat line reports what compact() is actually called with.
    stat.model = modelKey(attempt.model);
    stat.cw = attempt.model.contextWindow;
    stat.thinking = String(effectiveEffort);
    stat.outputBudget = Math.min(
      SUMMARY_OUTPUT_TOKENS,
      attempt.model.maxTokens,
    );
    try {
      const preparation = attempt.trim
        ? {
            ...prepared,
            messagesToSummarize: trimMessages(prepared.messagesToSummarize),
            turnPrefixMessages: trimMessages(prepared.turnPrefixMessages),
          }
        : prepared;
      const r = await compact(
        preparation,
        attempt.model,
        undefined,
        undefined,
        nativeFocus,
        event.signal,
        effectiveEffort,
        // Let registry resolve auth at request time; passing an OAuth token as apiKey changes its auth mode.
        (
          m: CompactStreamFnArg<0>,
          c: CompactStreamFnArg<1>,
          o: CompactStreamFnArg<2>,
        ) => {
          const stream = ctx.modelRegistry.streamSimple(m, c, {
            ...o,
            maxTokens: Math.min(
              SUMMARY_OUTPUT_TOKENS,
              m.maxTokens,
              o?.maxTokens ?? Infinity,
            ),
            onPayload: async (payload, model) =>
              capSummaryPayload(
                (await o?.onPayload?.(payload, model)) ?? payload,
                Math.min(SUMMARY_OUTPUT_TOKENS, m.maxTokens),
              ),
          });
          // Check each result before split-turn
          // headings or appended file lists can mask an empty response.
          const result = stream.result.bind(stream);
          stream.result = async () => {
            const msg = await result();
            if (msg.stopReason === "aborted" || msg.stopReason === "toolUse")
              throw new Error(`Incomplete summary: ${msg.stopReason}`);
            if (msg.stopReason === "stop" && !messageText(msg).trim())
              throw new Error("Empty summary");
            return msg;
          };
          return stream;
        },
        undefined,
        undefined,
        undefined,
        ctx.sessionManager.getSessionId(),
      );
      // Our entries are fromHook, so pi will not carry earlier lists forward: merge them here.
      const prev = [...event.branchEntries]
        .reverse()
        .find((e) => e.type === "compaction");
      const d = isRecord(r.details) ? r.details : {};
      const nativeFiles = {
        readFiles: strings(d.readFiles),
        modifiedFiles: strings(d.modifiedFiles),
      };
      const folded = collectCompactedFoldFiles(
        event.branchEntries,
        event.preparation.firstKeptEntryId,
      );
      const files = mergeFiles(
        prev?.type === "compaction" ? prev.details : undefined,
        [...nativeFiles.readFiles, ...folded.readFiles],
        [...nativeFiles.modifiedFiles, ...folded.modifiedFiles],
        folded.unverifiedFiles,
      );
      if (attempt.trim) stat.tag = `${stat.tag}|trimmed`;
      return {
        compaction: {
          ...r,
          summary: stripFileSections(r.summary, nativeFiles) + fileSection(files),
          details: { ...files, recovery },
        },
      };
    } catch (error) {
      failure =
        error instanceof Error ? error.message.slice(0, 200) : "unknown";
    }
  }
  stat.tag = `${stat.tag}|failed`;
  stat.error = failure || "aborted";
  if (!event.signal.aborted)
    ctx.ui.notify(
      `context-manager: native compaction failed (${failure}). Compaction cancelled.`,
      "error",
    );
  return { cancel: true as const };
}
