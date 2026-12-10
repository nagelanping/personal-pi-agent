/**
 * `/compact` summaries that reuse the KV prefix cache, plus lossless incremental context
 * folding (`context_status`, `fold_context`, `recall_context`) backed by Pi's `context_edit`
 * projection and append-only session history.
 *
 * `/compact [-c|--cached | -nc|--not-cached] [-m|--model <provider/id>] [-e|--effort <level>] [focus text]`
 */
import type * as Pi from "@earendil-works/pi-coding-agent";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionBeforeCompactEvent,
  SessionBoundaryDraft,
  SessionEntry,
  SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// ───────────────────────── 用户配置 ─────────────────────────
// 只影响原生（-nc）摘要。两项都留空时沿用当前会话的模型与档位，行为不变。
// 启动时匹配一次；匹配不到会在界面上报错，并退回当前模型 / 当前档位。
// 这两项是默认值：`/compact --model X` 与 `--effort Y` 优先于配置。

/** 原生（-nc）摘要用哪个模型，写 `provider/id`，例如 `deepseek/deepseek-flash`。
 *  留空沿用当前模型，`/model` 切换后跟着变。原生摘要是全价无缓存请求，
 *  指向便宜模型能省掉这一次。 */
const NATIVE_SUMMARY_MODEL =
  "Local/SC117/Qwen4-35B-A3B-abliterated-Basalt:NVFP4";
/** 原生（-nc）摘要用哪个思考档位，写 `off` / `low` / `medium` / `high` / `xhigh` / `max`。
 *  留空沿用当前档位。 */
const NATIVE_SUMMARY_EFFORT = "high";

// ───────────────────────────── Prompt ─────────────────────────────
// 改提示词只改这一处。fillPrompt 填充两个占位符：`{{retention_boundary}}` 为保留区边界块，
// 有锚点时含锚点原文，无锚点时声明全部内容都要压缩；`{{focus_block}}` 为用户侧重。
// `## Goal` 首标题必须保留，后处理 cleanSummary 靠它截断前言。
const COMPACTION_PROMPT = `[COMPACTION CHECKPOINT — SYSTEM INSTRUCTION, NOT A USER TURN]

Switch to compaction mode. Do not continue the conversation, answer prior questions, call tools, read files, or run commands. Output ONLY the Markdown checkpoint summary (starting directly with \`## Goal\`) and nothing else.

{{retention_boundary}}

{{focus_block}}
Write a self-contained checkpoint summary of the compaction region so your future self can resume seamlessly after compaction.

Guidelines:
- **Merge prior summaries & folded synopses**: If the compaction region already begins with an earlier checkpoint summary, fold it with subsequent progress into one unified current-state summary—preserve still-valid goals, constraints, and decisions; drop superseded details. If the region contains folded context markers (\`[Folded context: synopsis/...]\`), keep their synopsis names and key outcomes as recall pointers without inventing details that were folded away.
- **High signal, grep-first**: Preserve exact file paths, symbol names, commands, config values, error messages, and invariants. Do not paste long code blocks or raw tool logs that can be re-read from disk; capture intent, reasoning, and state that reading code alone cannot recover.
- **Prevent repeated mistakes**: Explicitly record ruled-out hypotheses, failed attempts (and why they failed), and what is verified vs. unverified.
- **Fidelity**: State only facts present in the compaction region. Distinguish confirmed facts, unverified assumptions, and open questions; never invent paths, commands, or test results.
- **Length**: Scale to information density—typically 1,000–8,000 tokens, strictly under 12,000 tokens.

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
- **[Decision or Failed Attempt]**: [Rationale, trade-off, or why the approach failed]

## Verification
- [Commands/tests run and exact outcomes (include key errors or minimal repro); explicitly note what remains unverified]

## Next Steps
1. [Concrete, ordered entry points to resume work immediately]

## Critical Context
- [Exact identifiers, schemas, env/runtime quirks, or references required to continue]`;

/** No anchor means nothing is retained verbatim, so the boundary note must not claim a retained region. */
function boundaryBlock(anchor: string | undefined): string {
  if (!anchor)
    return "**Compaction boundary**: The entire conversation above is the compaction region. Nothing is retained verbatim; summarize all of it.";
  return `**Compaction boundary**: The message starting with the excerpt below, and everything after it, is the **retained region** and will be kept verbatim. Everything before it is the **compaction region** and will be replaced by your summary. Summarize the compaction region ONLY—do not restate content from the retained region.

>>> ${anchor}`;
}

function fillPrompt(anchor: string | undefined, focus: string): string {
  // Replacer functions: anchors are user text and may contain `$&` etc.
  const focusBlock = focus
    ? `**Additional focus requested by the user:** ${focus}`
    : "";
  return COMPACTION_PROMPT.replace("{{retention_boundary}}", () =>
    boundaryBlock(anchor),
  ).replace("{{focus_block}}", () => focusBlock);
}

// ───────────────────────────── Constants ─────────────────────────────
const PKG = "@earendil-works/pi-coding-agent";
const MARK = "compact-cache:prefix-mismatch";
/** Below 16k, prefer the shorter native input over a likely truncated full-context summary. */
const MIN_HEADROOM = 16_384;
const SAFETY_TOKENS = 4096;
/** Summary-specific budget, independent of the model's general output limit. */
const SUMMARY_OUTPUT_TOKENS = 32_768;
const MAX_DIAGNOSTIC_CHARS = 60;
const ANCHOR_WIDTHS = [100, 160, 240];

/** pi's cache warmer asks for 1 token; openai-responses raises that to 16. */
const WARMUP_MAX_TOKENS = 16;
/** Output caps are request parameters: they never belong to the cache prefix. */
const OUTPUT_LIMIT_KEYS = [
  "max_tokens",
  "max_output_tokens",
  "max_completion_tokens",
] as const;
const MINUTE_MS = 60_000;
const TTL_MARGIN_MS = 5 * MINUTE_MS;
/** pi's config dir. `getAgentDir()` resolves it the same way, including `~`; mirroring that
 *  keeps the snapshots next to pi's own files on Windows, where `HOME` is usually unset. */
const AGENT_DIR = (() => {
  const raw = process.env.PI_CODING_AGENT_DIR;
  if (!raw) return join(homedir(), ".pi", "agent");
  if (raw === "~") return homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\"))
    return join(homedir(), raw.slice(2));
  return raw;
})();
const LOG = join(AGENT_DIR, "compact-cache.log");
const MAX_LOG_BYTES = 64_000;
const HIT_SHARE = 0.75;
const MISS_SHARE = 0.25;
/** pi's full thinking vocabulary; `off` is accepted here but never sent as `reasoning`. */
const EFFORT_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
type EffortLevel = (typeof EFFORT_LEVELS)[number];
/** The subset that is ever sent as `reasoning`; `satisfies` keeps it in sync with the above. */
const REASONING_LEVELS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly Exclude<EffortLevel, "off">[];

/** One JSON line per compaction decision: the only way to see why append was skipped. */
function log(fields: Record<string, unknown>): void {
  try {
    if (existsSync(LOG) && statSync(LOG).size > MAX_LOG_BYTES) {
      // Windows refuses to rename onto an existing file; POSIX would have replaced it.
      try {
        unlinkSync(`${LOG}.old`);
      } catch {
        /* nothing to clear */
      }
      renameSync(LOG, `${LOG}.old`);
    }
    const line = JSON.stringify({
      at: new Date().toISOString(),
      ...fields,
    });
    appendFileSync(LOG, `${line}\n`);
  } catch {
    /* logging must never break compaction */
  }
}

// Snapshots are persisted so a resumed session can still replay. Headers are deliberately NOT
// written, so a snapshot holds the same conversation data as the session jsonl and no
// credentials. Stale files are worthless because the server cache is long gone, so they get pruned.
const SNAP_DIR = join(AGENT_DIR, "compact-cache");
const MAX_SNAP_CHARS = 32 * 1024 * 1024;
const SNAP_KEEP_MS = 7 * 24 * 3600_000;

const snapFile = (key: string): string =>
  join(SNAP_DIR, `${key.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);

function persist(key: string, snap: Snapshot): void {
  try {
    const body = JSON.stringify({
      at: snap.at,
      model: snap.model,
      thinking: snap.thinking,
      payload: snap.payload,
    });
    if (body.length > MAX_SNAP_CHARS) return;
    mkdirSync(SNAP_DIR, { recursive: true });
    writeFileSync(snapFile(key), body);
  } catch (error) {
    // A failed write only costs the cross-restart replay, so the in-memory snapshot
    // stays usable; warn instead of failing the request.
    console.warn(
      `compact-cache: snapshot persist failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function loadSnap(key: string): Snapshot | undefined {
  try {
    const raw = JSON.parse(
      readFileSync(snapFile(key), "utf8"),
    ) as Partial<Snapshot>;
    if (!isRecord(raw.payload) || typeof raw.at !== "number") return undefined;
    const model = String(raw.model ?? "");
    // The filename replaces `/` and `|` with `_`, so two keys can land on the same file.
    // Refuse a snapshot that belongs to a different model instead of replaying it.
    if (model !== key.slice(key.indexOf("|") + 1)) return undefined;
    return {
      payload: raw.payload,
      at: raw.at,
      model,
      thinking: String(raw.thinking ?? ""),
    };
  } catch {
    // Missing or corrupt snapshot is the normal case after a prune, so no warning here;
    // the caller falls back to native compaction.
    return undefined;
  }
}

function pruneSnaps(): void {
  if (!existsSync(SNAP_DIR)) return;
  try {
    const now = Date.now();
    for (const name of readdirSync(SNAP_DIR)) {
      const file = join(SNAP_DIR, name);
      if (now - statSync(file).mtimeMs > SNAP_KEEP_MS) unlinkSync(file);
    }
  } catch (error) {
    console.warn(
      `compact-cache: snapshot prune skipped: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

type M = NonNullable<ExtensionContext["model"]>;
/** `compact()`'s streamFn slot, taken from the real signature instead of hand-written types. */
type CompactStreamFn = NonNullable<Parameters<typeof Pi.compact>[7]>;
type CompactStreamFnArg<N extends 0 | 1 | 2> = Parameters<CompactStreamFn>[N];
type CompactThinking = Parameters<typeof Pi.compact>[6];
/** Resolved once at session start from the two config constants above. */
interface NativePick {
  /** Undefined when no model is configured: the session's current model is used. */
  model?: M;
  effort?: CompactThinking;
}
type CompactUsage = Pi.CompactionResult["usage"];
type Payload = Record<string, unknown>;
type Files = { readFiles: string[]; modifiedFiles: string[] };

interface Snapshot {
  payload: Payload;
  headers?: Record<string, string | null>;
  at: number;
  model: string;
  thinking: string;
}

interface Stat {
  mode: "append" | "native";
  tag: string;
  gap?: number;
  limit?: number | null;
  ratio?: number;
  model?: string;
  cw?: number;
  outputBudget?: number;
  thinking?: string;
  snapModel?: string;
  snapThinking?: string;
  entries?: number;
  forced?: boolean;
  effort?: string;
  error?: string;
  tokens: number;
}

// ───────────────────────────── Pure helpers ─────────────────────────────
/** Some adapters add thinking tokens to an explicit maxTokens. Bound the final wire cap too. */
export function capSummaryPayload(value: unknown, budget: number): unknown {
  if (!isRecord(value)) return value;
  const payload = { ...value };
  let ceiling = budget;
  for (const key of OUTPUT_LIMIT_KEYS) {
    if (typeof payload[key] === "number") {
      ceiling = Math.min(ceiling, payload[key]);
      payload[key] = Math.min(payload[key], budget);
    }
  }
  if (
    isRecord(payload.inferenceConfig) &&
    typeof payload.inferenceConfig.maxTokens === "number"
  ) {
    ceiling = Math.min(ceiling, payload.inferenceConfig.maxTokens);
    payload.inferenceConfig = {
      ...payload.inferenceConfig,
      maxTokens: ceiling,
    };
  }
  const capThinking = (thinking: unknown): unknown => {
    if (!isRecord(thinking) || typeof thinking.budget_tokens !== "number")
      return thinking;
    return {
      ...thinking,
      budget_tokens: Math.min(
        thinking.budget_tokens,
        Math.max(0, ceiling - 1024),
      ),
    };
  };
  if (payload.thinking !== undefined)
    payload.thinking = capThinking(payload.thinking);
  const extra = payload.additionalModelRequestFields;
  if (isRecord(extra) && extra.thinking !== undefined) {
    payload.additionalModelRequestFields = {
      ...extra,
      thinking: capThinking(extra.thinking),
    };
  }
  return payload;
}

/** The appended prompt is input too; estimate it separately from the existing projection. */
export function summaryBudget(
  model: Pick<M, "contextWindow" | "maxTokens">,
  inputTokens: number,
): number {
  return Math.max(
    0,
    Math.floor(
      Math.min(
        SUMMARY_OUTPUT_TOKENS,
        model.maxTokens,
        model.contextWindow - inputTokens - SAFETY_TOKENS,
      ),
    ),
  );
}

const modelKey = (
  model: { provider: string; id: string } | undefined,
): string => (model ? `${model.provider}/${model.id}` : "");

/** pi-codex-native 独占原生 codex 的远端压缩和请求头：本扩展一参与就会覆盖它的 encrypted checkpoint，并让两边各发一次摘要请求。 */
const isNativeCodex = (
  model: { provider: string; api?: string } | undefined,
): boolean =>
  model?.provider === "openai-codex" && model.api === "openai-codex-responses";

const isRecord = (v: unknown): v is Payload =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Canonical JSON independent of object key order. */
function canon(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canon).join(",")}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Only direct wire content blocks can carry moving cache breakpoints; nested values are data. */
function isCacheControlBlock(
  api: string | undefined,
  role: unknown,
  block: Payload,
): boolean {
  const isText = block.type === "text" && typeof block.text === "string";
  if (api === "anthropic-messages") {
    if (role === "user")
      return isText || block.type === "image" || block.type === "tool_result";
    if (role === "system")
      return (
        isText ||
        block.type === "tool_addition" ||
        block.type === "tool_removal"
      );
    return false;
  }
  if (!api || api === "openai-completions") {
    return (
      isText &&
      (role === "user" ||
        role === "assistant" ||
        role === "tool" ||
        role === "system" ||
        role === "developer")
    );
  }
  return false;
}

/** Cache markers can attach to direct content blocks or wrap a string in a single text block. */
function canonMessage(value: unknown, api?: string): string {
  if (!isRecord(value) || !Array.isArray(value.content)) return canon(value);
  const content = value.content.map((block: unknown) => {
    if (
      !isRecord(block) ||
      !Object.hasOwn(block, "cache_control") ||
      !isCacheControlBlock(api, value.role, block)
    )
      return block;
    const { cache_control: _, ...body } = block;
    return body;
  });
  const [block] = content;
  if (
    content.length === 1 &&
    isRecord(block) &&
    block.type === "text" &&
    typeof block.text === "string" &&
    Object.keys(block).length === 2 &&
    isCacheControlBlock(api, value.role, block)
  ) {
    return canon({ ...value, content: block.text });
  }
  return canon({ ...value, content });
}

/** `messages` (anthropic, openai-completions) or `input` (openai-responses). */
function bodyKey(payload: Payload): "messages" | "input" | undefined {
  if (Array.isArray(payload.messages)) return "messages";
  if (Array.isArray(payload.input)) return "input";
  return undefined;
}

const isSystemItem = (e: unknown): boolean =>
  isRecord(e) && (e.role === "system" || e.role === "developer");

function splitLead(items: unknown[]): [unknown[], unknown[]] {
  let lead = 0;
  while (lead < items.length && isSystemItem(items[lead])) lead++;
  return [items.slice(0, lead), items.slice(lead)];
}

/** Top-level keys that form the cache prefix; every other key is a request parameter. */
const STRUCTURAL_KEYS = new Set([
  "messages",
  "input",
  "tools",
  "system",
  "instructions",
]);

/**
 * Snapshot body must match the new prefix, allowing cache-marker text wrapping. Keeps the
 * snapshot prefix and appends the new tail, or throws a marked error (onPayload turns it into stopReason "error").
 */
function replay(
  snapshot: Payload,
  nextPayload: unknown,
  takeParamsFromNext = false,
  api?: string,
): Payload {
  const fail = (reason: string): never => {
    throw new Error(`${MARK} ${reason}`);
  };
  const key = bodyKey(snapshot);
  if (!key || !isRecord(nextPayload) || bodyKey(nextPayload) !== key)
    return fail("payload shape");
  const [lead, base] = splitLead(snapshot[key] as unknown[]);
  const [, tail] = splitLead(nextPayload[key] as unknown[]);
  if (base.length === 0) return fail("empty snapshot");
  if (tail.length <= base.length) return fail("not longer than snapshot");
  const canonicalize =
    key === "messages" ? (item: unknown) => canonMessage(item, api) : canon;
  for (let i = 0; i < base.length; i++) {
    if (canonicalize(base[i]) !== canonicalize(tail[i]))
      return fail(`item ${i}/${base.length}`);
  }
  const merged: Payload = {
    ...snapshot,
    [key]: [...lead, ...base, ...tail.slice(base.length)],
  };
  // Output caps change between requests (the warmer asks for 1) and are not part of
  // the cache prefix, so the new request always decides them.
  for (const name of OUTPUT_LIMIT_KEYS) {
    delete merged[name];
    if (nextPayload[name] !== undefined) merged[name] = nextPayload[name];
  }
  if (!takeParamsFromNext) return merged;
  // Parameters (thinking, temperature, ...) do not participate in the cache prefix, so the
  // new payload wins there while `tools`/`system`/`messages` stay byte-identical.
  for (const name of Object.keys(merged))
    if (!STRUCTURAL_KEYS.has(name)) delete merged[name];
  for (const [name, value] of Object.entries(nextPayload))
    if (!STRUCTURAL_KEYS.has(name)) merged[name] = value;
  return merged;
}

/** System text of a payload, used only to recognise pi's own summarization requests. */
function systemText(payload: Payload): string {
  if (payload.system !== undefined) return JSON.stringify(payload.system);
  const key = bodyKey(payload);
  const first = key ? (payload[key] as unknown[])[0] : undefined;
  return isSystemItem(first) ? JSON.stringify(first) : "";
}

export function isAuxiliaryRequest(payload: Payload): boolean {
  const cap = OUTPUT_LIMIT_KEYS.find((name) => payload[name] !== undefined);
  if (cap !== undefined && Number(payload[cap]) <= WARMUP_MAX_TOKENS)
    return true;
  return systemText(payload).includes("context summarization assistant");
}

const GOAL_HEADING = /^(?:#{1,3}[ \t]*Goal\b|\*\*[ \t]*Goal[ \t]*\*\*)/im;

/** Drop any preamble and code fence; the summary must start at `Goal` and carry real body text. */
export function cleanSummary(raw: string): string | undefined {
  const m = GOAL_HEADING.exec(raw);
  if (!m) return undefined;
  const text = raw
    .slice(m.index)
    .replace(/\r?\n[ \t]*(?:```|~~~)[ \t]*(?:\r?\n)?$/, "")
    .trim();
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

/**
 * Mirror of pi's `getSupportedThinkingLevels` (bundle-only, not exported). An unrecognised
 * level is clamped to `off`, which silently disables thinking, so `--effort` is validated
 * against this instead of being passed through.
 */
function supportedEfforts(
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
  model?: string;
  effort?: string;
  focus: string;
} {
  const out: {
    c: boolean;
    nc: boolean;
    model?: string;
    effort?: string;
    focus: string;
  } = { c: false, nc: false, focus: "" };
  let rest = text.trim();
  for (;;) {
    let m: RegExpExecArray | null;
    if ((m = /^(?:-nc|--not-cached)(?:\s+|$)/.exec(rest))) out.nc = true;
    else if ((m = /^(?:-c|--cached)(?:\s+|$)/.exec(rest))) out.c = true;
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
  const query = input.toLowerCase();
  const exact = all.find((m) => modelKey(m).toLowerCase() === query);
  if (exact) return exact;
  let best = 0;
  let hits: M[] = [];
  for (const model of all) {
    const id = model.id.toLowerCase();
    const name = (model.name ?? "").toLowerCase();
    const full = modelKey(model).toLowerCase();
    let score = 0;
    if (id === query) score = 100;
    else if (id.includes(query) || full.includes(query))
      score = 60 + (query.length / id.length) * 30;
    else if (name.includes(query))
      score = 40 + (query.length / name.length) * 20;
    else if (
      query
        .split(/[\s\-/]+/)
        .every(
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
  const formatCandidates = (models: M[]) =>
    models
      .map((model) => `  ${modelKey(model)}`)
      .sort()
      .join("\n");
  if (best >= 20 && hits.length === 1) return hits[0];
  if (best >= 20)
    return `Ambiguous model "${input}". Candidates:\n${formatCandidates(hits)}`;
  return `Model not found: "${input}". Available models:\n${formatCandidates(all)}`;
}

const strings = (x: unknown): string[] =>
  Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : [];

export function mergeFiles(
  prev: unknown,
  read: Iterable<string>,
  modified: Iterable<string>,
): Files {
  const previous = isRecord(prev) ? prev : {};
  const modifiedSet = new Set([
    ...strings(previous.modifiedFiles),
    ...modified,
  ]);
  const readSet = new Set(
    [...strings(previous.readFiles), ...read].filter(
      (f) => !modifiedSet.has(f),
    ),
  );
  return {
    readFiles: [...readSet].sort(),
    modifiedFiles: [...modifiedSet].sort(),
  };
}

/** Same tags pi writes, so a later native compaction can still parse them. */
function fileSection({ readFiles, modifiedFiles }: Files): string {
  const sections: string[] = [];
  if (readFiles.length)
    sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
  if (modifiedFiles.length)
    sections.push(
      `<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`,
    );
  return sections.length ? `\n\n${sections.join("\n\n")}` : "";
}

const stripFileSections = (text: string): string =>
  text
    .replace(/\n*<read-files>[\s\S]*?<\/read-files>/g, "")
    .replace(/\n*<modified-files>[\s\S]*?<\/modified-files>/g, "")
    .trimEnd();

/**
 * TTL guess per provider, used only to decide whether an append is worth attempting.
 * DeepSeek keeps agent caches ~3 days and chat caches ~7 days, with dynamic eviction under
 * load; 3 days is the default guess, and `-c` overrides it.
 */
/** Local runners are identified by their address, their provider name, or a quantized
 *  weight format in the model id; none of them has a published cache retention. */
const LOCAL_WEIGHTS = /gguf|nvfp4|int4|fp8|bf16/i;
const isLocalModel = (model: M): boolean =>
  /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/.test(
    model.baseUrl ?? "",
  ) ||
  /local/i.test(model.provider ?? "") ||
  LOCAL_WEIGHTS.test(model.id ?? "");

function ttlMs(model: M): number | undefined {
  // A local server keeps whatever it cached until its own eviction; an hour is the guess.
  if (isLocalModel(model)) return 60 * MINUTE_MS;
  const long = process.env.PI_CACHE_RETENTION === "long";
  const declared = model.promptCache?.[long ? "long" : "short"];
  let ms: number;
  if (declared) ms = declared * 1000;
  else if (/deepseek/i.test(`${model.provider}/${model.id}`))
    ms = 3 * 24 * 60 * MINUTE_MS;
  else if (model.api === "anthropic-messages" || /claude/i.test(model.id))
    ms = (long ? 60 : 5) * MINUTE_MS;
  else ms = 15 * MINUTE_MS;
  return ms;
}

function fmtDur(ms: number): string {
  const s = Math.floor(ms / 1000);
  const parts = [
    Math.floor(s / 3600) && `${Math.floor(s / 3600)}h`,
    Math.floor((s % 3600) / 60) && `${Math.floor((s % 3600) / 60)}m`,
    s % 60 && `${s % 60}s`,
  ];
  return parts.filter(Boolean).join("") || "0s";
}

export interface Gate {
  reason: string;
  forced: boolean;
  native: boolean;
  modelDiffers: boolean;
  hasSnapshot: boolean;
  idleMs?: number;
  limitMs?: number | null;
  headroom: number;
}

interface Verdict {
  why?: string;
  warn?: "ttl" | "c-vs-model";
}

/**
 * The append-or-not decision, pure so the self-test covers every branch.
 * `warn` means the user overrode a guess: append anyway, but say what it may cost.
 */
export function decide(gate: Gate): Verdict {
  if (gate.reason === "overflow") return { why: "overflow" };
  if (gate.native) return { why: "-nc" };
  if (gate.modelDiffers && gate.forced)
    return { why: "-c vs --model", warn: "c-vs-model" };
  if (gate.modelDiffers) return { why: "model" };
  if (!gate.hasSnapshot) return { why: "no-snapshot" };
  // Headroom is a hard limit: `-c` only overrides the TTL guess, not the window.
  if (gate.headroom < MIN_HEADROOM) return { why: "headroom" };
  if (
    gate.idleMs !== undefined &&
    gate.limitMs != null &&
    gate.idleMs >= gate.limitMs
  )
    return gate.forced ? { warn: "ttl" } : { why: "ttl" };
  return {};
}

function statDetail(stat: Stat): string {
  return `${stat.tokens.toLocaleString()} tokens · ${stat.model} · thinking ${stat.thinking || "-"} · cap ${stat.outputBudget?.toLocaleString() ?? "-"} · ${stat.entries} entries`;
}

function statLine(stat: Stat): string {
  const gap = stat.gap === undefined ? "-" : fmtDur(stat.gap);
  const limit = stat.limit == null ? "-" : fmtDur(stat.limit);
  const read =
    stat.ratio === undefined ? "" : `${(stat.ratio * 100).toFixed(1)}%`;
  const verdict =
    stat.ratio === undefined
      ? ""
      : stat.ratio >= HIT_SHARE
        ? " HIT"
        : stat.ratio <= MISS_SHARE
          ? " MISS"
          : "";
  return `compaction: ${stat.mode}(${stat.tag}) gap=${gap} limit=${limit} read=${read}${verdict} → ${Math.round(stat.tokens / 1000)}k summarized`;
}

function messageText(message: unknown): string {
  if (!isRecord(message)) return "";
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content))
    return message.content
      .map((block) =>
        isRecord(block) && block.type === "text"
          ? String(block.text ?? "")
          : "",
      )
      .join("");
  return typeof message.command === "string" ? message.command : "";
}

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

function countOf(text: string, needle: string): number {
  let count = 0;
  for (
    let at = text.indexOf(needle);
    at >= 0;
    at = text.indexOf(needle, at + needle.length)
  )
    count++;
  return count;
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
    for (const width of ANCHOR_WIDTHS) {
      const candidate = firstTrimmed.slice(0, width);
      if (text.includes(candidate) && countOf(corpus, candidate) === 1)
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
        countOf(corpus, candidate) === 1
      )
        return candidate;
    }
  }

  for (const tool of tools) {
    if (tool && countOf(corpus, tool) === 1) return tool;
  }
  return undefined;
}

// ───────────────────────── Context Folding & Recall ─────────────────────────
export const FOLD_ENTRY = "compact-cache.fold";
const PROTECTED_TURNS = 4;
const MAX_FOLD_NAME = 60;
const MAX_FOLD_CORE = 1500;
const MAX_FOLD_BODY = 100_000;
const RECALL_DEFAULT_LIMIT = 4000;
const RECALL_MAX_LIMIT = 8000;

export interface FoldTurn {
  startId: string;
  endId: string;
  entryIds: string[];
  excerpt: string;
  chars: number;
  tokens: number;
}

export interface FoldRecord {
  version: 1;
  opId: string;
  name: string;
  core: string;
  body: string;
  targetIds: string[];
  bodyTargetId?: string;
  turnCount: number;
  tokens: number;
  files?: Files;
  createdAt: string;
}

interface PendingFold {
  opId: string;
  toolCallId: string;
  name: string;
  core: string;
  body: string;
  startId: string;
  endId: string;
  targetIds: string[];
  turnCount: number;
  tokens: number;
}

const isContextEntry = (e: SessionEntry): boolean =>
  e.type === "message" ||
  e.type === "custom_message" ||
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

export function foldDisclosure(
  name: string,
  core: string,
  entryCount: number,
  tokens: number,
): string {
  return [
    `[Folded context: synopsis/${name} (${entryCount} entries, ~${tokens} tokens)]`,
    core.trim(),
    `Recall: recall_context(name="${name}") for notes, or query="" for raw turns.`,
  ].join("\n");
}

/** Shared projection size metric (JSON chars of projected message arrays), used across candidates and net-savings gates. */
export const projectedChars = (
  messages: readonly unknown[] | undefined,
): number => (messages?.length ? JSON.stringify(messages).length : 0);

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

export function listSynopses(branch: readonly SessionEntry[]): FoldRecord[] {
  const records: FoldRecord[] = [];
  for (const entry of branch) {
    if (
      entry.type === "custom" &&
      entry.customType === FOLD_ENTRY &&
      isFoldRecord(entry.data)
    ) {
      records.push(entry.data);
    }
  }
  return records;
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
): FoldTurn[] {
  if (!Number.isSafeInteger(k) || k < 0)
    throw new Error("invalid protection count");
  const records = listSynopses(branch);
  const allowedBodyTargets = new Set<string>();
  const blocked = new Set<string>();
  for (const rec of records) {
    for (const id of rec.targetIds) blocked.add(id);
    if (rec.bodyTargetId) allowedBodyTargets.add(rec.bodyTargetId);
  }
  for (const entry of branch) {
    if (entry.type !== "context_edit") continue;
    const isAllowedBodyEdit =
      allowedBodyTargets.has(entry.targetId) &&
      entry.replacement !== null &&
      Array.isArray(entry.replacement.content);
    if (!isAllowedBodyEdit) blocked.add(entry.targetId);
  }

  let latestCompaction:
    | Extract<SessionEntry, { type: "compaction" }>
    | undefined;
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i];
    if (e.type === "compaction") {
      latestCompaction = e;
      break;
    }
  }
  const boundary = latestCompaction
    ? latestCompaction.firstKeptEntryId
      ? Math.max(
          0,
          branch.findIndex((e) => e.id === latestCompaction!.firstKeptEntryId),
        )
      : branch.length
    : 0;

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

    const first = branch[start];
    const excerpt = Array.from(
      messageText(first.type === "message" ? first.message : undefined)
        .replace(/\s+/g, " ")
        .trim(),
    )
      .slice(0, 60)
      .join("");
    const chars = context.reduce(
      (sum, e) => sum + projectedChars(visible.get(e.id)),
      0,
    );
    const tokens = Math.ceil(chars / 4);
    result.push({
      startId: first.id,
      endId: last.id,
      entryIds: context.map((e) => e.id),
      excerpt,
      chars,
      tokens,
    });
  }
  return result;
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
  const end = turns.findIndex((t) => t.endId === endId);
  if (start < 0 || end < start) throw new Error("fold range is not eligible");
  const selected = turns.slice(start, end + 1);
  const entryIds = selected.flatMap((t) => t.entryIds);
  const from = branch.findIndex((e) => e.id === startId);
  const to = branch.findIndex((e) => e.id === endId);
  const rawContext = branch.slice(from, to + 1).filter(isContextEntry);
  if (
    rawContext.length !== entryIds.length ||
    rawContext.some((e, i) => e.id !== entryIds[i])
  ) {
    throw new Error("fold range crosses a non-foldable boundary");
  }
  const chars = selected.reduce((sum, t) => sum + t.chars, 0);
  return {
    entryIds,
    turnCount: selected.length,
    chars,
    tokens: Math.ceil(chars / 4),
  };
}

/** Mirror Pi's `extractFileOpsFromMessage` so folded tool calls are not lost at full compaction. */
function addFileOp(
  toolName: unknown,
  args: unknown,
  read: Set<string>,
  modified: Set<string>,
): void {
  if (!isRecord(args) || typeof args.path !== "string" || !args.path) return;
  if (toolName === "read") read.add(args.path);
  else if (toolName === "write" || toolName === "edit") modified.add(args.path);
}

function extractMessageFileOps(
  message: unknown,
  read: Set<string>,
  modified: Set<string>,
): void {
  if (!isRecord(message)) return;
  if (message.role === "toolResult") {
    const nested = isRecord(message.nestedCalls)
      ? message.nestedCalls.calls
      : undefined;
    if (Array.isArray(nested)) {
      for (const call of nested) {
        if (isRecord(call))
          addFileOp(call.name, call.arguments, read, modified);
      }
    }
    return;
  }
  if (message.role !== "assistant" || !Array.isArray(message.content)) return;
  for (const block of message.content) {
    if (!isRecord(block) || block.type !== "toolCall") continue;
    addFileOp(block.name, block.arguments, read, modified);
  }
}

export function collectFoldFiles(
  branch: readonly SessionEntry[],
  targetIds: readonly string[],
): Files {
  const targetSet = new Set(targetIds);
  const read = new Set<string>();
  const modified = new Set<string>();
  for (const entry of branch) {
    if (entry.type === "message" && targetSet.has(entry.id)) {
      extractMessageFileOps(entry.message, read, modified);
    }
  }
  return mergeFiles(undefined, read, modified);
}

/** Collect file operations from folded spans that fall inside the active compaction region. */
export function collectCompactedFoldFiles(
  branch: readonly SessionEntry[],
  firstKeptEntryId: string | null | undefined,
): Files {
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
    if (prevComp.firstKeptEntryId) {
      const idx = branch.findIndex((e) => e.id === prevComp.firstKeptEntryId);
      startIdx = idx >= 0 ? idx : prevCompIdx + 1;
    } else {
      startIdx = prevCompIdx + 1;
    }
  }
  const compactedIds = new Set(
    branch.slice(Math.max(0, startIdx), endIdx).map((e) => e.id),
  );
  const read = new Set<string>();
  const modified = new Set<string>();
  for (const rec of listSynopses(branch)) {
    if (!rec.targetIds.some((id) => compactedIds.has(id))) continue;
    const files = rec.files ?? collectFoldFiles(branch, rec.targetIds);
    for (const f of files.readFiles) read.add(f);
    for (const f of files.modifiedFiles) modified.add(f);
  }
  return mergeFiles(undefined, read, modified);
}

/**
 * Enqueue-time estimate of post-fold projected chars using the same `projectedChars` metric
 * as `foldableTurns` and `turn_end`, including real user/assistant/toolResult message envelopes.
 */
export function estimateFoldAfterChars(
  firstProjectedMessages: readonly unknown[] | undefined,
  startId: string,
  endId: string,
  name: string,
  core: string,
  entryCount: number,
  beforeTokens: number,
  model?: Pick<M, "api" | "provider" | "id">,
): number {
  const disclosure = foldDisclosure(name, core, entryCount, beforeTokens);
  const replacedFirst = firstProjectedMessages?.length
    ? firstProjectedMessages.map((m) =>
        isRecord(m) ? { ...m, content: disclosure } : m,
      )
    : [{ role: "user", content: disclosure, timestamp: 0 }];
  const shortenedAssistant = [
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "call_fold_context_0000",
          name: "fold_context",
          arguments: {
            startId,
            endId,
            name,
            core,
            body: `[saved to synopsis/${name}]`,
          },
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

/** Shorten `arguments.body` on committed `fold_context` calls so the full notes do not linger in LLM context. */
export function shortenFoldCallArgs(
  content: unknown[],
  replacements: ReadonlyMap<string, string>,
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
    if (!replacement || block.arguments.body === replacement) return block;
    changed = true;
    return {
      ...block,
      arguments: { ...block.arguments, body: replacement },
    };
  });
  return { content: next, changed };
}

export function formatRecalledEntry(entry: SessionEntry): string | undefined {
  const head = `[entry=${entry.id} type=${entry.type} at=${entry.timestamp}]`;
  if (entry.type === "message") {
    const m = entry.message as Record<string, unknown>;
    const role = String(m.role ?? "unknown");
    if (role === "user") {
      const text = messageText(m).trim();
      const images = Array.isArray(m.content)
        ? m.content.filter((b) => isRecord(b) && b.type === "image").length
        : 0;
      const body = [text, images ? `[${images} image(s)]` : ""]
        .filter(Boolean)
        .join(" ");
      return `[entry=${entry.id} role=user at=${entry.timestamp}]\n${body}`;
    }
    if (role === "assistant") {
      const parts: string[] = [];
      if (Array.isArray(m.content)) {
        for (const b of m.content) {
          if (!isRecord(b)) continue;
          if (b.type === "text" && typeof b.text === "string" && b.text.trim())
            parts.push(b.text.trim());
          else if (b.type === "toolCall") {
            const args = JSON.stringify(b.arguments ?? {});
            parts.push(`[toolCall ${String(b.name ?? "")} ${args}]`);
          }
        }
      }
      return `[entry=${entry.id} role=assistant at=${entry.timestamp}]\n${parts.join("\n")}`;
    }
    if (role === "toolResult") {
      const toolName = String(m.toolName ?? "");
      const isErr = m.isError ? " isError=true" : "";
      const text = messageText(m).trim();
      return `[entry=${entry.id} role=toolResult tool=${toolName}${isErr} at=${entry.timestamp}]\n${text}`;
    }
    if (role === "bashExecution") {
      const cmd = typeof m.command === "string" ? m.command : "";
      const out = typeof m.output === "string" ? m.output : "";
      return `[entry=${entry.id} role=bashExecution at=${entry.timestamp}]\n$ ${cmd}\n${out}`;
    }
    return undefined;
  }
  if (entry.type === "compaction") return `${head}\n${entry.summary}`;
  if (entry.type === "branch_summary") return `${head}\n${entry.summary}`;
  if (entry.type === "custom_message") {
    const content =
      typeof entry.content === "string"
        ? entry.content
        : Array.isArray(entry.content)
          ? entry.content
              .map((b) =>
                isRecord(b) && b.type === "text" ? String(b.text ?? "") : "",
              )
              .join("")
          : "";
    return `${head}\n${content}`;
  }
  return undefined;
}

export function paginateText(
  text: string,
  cursor = 1,
  limit = RECALL_DEFAULT_LIMIT,
): string {
  const chars = Array.from(text);
  const total = chars.length;
  if (total === 0) return "";
  const start = Math.max(1, Math.floor(cursor));
  const size = Math.max(1, Math.min(RECALL_MAX_LIMIT, Math.floor(limit)));
  if (start > total)
    return `[cursor=${start} exceeds total length ${total} chars]`;
  const slice = chars.slice(start - 1, start - 1 + size).join("");
  const end = start - 1 + Array.from(slice).length;
  if (end >= total) return slice;
  return `${slice}\n\n[showing chars ${start}-${end} of ${total}; pass cursor=${end + 1} to continue]`;
}

// ───────────────────────────── Extension ─────────────────────────────
export default function compactCache(pi: ExtensionAPI): void {
  const snaps = new Map<string, Snapshot>();
  /** Payloads seen but not yet confirmed by a 200: rejected requests are not usable replay candidates. */
  const candidates = new Map<string, Snapshot>();
  const dirty = new Set<string>();
  const pendingHeaders = new Map<string, Record<string, string | null>>();
  const pendingFolds = new Map<string, PendingFold>();
  let pending: Stat | undefined;

  const toolText = (text: string) => [{ type: "text" as const, text }];
  const toolErr = (err: unknown) => ({
    content: toolText(
      `Error: ${err instanceof Error ? err.message : String(err)}`,
    ),
    details: undefined,
    isError: true,
  });

  pi.registerTool({
    name: "context_status",
    label: "Context Status",
    description: [
      "Inspect current context window usage, existing folded synopses, and older complete turns eligible for folding via fold_context.",
      "Use this before calling fold_context to pick contiguous startId..endId spans that are large enough to yield meaningful token savings.",
    ].join("\n"),
    promptSnippet:
      "Inspect context window usage and older turns eligible for incremental folding",
    parameters: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description:
            "Maximum number of oldest foldable turns to return (default 10, max 50).",
        },
      },
    } as never,
    async execute(_id, rawParams, _signal, _onUpdate, ctx) {
      try {
        const params = isRecord(rawParams) ? rawParams : {};
        const limit =
          typeof params.limit === "number" && Number.isSafeInteger(params.limit)
            ? Math.max(1, Math.min(50, params.limit))
            : 10;
        const branch = ctx.sessionManager.getBranch();
        const projection = ctx.sessionManager.buildSessionProjection();
        const turns = foldableTurns(branch, projection);
        const synopses = listSynopses(branch).map((s) => ({
          name: s.name,
          core: s.core,
          entryCount: s.targetIds.length,
          turnCount: s.turnCount,
          tokens: s.tokens,
        }));
        return {
          content: toolText(
            JSON.stringify(
              {
                usage: ctx.getContextUsage() ?? null,
                protectedTurns: PROTECTED_TURNS,
                completedFolds: synopses.length,
                synopses,
                totalCandidates: turns.length,
                totalFoldableTokens: turns.reduce((n, t) => n + t.tokens, 0),
                candidates: turns.slice(0, limit).map((t) => ({
                  startId: t.startId,
                  endId: t.endId,
                  excerpt: t.excerpt,
                  tokens: t.tokens,
                  entryCount: t.entryIds.length,
                })),
              },
              null,
              2,
            ),
          ),
          details: undefined,
        };
      } catch (err) {
        return toolErr(err);
      }
    },
  });

  pi.registerTool({
    name: "fold_context",
    label: "Fold Context",
    description: [
      "Collapse one or more contiguous older completed turns (from context_status) into a compact synopsis at turn end.",
      "How to use effectively:",
      "- Combine an entire finished subtask or exploratory detour into ONE fold_context call (first turn's startId to last turn's endId) instead of folding tiny single turns; folds that do not produce net context savings are rejected.",
      "- Keep `core` concise (1-3 sentences, typically < 300 chars): it stays inline in the active context window as your recall index.",
      "- Put exact details (file paths, symbols, commands, error messages, ruled-out paths, open items) in `body`: it is stripped from active context at turn end and saved losslessly for recall_context.",
      "- The latest 4 user turns and the current turn are protected. Original turns stay intact in session history.",
    ].join("\n"),
    promptSnippet:
      "Fold older completed turns into a compact synopsis (lossless; recoverable via recall_context)",
    promptGuidelines: [
      "Fold infrequently and in batches (each fold alters the prefix and invalidates KV cache on the next turn): check `context_status` only at natural milestones after finishing a heavy subtask or noisy detour, then collapse the whole finished span in one `fold_context` call.",
      "Use `recall_context` whenever you need exact details from a folded synopsis or earlier raw turns.",
    ],
    executionMode: "sequential",
    parameters: {
      type: "object",
      required: ["startId", "endId", "name", "core", "body"],
      properties: {
        startId: {
          type: "string",
          description: "Start entry ID from a context_status candidate.",
        },
        endId: {
          type: "string",
          description:
            "End entry ID from the same or a later contiguous context_status candidate.",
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
            "Concise 1-3 sentence inline summary kept in active context so you know what was folded and whether to recall it.",
        },
        body: {
          type: "string",
          maxLength: MAX_FOLD_BODY,
          description:
            "Detailed reference notes saved in session history (paths, symbols, commands, outcomes, ruled-out paths, open items); stripped from active context at turn end.",
        },
      },
    } as never,
    async execute(toolCallId, rawParams, signal, _onUpdate, ctx) {
      try {
        if (signal?.aborted) throw new Error("aborted");
        const p = isRecord(rawParams) ? rawParams : {};
        const startId = typeof p.startId === "string" ? p.startId : "";
        const endId = typeof p.endId === "string" ? p.endId : "";
        const name =
          typeof p.name === "string" ? normalizeFoldName(p.name) : undefined;
        const core = typeof p.core === "string" ? p.core.trim() : "";
        const body = typeof p.body === "string" ? p.body.trim() : "";
        if (
          !name ||
          !core ||
          !body ||
          core.length > MAX_FOLD_CORE ||
          body.length > MAX_FOLD_BODY
        ) {
          throw new Error("invalid name, core, or body");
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
        const range = selectFoldRange(branch, projection, startId, endId);
        const firstProjected = projection.entries.find(
          (e) => e.sourceEntry.id === range.entryIds[0],
        )?.messages;
        const afterChars = estimateFoldAfterChars(
          firstProjected,
          startId,
          endId,
          name,
          core,
          range.entryIds.length,
          range.tokens,
          ctx.model,
        );
        if (range.chars <= afterChars) {
          throw new Error(
            `fold would not reduce context (~${Math.ceil(range.chars / 4)} tokens before vs ~${Math.ceil(afterChars / 4)} tokens after); combine more contiguous turns or shorten core`,
          );
        }
        const targetSet = new Set(range.entryIds);
        for (const q of pendingFolds.values()) {
          if (q.targetIds.some((id) => targetSet.has(id))) {
            throw new Error("fold range overlaps another pending fold");
          }
        }
        const plan: PendingFold = {
          opId: randomUUID(),
          toolCallId,
          name,
          core,
          body,
          startId,
          endId,
          targetIds: range.entryIds,
          turnCount: range.turnCount,
          tokens: range.tokens,
        };
        pendingFolds.set(toolCallId, plan);
        return {
          content: toolText(
            `Queued fold synopsis/${name} (${range.turnCount} turn(s), ${range.entryIds.length} entries, ~${range.tokens} tokens). Will commit at turn end.`,
          ),
          details: {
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

  pi.registerTool({
    name: "recall_context",
    label: "Recall Context",
    description: [
      "Read folded synopses or search/recall original raw turns from the current session branch (including turns folded or compacted earlier).",
      "Call patterns:",
      "- {} -> list all folded synopses on this branch.",
      "- { name } -> read full notes (`core` + `body`) of that synopsis.",
      "- { query } -> literal case-insensitive search (or exact entryId lookup) across raw branch history.",
      '- { name, query: "" } -> dump all original raw turns of that synopsis (or pass non-empty query to search inside it).',
      "Use `cursor` from the pagination footer to read long outputs across pages.",
    ].join("\n"),
    promptSnippet:
      "Read folded synopses or search/recall original raw turns from session history",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            "Synopsis name (exact match, with trailing .md fallback).",
        },
        query: {
          type: "string",
          maxLength: 200,
          description:
            'Literal substring or entryId; with name and empty string "", dumps all raw entries of that synopsis.',
        },
        cursor: {
          type: "integer",
          minimum: 1,
          description: "1-based character offset for pagination (default 1).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: RECALL_MAX_LIMIT,
          description: `Max characters per page (default ${RECALL_DEFAULT_LIMIT}, max ${RECALL_MAX_LIMIT}).`,
        },
      },
    } as never,
    async execute(_id, rawParams, _signal, _onUpdate, ctx) {
      try {
        const p = isRecord(rawParams) ? rawParams : {};
        const rawName = typeof p.name === "string" ? p.name.trim() : undefined;
        const hasQuery = typeof p.query === "string";
        const query = hasQuery ? (p.query as string) : undefined;
        const cursor =
          typeof p.cursor === "number" && Number.isSafeInteger(p.cursor)
            ? p.cursor
            : 1;
        const limit =
          typeof p.limit === "number" && Number.isSafeInteger(p.limit)
            ? p.limit
            : RECALL_DEFAULT_LIMIT;

        if (hasQuery && !rawName && !query!.trim()) {
          throw new Error("provide a non-empty query or a synopsis name");
        }
        const branch = ctx.sessionManager.getBranch();
        const synopses = listSynopses(branch);
        const selected =
          rawName === undefined
            ? undefined
            : (synopses.find((s) => s.name === rawName) ??
              synopses.find(
                (s) => s.name === rawName.replace(/(?:\.md)+$/i, "").trim(),
              ));
        if (rawName !== undefined && !selected) {
          throw new Error(`synopsis not found: "${rawName}"`);
        }

        let output: string;
        if (!hasQuery) {
          if (selected) {
            output = `synopsis/${selected.name} (${selected.turnCount} turn(s), ${selected.targetIds.length} entries, ~${selected.tokens} tokens)\n\n${selected.core}\n\n${selected.body}`;
          } else if (!synopses.length) {
            output = "[No folded synopses on this branch.]";
          } else {
            output = synopses
              .map(
                (s) =>
                  `- synopsis/${s.name} (${s.turnCount} turn(s), ~${s.tokens} tokens): ${s.core}`,
              )
              .join("\n");
          }
        } else {
          const targetSet = selected ? new Set(selected.targetIds) : undefined;
          const needle = query!.toLocaleLowerCase();
          const matched: string[] = [];
          for (const entry of branch) {
            if (targetSet && !targetSet.has(entry.id)) continue;
            const formatted = formatRecalledEntry(entry);
            if (!formatted) continue;
            if (
              needle &&
              entry.id.toLocaleLowerCase() !== needle &&
              !formatted.toLocaleLowerCase().includes(needle)
            ) {
              continue;
            }
            matched.push(formatted);
          }
          output = matched.length
            ? matched.join("\n\n---\n\n")
            : "[No matching entries found.]";
        }

        return {
          content: toolText(paginateText(output, cursor, limit)),
          details: undefined,
        };
      } catch (err) {
        return toolErr(err);
      }
    },
  });

  pi.registerCommand("fold", {
    description:
      "Ask the model to fold completed older turns into a synopsis (/fold [optional scope or focus])",
    async handler(args, ctx) {
      if (!ctx.isIdle()) {
        ctx.ui.notify(
          "compact-cache: agent is busy; run /fold when idle.",
          "warning",
        );
        return;
      }
      const turns = foldableTurns(
        ctx.sessionManager.getBranch(),
        ctx.sessionManager.buildSessionProjection(),
      );
      if (!turns.length) {
        ctx.ui.notify(
          `compact-cache: no foldable older turns yet (latest ${PROTECTED_TURNS} user turns are protected).`,
          "info",
        );
        return;
      }
      const focus = args.trim();
      const prompt = [
        "[CONTEXT FOLD REQUEST]",
        "1. Call `context_status` to inspect foldable older turns and token counts.",
        "2. Merge completed older subtasks or detours into 1 (at most 2) contiguous `fold_context` call(s) with clear net savings; do not fold tiny turns individually. Keep `core` concise (1-3 sentences) and put exact paths, symbols, commands, errors, ruled-out paths, and open items in `body`.",
        "3. If nothing is worth folding yet, explain briefly without calling `fold_context`.",
        ...(focus ? [`User focus: ${focus}`] : []),
      ].join("\n");
      await pi.sendUserMessage(prompt, { expandPromptTemplates: false });
    },
  });

  /**
   * Resolved once at session start from the two config constants. A typo must surface as a
   * notification, not as a silent fallback on the first compaction.
   */
  let nativePick: NativePick | null | undefined;
  const nativeChoice = (ctx: ExtensionContext): NativePick | null => {
    if (nativePick !== undefined) return nativePick;
    nativePick = null;
    if (!NATIVE_SUMMARY_MODEL && !NATIVE_SUMMARY_EFFORT) return null;
    let model: M | undefined;
    if (NATIVE_SUMMARY_MODEL) {
      const found = resolveModel(
        NATIVE_SUMMARY_MODEL,
        ctx.modelRegistry.getAvailable(),
      );
      if (typeof found === "string")
        ctx.ui.notify(`compact-cache: ${found}`, "error");
      else model = found;
    }
    // Caching the model that happens to be active at session start would pin summaries to
    // the wrong model after a `/model` switch, so an unset constant stays undefined.
    const probe = model ?? ctx.model;
    let effort: CompactThinking;
    if (NATIVE_SUMMARY_EFFORT) {
      const wanted = EFFORT_LEVELS.find(
        (name) => name === NATIVE_SUMMARY_EFFORT,
      );
      if (!wanted)
        ctx.ui.notify(
          `compact-cache: NATIVE_SUMMARY_EFFORT "${NATIVE_SUMMARY_EFFORT}" is not a thinking level. Valid: ${EFFORT_LEVELS.join(", ")}.`,
          "error",
        );
      else if (!probe)
        ctx.ui.notify(
          "compact-cache: no active model to check the summary config against.",
          "error",
        );
      else if (!supportedEfforts(probe).includes(wanted))
        ctx.ui.notify(
          `compact-cache: ${modelKey(probe)} does not support ${wanted}. Valid there: ${supportedEfforts(probe).join(", ")}.`,
          "error",
        );
      else effort = wanted;
    }
    nativePick = { model, effort };
    return nativePick;
  };

  /**
   * Persisted on settle, not per request: stringifying a ~1 MB payload inside onPayload
   * delays every request, and losing the last turn only costs one native fallback.
   */
  const flush = () => {
    for (const key of dirty) {
      const snap = snaps.get(key);
      if (snap) persist(key, snap);
    }
    dirty.clear();
  };
  pi.on("session_start", (_event, ctx) => {
    pending = undefined;
    snaps.clear();
    candidates.clear();
    dirty.clear();
    pendingHeaders.clear();
    pendingFolds.clear();
    pruneSnaps();
    nativeChoice(ctx);
  });
  // Branch and model switches need no cleanup: snapshots are keyed by model, and `replay`
  // rejects any body that is not a prefix, so a stale snapshot can only degrade.
  pi.on("session_shutdown", () => {
    flush();
    pending = undefined;
    snaps.clear();
    candidates.clear();
    dirty.clear();
    pendingHeaders.clear();
    pendingFolds.clear();
  });
  pi.on("agent_settled", flush);

  pi.on("turn_end", (event, ctx) => {
    if (!pendingFolds.size) return;
    try {
      if (event.outcome !== "completed") return;
      const succeeded: PendingFold[] = [];
      for (const result of event.toolResults) {
        const plan = pendingFolds.get(result.toolCallId);
        pendingFolds.delete(result.toolCallId);
        if (!plan || result.isError) continue;
        succeeded.push(plan);
      }
      if (!succeeded.length) return;

      const branch = ctx.sessionManager.getBranch();
      const projection = ctx.sessionManager.buildSessionProjection();
      const visible = new Map(
        projection.entries.map((e) => [e.sourceEntry.id, e.messages]),
      );
      const resultByCallId = new Map(
        event.toolResults.map((r) => [r.toolCallId, r]),
      );
      const drafts: SessionBoundaryDraft[] = [...event.entries];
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
      const bodyReplacements = new Map<string, string>();
      const staged: {
        plan: PendingFold;
        range: {
          entryIds: string[];
          turnCount: number;
          chars: number;
          tokens: number;
        };
        disclosure: string;
        replacedFirstChars: number;
        resultChars: number;
      }[] = [];

      for (const plan of succeeded) {
        // Re-verify against current branch before emitting boundary drafts.
        let range: {
          entryIds: string[];
          turnCount: number;
          chars: number;
          tokens: number;
        };
        try {
          range = selectFoldRange(branch, projection, plan.startId, plan.endId);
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
        const disclosure = foldDisclosure(
          plan.name,
          plan.core,
          plan.targetIds.length,
          range.tokens,
        );
        const firstMsgs = visible.get(plan.targetIds[0]);
        const replacedFirst = firstMsgs?.length
          ? firstMsgs.map((m) =>
              isRecord(m) ? { ...m, content: disclosure } : m,
            )
          : [{ role: "user", content: disclosure }];
        const replacedFirstChars = projectedChars(replacedFirst);
        const toolResultMsg = resultByCallId.get(plan.toolCallId);
        const resultChars = toolResultMsg ? projectedChars([toolResultMsg]) : 0;
        if (range.chars <= replacedFirstChars + resultChars) continue;

        for (const id of plan.targetIds) usedTargets.add(id);
        bodyReplacements.set(
          plan.toolCallId,
          `[saved to synopsis/${plan.name}]`,
        );
        staged.push({
          plan,
          range,
          disclosure,
          replacedFirstChars,
          resultChars,
        });
      }

      if (!staged.length) return;

      // Authoritative apples-to-apples net-savings gate on the exact projected delta:
      // compare removed target chars against disclosure + shortened assistant + tool results.
      const shortenedResult = baseAssistantContent
        ? shortenFoldCallArgs(baseAssistantContent, bodyReplacements)
        : undefined;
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
                content:
                  shortenedResult?.content ??
                  baseAssistantContent ??
                  event.message.content,
              }
            : undefined;
      const assistantAfterChars = effectiveAssistantAfter
        ? projectedChars([effectiveAssistantAfter])
        : 0;
      const totalBeforeChars = staged.reduce(
        (sum, item) => sum + item.range.chars,
        0,
      );
      const totalAfterChars =
        staged.reduce(
          (sum, item) => sum + item.replacedFirstChars + item.resultChars,
          0,
        ) + assistantAfterChars;
      if (totalBeforeChars <= totalAfterChars) return;

      const committedNames: string[] = [];
      for (const { plan, range, disclosure } of staged) {
        const record: FoldRecord = {
          version: 1,
          opId: plan.opId,
          name: plan.name,
          core: plan.core,
          body: plan.body,
          targetIds: plan.targetIds,
          bodyTargetId: event.messageEntryId || undefined,
          turnCount: plan.turnCount,
          tokens: range.tokens,
          files: collectFoldFiles(branch, plan.targetIds),
          createdAt: new Date().toISOString(),
        };
        drafts.push({
          type: "custom",
          customType: FOLD_ENTRY,
          data: record,
        });
        drafts.push({
          type: "context_edit",
          targetId: plan.targetIds[0],
          replacement: { content: disclosure },
        });
        for (let i = 1; i < plan.targetIds.length; i++) {
          drafts.push({
            type: "context_edit",
            targetId: plan.targetIds[i],
            replacement: null,
          });
        }
        committedNames.push(
          `synopsis/${plan.name} (~${Math.max(1, Math.round(range.tokens / 1000))}k)`,
        );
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
        if (lastEditIdx >= 0) drafts[lastEditIdx] = editDraft;
        else drafts.push(editDraft);
      }

      candidates.clear();
      ctx.ui.notify(`folded ${committedNames.join(", ")}`, "info");
      return { entries: drafts };
    } finally {
      pendingFolds.clear();
    }
  });

  pi.on("session_compact", (_e, ctx) => {
    candidates.clear();
    pendingFolds.clear();
    pendingHeaders.delete(ctx.sessionManager.getSessionId());
    if (!pending) return;
    log({ ev: "compaction", ...pending });
    const line = statLine(pending);
    ctx.ui.notify(
      line,
      // Forced (`-c`) but skipped: the user asked to append, so say so loudly.
      (pending.ratio === undefined && pending.forced) ||
        (pending.ratio !== undefined && pending.ratio <= MISS_SHARE)
        ? "warning"
        : "info",
    );
    // `compaction_end` clears the chat container right after this event, so a notify()
    // here is wiped. The widget lives outside the chat area and survives the rebuild.
    ctx.ui.setWidget("compact-cache", [line, statDetail(pending)]);
    pending = undefined;
  });
  pi.on("agent_start", (_e, ctx) =>
    ctx.ui.setWidget("compact-cache", undefined),
  );
  pi.on("session_compact_failed", () => {
    // This log exists to record failures: keep the whole stat.
    if (pending) log({ ev: "compact-failed", ...pending });
    pending = undefined;
  });

  pi.on("before_provider_headers", (e, ctx) => {
    pendingHeaders.set(ctx.sessionManager.getSessionId(), e.headers);
  });
  pi.on("before_provider_request", (e, ctx) => {
    if (isNativeCodex(ctx.model)) return;
    const sid = ctx.sessionManager.getSessionId();
    const headers = pendingHeaders.get(sid);
    pendingHeaders.delete(sid);
    if (
      !headers ||
      !isRecord(e.payload) ||
      !bodyKey(e.payload) ||
      isAuxiliaryRequest(e.payload)
    )
      return;
    // Saved by reference, and this handler must run after every other payload handler
    // (pi-cache-optimizer returns a copy instead of mutating), or the replay diverges.
    // Keyed by model too: a subagent request must not overwrite the main model's snapshot.
    const key = `${sid}|${modelKey(ctx.model)}`;
    const snap: Snapshot = {
      payload: e.payload,
      headers: { ...headers },
      at: Date.now(),
      model: modelKey(ctx.model),
      thinking: String(ctx.thinkingLevel ?? ""),
    };
    candidates.set(key, snap);
  });

  // A 200 makes this a replay candidate, not proof of a cache write or successful stream.
  // Rejected requests must not replace the last accepted prefix.
  pi.on("after_provider_response", (e, ctx) => {
    if (e.status !== 200) return;
    const key = `${ctx.sessionManager.getSessionId()}|${modelKey(ctx.model)}`;
    const snap = candidates.get(key);
    if (!snap) return;
    candidates.delete(key);
    snaps.set(key, snap);
    dirty.add(key);
  });

  pi.on("session_before_compact", async (event, ctx) => {
    pending = undefined;
    const cur = ctx.model;
    if (!cur) return undefined;
    // 不返回值：正好保留 pi-codex-native 已算好的压缩结果。
    if (isNativeCodex(cur)) return undefined;
    const args =
      event.reason === "manual"
        ? parseArgs(event.customInstructions ?? "")
        : {
            c: false,
            nc: false,
            model: undefined,
            focus: event.customInstructions ?? "",
          };
    let target: M = cur;
    let finalModel: M = cur;
    let finalEffort: CompactThinking | undefined;
    let pick: NativePick | null = null;
    let effort: EffortLevel | undefined;
    let why: string | undefined;
    const stat: Stat = {
      mode: "native",
      tag: "",
      tokens: event.preparation.tokensBefore,
      model: modelKey(cur),
      cw: cur.contextWindow,
      thinking: String(ctx.thinkingLevel ?? ""),
      entries: event.branchEntries.length,
      forced: args.c,
      effort: args.effort,
    };
    try {
      if (args.model) {
        const r = resolveModel(args.model, ctx.modelRegistry.getAvailable());
        if (typeof r === "string") {
          ctx.ui.notify(r, "error");
          return { cancel: true };
        }
        target = r;
      }
      pick = nativeChoice(ctx);
      // `--model` is an explicit instruction; the configured model is only a default.
      finalModel = args.model ? target : (pick?.model ?? target);
      // An overflow compaction must run whatever the flags say; a cancel would leave the
      // context over the window.
      if (args.effort !== undefined && event.reason !== "overflow") {
        const level = EFFORT_LEVELS.find((name) => name === args.effort);
        if (!level) {
          ctx.ui.notify(
            `/compact: --effort ${args.effort} is not a thinking level. Valid: ${EFFORT_LEVELS.join(", ")}.`,
            "error",
          );
          return { cancel: true };
        }
        effort = level;
      }
      // `--effort` wins; the configured default was validated against whatever model was
      // active at session start, so re-check it against the model that will actually run.
      finalEffort = effort ?? pick?.effort;
      if (
        finalEffort !== undefined &&
        !supportedEfforts(finalModel).includes(finalEffort)
      )
        finalEffort = undefined;
      const differs = modelKey(target) !== modelKey(cur);
      const snapKey = `${ctx.sessionManager.getSessionId()}|${modelKey(cur)}`;
      const snap = snaps.get(snapKey) ?? loadSnap(snapKey);
      const ttl = ttlMs(cur);
      stat.limit =
        ttl === undefined
          ? null
          : ttl <= TTL_MARGIN_MS
            ? ttl
            : ttl - TTL_MARGIN_MS;
      // Captured once: `snap` narrows to non-undefined below, but the timing must not
      // change between the gate and the notification.
      const idleMs = snap ? Date.now() - snap.at : undefined;
      stat.gap = idleMs;
      stat.snapModel = snap?.model;
      stat.snapThinking = snap?.thinking;

      const verdict = decide({
        reason: event.reason,
        forced: args.c,
        native: args.nc,
        modelDiffers: differs,
        hasSnapshot: snap !== undefined,
        idleMs,
        limitMs: stat.limit,
        headroom: summaryBudget(cur, event.preparation.tokensBefore),
      });
      why = verdict.why;
      if (effort !== undefined) {
        const summaryModel = why ? finalModel : cur;
        const allowed = supportedEfforts(summaryModel);
        if (!allowed.includes(effort)) {
          ctx.ui.notify(
            `/compact: ${modelKey(summaryModel)} does not support --effort ${effort}. Valid for this model: ${allowed.join(", ")}.`,
            "error",
          );
          return { cancel: true };
        }
      }
      if (verdict.warn === "c-vs-model")
        ctx.ui.notify(
          "/compact: -c and --model name different models; using native compaction.",
          "warning",
        );
      // `-c` wins over the TTL guess: say the risk, then do what the user asked.
      if (verdict.warn === "ttl" && idleMs !== undefined && stat.limit != null)
        ctx.ui.notify(
          `/compact -c: idle ${fmtDur(idleMs)} ≥ TTL guess ${fmtDur(stat.limit)}; appending anyway, and a miss bills the whole context.`,
          "warning",
        );

      if (!why && snap) {
        ctx.ui.setStatus("compact-cache", "compacting (append)…");
        try {
          // A changed thinking level does not break the prefix, so the new parameters
          // win instead of dropping to native on every later compaction.
          const takeParams =
            effort !== undefined ||
            snap.thinking !== String(ctx.thinkingLevel ?? "");
          const r = await appendSummary(
            ctx,
            event,
            snap,
            cur,
            args.focus,
            effort,
            takeParams,
          );
          if (typeof r === "string") why = r;
          else {
            const prev = [...event.branchEntries]
              .reverse()
              .find((e) => e.type === "compaction");
            const ops = event.preparation.fileOps;
            const folded = collectCompactedFoldFiles(
              event.branchEntries,
              event.preparation.firstKeptEntryId,
            );
            const files = mergeFiles(
              prev?.type === "compaction" ? prev.details : undefined,
              [...ops.read, ...folded.readFiles],
              [...ops.written, ...ops.edited, ...folded.modifiedFiles],
            );
            pending = {
              ...stat,
              mode: "append",
              tag: args.c ? "forced" : "auto",
              ratio: r.ratio,
              outputBudget: r.outputTokens,
              thinking: String(effort ?? ctx.thinkingLevel ?? ""),
            };
            return {
              compaction: {
                summary: r.text + fileSection(files),
                firstKeptEntryId: event.preparation.firstKeptEntryId,
                tokensBefore: event.preparation.tokensBefore,
                usage: r.usage,
                details: files,
              },
            };
          }
        } finally {
          ctx.ui.setStatus("compact-cache", undefined);
        }
      }
    } catch (error) {
      why = `error: ${error instanceof Error ? error.message.slice(0, MAX_DIAGNOSTIC_CHARS) : "unknown"}`;
    }
    stat.tag = why ?? "fallback";
    pending = stat;
    // An aborted run would throw its result away; do not spend a request on it.
    if (event.signal.aborted) return { cancel: true };
    return nativeCompact(
      ctx,
      event,
      { model: finalModel, effort: finalEffort },
      cur,
      args.focus,
      stat,
    );
  });
}

/** Append-style summary; a string result is the reason it failed. */
async function appendSummary(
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
  const pkg: typeof Pi = await import(PKG);
  const proj = ctx.sessionManager.buildSessionProjection();
  const retainedIndex = proj.entries.findIndex(
    (e) => e.sourceEntry.id === event.preparation.firstKeptEntryId,
  );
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
  const prompt = fillPrompt(anchor, focus);
  const outputTokens = summaryBudget(
    model,
    event.preparation.tokensBefore +
      pkg.estimateTokens({
        role: "user",
        content: prompt,
        timestamp: 0,
      }),
  );
  if (outputTokens < MIN_HEADROOM) return "headroom";
  const messages = [
    ...pkg.convertToLlm(proj.messages),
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
        transformHeaders: snap.headers
          ? () => ({ ...snap.headers })
          : undefined,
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

/**
 * Retry cap for tool output and tool-call arguments. pi's own serialization cuts results at
 * 2000 chars but writes tool-call arguments (file contents, edit bodies) out whole.
 */
const TRIM_CHARS = 500;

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

/**
 * `-nc` and every failed append end here. Attempt 1 uses the configured summary model with pi's
 * default serialization. Attempt 2 uses the session's own model and level with long tool output
 * cut. If both fail the compaction is cancelled: pi's built-in path sends the same `compact()`
 * request, so handing over would only repeat the failure.
 */
async function nativeCompact(
  ctx: ExtensionContext,
  event: SessionBeforeCompactEvent,
  pick: { model: M; effort: CompactThinking | undefined },
  cur: M,
  focus: string,
  stat: Stat,
) {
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
      const pkg: typeof Pi = await import(PKG);
      const preparation = attempt.trim
        ? {
            ...event.preparation,
            messagesToSummarize: trimMessages(
              event.preparation.messagesToSummarize,
            ),
            turnPrefixMessages: trimMessages(
              event.preparation.turnPrefixMessages,
            ),
          }
        : event.preparation;
      const r = await pkg.compact(
        preparation,
        attempt.model,
        undefined,
        undefined,
        focus || undefined,
        event.signal,
        effectiveEffort,
        // Let registry resolve auth at request time; passing an OAuth token as apiKey changes its auth mode.
        (
          m: CompactStreamFnArg<0>,
          c: CompactStreamFnArg<1>,
          o: CompactStreamFnArg<2>,
        ) =>
          ctx.modelRegistry.streamSimple(m, c, {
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
          }),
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
      const folded = collectCompactedFoldFiles(
        event.branchEntries,
        event.preparation.firstKeptEntryId,
      );
      const files = mergeFiles(
        prev?.type === "compaction" ? prev.details : undefined,
        [...strings(d.readFiles), ...folded.readFiles],
        [...strings(d.modifiedFiles), ...folded.modifiedFiles],
      );
      if (attempt.trim) stat.tag = `${stat.tag}|trimmed`;
      return {
        compaction: {
          ...r,
          summary: stripFileSections(r.summary) + fileSection(files),
          details: files,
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
      `compact-cache: native compaction failed (${failure}). Compaction cancelled.`,
      "error",
    );
  return { cancel: true as const };
}

// ponytail: one runnable check, no framework. `COMPACT_CACHE_SELFTEST=1 bun compact-cache.ts`.
if (process.env.COMPACT_CACHE_SELFTEST) {
  const assert = (ok: unknown, what: string): void => {
    if (!ok) throw new Error(`self-test failed: ${what}`);
  };
  const eq = (a: unknown, b: unknown) =>
    JSON.stringify(a) === JSON.stringify(b);

  assert(
    eq(parseArgs("-c focus here"), { c: true, nc: false, focus: "focus here" }),
    "-c + focus",
  );
  assert(
    parseArgs('--model "a/b c" -nc x').model === "a/b c",
    "quoted model value",
  );
  assert(parseArgs("-nc").nc && parseArgs("-nc").focus === "", "bare -nc");
  assert(parseArgs("note -c").c === false, "switch after text is text");
  assert(parseArgs('"-c" x').c === false, "quoted switch is text");
  assert(parseArgs("-cx").focus === "-cx", "-cx is not -c");
  assert(
    parseArgs('--model "oops x').focus === '--model "oops x',
    "unpaired quote is text",
  );

  for (const contextWindow of [262_144, 524_288]) {
    const model = { contextWindow, maxTokens: 131_072 };
    const thresholdInput = contextWindow - 36_864 + 1;
    assert(
      summaryBudget(model, thresholdInput) === 32_767,
      "strict threshold crossing still has an append budget",
    );
    assert(
      summaryBudget(model, thresholdInput + 1000) === 31_767,
      "additional input shrinks the output budget",
    );
    assert(
      summaryBudget(model, contextWindow - 16_384) < MIN_HEADROOM,
      "16k reserve prefers native compaction",
    );
    assert(
      summaryBudget(model, contextWindow + 1) === 0,
      "overflow budget is zero",
    );
    assert(
      summaryBudget(model, 0) === SUMMARY_OUTPUT_TOKENS,
      "128k model limit does not enlarge summary output",
    );
    assert(
      summaryBudget({ ...model, maxTokens: 8192 }, 0) === 8192,
      "small model output limit is respected",
    );
  }
  {
    const original = {
      max_tokens: 49_152,
      thinking: { type: "enabled", budget_tokens: 16_384 },
    };
    const capped = capSummaryPayload(original, 16_384);
    assert(
      eq(capped, {
        max_tokens: 16_384,
        thinking: { type: "enabled", budget_tokens: 15_360 },
      }),
      "wire budget includes thinking and leaves answer room",
    );
    assert(
      original.max_tokens === 49_152 &&
        original.thinking.budget_tokens === 16_384,
      "wire cap does not mutate the snapshot",
    );
    assert(
      eq(
        capSummaryPayload(
          {
            inferenceConfig: { maxTokens: 40960, temperature: 0.2 },
            additionalModelRequestFields: {
              thinking: { type: "enabled", budget_tokens: 16384 },
              other: true,
            },
          },
          16384,
        ),
        {
          inferenceConfig: { maxTokens: 16384, temperature: 0.2 },
          additionalModelRequestFields: {
            thinking: { type: "enabled", budget_tokens: 15360 },
            other: true,
          },
        },
      ),
      "Bedrock nested output and thinking caps are bounded",
    );
    for (const key of OUTPUT_LIMIT_KEYS) {
      assert(
        eq(capSummaryPayload({ [key]: 131_072 }, 32_768), { [key]: 32_768 }),
        "each provider output cap is bounded",
      );
      assert(
        eq(capSummaryPayload({ [key]: 1000 }, 32_768), { [key]: 1000 }),
        "smaller provider cap is preserved",
      );
    }
  }
  assert(
    cleanSummary("Sure:\n```markdown\n## Goal\nx\n```") === "## Goal\nx",
    "preamble + fence",
  );
  assert(cleanSummary("# Goal\nx") === "# Goal\nx", "h1 goal");
  assert(
    cleanSummary("Sure:\r\n```markdown\r\n## Goal\r\nx\r\n```\r\n") ===
      "## Goal\r\nx",
    "CRLF preamble + fence",
  );
  assert(cleanSummary("no heading") === undefined, "missing goal rejected");

  const sys = { role: "system", content: "S" };
  const u = (t: string) => ({
    role: "user",
    content: [{ type: "text", text: t, cache_control: { type: "ephemeral" } }],
  });
  const snap = {
    model: "m",
    messages: [sys, u("a"), { role: "assistant", content: "b" }],
  };
  const ok = replay(snap, {
    model: "x",
    messages: [
      { role: "system", content: "other" },
      u("a"),
      { role: "assistant", content: "b" },
      u("go"),
    ],
  });
  assert(
    ok.model === "m" && (ok.messages as unknown[]).length === 4,
    "replay keeps snapshot top-level fields",
  );
  assert(
    (ok.messages as unknown[])[0] === sys,
    "replay keeps snapshot system item",
  );
  const bad = (m: unknown[]) => {
    try {
      replay(snap, { messages: m });
      return false;
    } catch (e) {
      return String(e).includes(MARK);
    }
  };
  assert(
    bad([u("a"), { role: "assistant", content: "B" }, u("go")]),
    "diff rejected",
  );
  assert(
    bad([u("a"), { role: "assistant", content: "b" }]),
    "no tail rejected",
  );
  assert(
    eq(
      replay(
        { input: [{ role: "user", content: "a" }] },
        { input: [{ role: "user", content: "a" }, u("z")] },
      ).input,
      [{ role: "user", content: "a" }, u("z")],
    ),
    "responses `input` body",
  );

  assert(
    eq(
      mergeFiles(
        { readFiles: ["a", "b"], modifiedFiles: ["c"] },
        ["b", "c", "d"],
        ["b"],
      ),
      { readFiles: ["a", "d"], modifiedFiles: ["b", "c"] },
    ),
    "file merge",
  );
  assert(
    stripFileSections(
      "S\n\n<read-files>\na\n</read-files>\n\n<modified-files>\nb\n</modified-files>",
    ) === "S",
    "strip file sections",
  );
  assert(
    pickAnchor({ content: "hello world" }, [
      { content: "x hello world y" },
      { content: "hello world" },
    ]) === undefined,
    "duplicate anchor falls back",
  );
  assert(
    pickAnchor({ content: "only me" }, [{ content: "only me" }]) === "only me",
    "unique anchor",
  );
  assert(
    fillPrompt("A$&", "").includes(">>> A$&\n"),
    "anchor filled literally",
  );
  const focused = fillPrompt("A", "look at the logs");
  assert(
    focused.indexOf("Additional focus") > 0 &&
      focused.indexOf("Additional focus") < focused.indexOf("\n## Goal\n"),
    "focus placed before the format spec",
  );
  assert(
    fillPrompt(undefined, "").includes("Nothing is retained verbatim"),
    "no-anchor boundary drops the retained-region claim",
  );
  assert(
    !fillPrompt(undefined, "").includes(">>>"),
    "no-anchor boundary has no arrow",
  );
  assert(
    eq(supportedEfforts({ reasoning: false }), ["off"]),
    "non-reasoning model only allows off",
  );
  assert(
    !supportedEfforts({ reasoning: true }).includes("max") &&
      supportedEfforts({ reasoning: true }).includes("high"),
    "xhigh/max require an explicit mapping",
  );
  assert(
    supportedEfforts({
      reasoning: true,
      thinkingLevelMap: { max: "max" },
    }).includes("max"),
    "mapped max is allowed",
  );
  assert(
    !supportedEfforts({
      reasoning: true,
      thinkingLevelMap: { low: null },
    }).includes("low"),
    "null mapping is excluded",
  );
  assert(
    parseArgs("--effort high refactor").effort === "high" &&
      parseArgs("--effort high refactor").focus === "refactor",
    "--effort + focus",
  );
  assert(
    parseArgs("-m a/b rest").model === "a/b" &&
      parseArgs("-m a/b rest").focus === "rest",
    "-m is --model",
  );
  assert(
    parseArgs("-e low rest").effort === "low" &&
      parseArgs("-e low rest").focus === "rest",
    "-e is --effort",
  );
  assert(
    parseArgs("--cached rest").c && parseArgs("--cached rest").focus === "rest",
    "--cached is -c",
  );
  assert(
    parseArgs("--not-cached rest").nc &&
      parseArgs("--not-cached rest").focus === "rest",
    "--not-cached is -nc",
  );
  assert(
    parseArgs("-e").focus === "-e" && parseArgs("-e").effort === undefined,
    "-e without a value is text",
  );
  assert(parseArgs("-m").focus === "-m", "-m without a value is text");
  assert(parseArgs("-effort").focus === "-effort", "-effort is not -e");
  assert(
    parseArgs('--not-cached -m "a b" y').nc &&
      parseArgs('--not-cached -m "a b" y').model === "a b",
    "long forms chain with a quoted value",
  );
  assert(
    parseArgs('--effort "max" -c').effort === "max" &&
      parseArgs('--effort "max" -c').c === true,
    "quoted effort value",
  );
  assert(
    parseArgs("--effort").focus === "--effort" &&
      parseArgs("--effort").effort === undefined,
    "--effort without value is text",
  );
  {
    const chain = parseArgs("--model a/b --effort low x");
    assert(
      chain.model === "a/b" && chain.effort === "low" && chain.focus === "x",
      "flags chain in order",
    );
  }
  assert(
    eq(
      Object.keys(
        replay(
          { messages: [{ role: "user", content: "a" }] },
          {
            messages: [
              { role: "user", content: "a" },
              { role: "user", content: "b" },
            ],
            temperature: 0.2,
            reasoning_effort: "high",
          },
          true,
        ),
      ).sort(),
      ["messages", "reasoning_effort", "temperature"],
    ),
    "effort takes params from the new payload",
  );
  assert(
    replay(
      { messages: [{ role: "user", content: "a" }], temperature: 0.1 },
      {
        messages: [
          { role: "user", content: "a" },
          { role: "user", content: "b" },
        ],
        temperature: 0.2,
      },
    ).temperature === 0.1,
    "without effort the snapshot params win",
  );
  {
    const before = {
      messages: [u("a")],
      tools: [{ name: "kept" }],
      reasoning_effort: "high",
      temperature: 0.5,
    };
    const after = replay(
      before,
      { messages: [u("a"), u("summary")], max_tokens: 1000 },
      true,
    );
    assert(
      !("reasoning_effort" in after) && !("temperature" in after),
      "parameters omitted by the new request are removed (high to off)",
    );
    assert(
      after.tools === before.tools &&
        after.max_tokens === 1000 &&
        before.reasoning_effort === "high",
      "parameter replacement preserves structure, output cap and snapshot",
    );
  }
  {
    const tool = { role: "tool", tool_call_id: "1", content: "result" };
    const cached = {
      ...tool,
      content: [
        { type: "text", text: "result", cache_control: { type: "ephemeral" } },
      ],
    };
    const after = replay(
      { messages: [cached] },
      { messages: [tool, u("summary")] },
    );
    assert(
      (after.messages as unknown[])[0] === cached,
      "cache marker text wrapping is equivalent and the original prefix is retained",
    );
    assert(
      (
        replay({ messages: [tool] }, { messages: [cached, u("summary")] })
          .messages as unknown[]
      )[0] === tool,
      "text wrapping is equivalent in either direction",
    );
    const original = { ...tool, arguments: { content: "x" } };
    for (const changed of [
      { ...original, content: "changed" },
      { ...original, content: [{ type: "text", text: "result", extra: true }] },
      {
        ...original,
        content: [
          { type: "text", text: "result" },
          { type: "image", source: "x" },
        ],
      },
      { ...original, arguments: { content: [{ type: "text", text: "x" }] } },
    ]) {
      let rejected = false;
      try {
        replay({ messages: [original] }, { messages: [changed, u("summary")] });
      } catch (error) {
        rejected = String(error).includes(MARK);
      }
      assert(
        rejected,
        "text normalization does not hide content or argument changes",
      );
    }
  }

  // ── warm-up / auxiliary requests ──
  assert(isAuxiliaryRequest({ max_output_tokens: 1 }), "warm-up cap 1");
  assert(
    isAuxiliaryRequest({ max_output_tokens: 16 }),
    "warm-up cap raised to 16",
  );
  assert(
    !isAuxiliaryRequest({ max_tokens: 4096 }),
    "real cap is not auxiliary",
  );
  assert(
    !isAuxiliaryRequest({ messages: [{ role: "user", content: "hi" }] }),
    "plain request is not auxiliary",
  );

  // ── decision table ──
  const gate = (over: Partial<Gate>): Verdict =>
    decide({
      reason: "manual",
      forced: false,
      native: false,
      modelDiffers: false,
      hasSnapshot: true,
      headroom: MIN_HEADROOM,
      ...over,
    });
  assert(
    eq(gate({ reason: "overflow" }), { why: "overflow" }),
    "overflow never appends",
  );
  assert(
    eq(gate({ native: true }), { why: "-nc" }),
    "-nc beats everything below it",
  );
  assert(
    eq(gate({ modelDiffers: true, forced: true }), {
      why: "-c vs --model",
      warn: "c-vs-model",
    }),
    "-c with another --model drops to native with a warning",
  );
  assert(
    eq(gate({ modelDiffers: true }), { why: "model" }),
    "a model switch drops to native",
  );
  assert(
    eq(gate({ hasSnapshot: false }), { why: "no-snapshot" }),
    "no snapshot",
  );
  assert(
    eq(gate({ idleMs: 1000, limitMs: 500 }), { why: "ttl" }),
    "an expired guess drops to native",
  );
  assert(
    eq(gate({ idleMs: 1000, limitMs: 500, forced: true }), { warn: "ttl" }),
    "-c overrides the TTL guess",
  );
  assert(
    eq(gate({ headroom: MIN_HEADROOM - 1 }), { why: "headroom" }),
    "headroom gate",
  );
  assert(eq(gate({}), {}), "everything green appends");
  assert(
    eq(gate({ headroom: MIN_HEADROOM - 1, idleMs: 1000, limitMs: 500 }), {
      why: "headroom",
    }),
    "headroom outranks the TTL guess",
  );

  // ── output caps are request parameters, never prefix ──
  const warmed = replay(
    { messages: [{ role: "user", content: "a" }], max_output_tokens: 16 },
    {
      messages: [
        { role: "user", content: "a" },
        { role: "user", content: "b" },
      ],
    },
  );
  assert(
    warmed.max_output_tokens === undefined,
    "warm-up cap never leaks into the replay",
  );
  const capped = replay(
    { messages: [{ role: "user", content: "a" }] },
    {
      messages: [
        { role: "user", content: "a" },
        { role: "user", content: "b" },
      ],
      max_tokens: 8000,
    },
  );
  assert(
    capped.max_tokens === 8000,
    "the new request decides its own output cap",
  );

  // ── cache TTL guesses ──
  assert(
    ttlMs({
      baseUrl: "http://127.0.0.1:12434/v1",
      provider: "Local",
      id: "x",
    } as M) ===
      60 * MINUTE_MS,
    "a local server keeps a 1h guess",
  );
  assert(
    ttlMs({ provider: "deepseek", id: "deepseek-flash" } as M) ===
      3 * 24 * 60 * MINUTE_MS,
    "deepseek keeps a 3d guess",
  );
  assert(
    ttlMs({
      provider: "Local",
      id: "x",
      baseUrl: "https://api.example.com/v1",
    } as M) ===
      60 * MINUTE_MS,
    "a local provider name counts even behind a proxy",
  );
  assert(
    ttlMs({
      provider: "somewhere",
      id: "x",
      baseUrl: "https://localhost.example.com/v1",
    } as M) ===
      15 * MINUTE_MS,
    "a hostname that only starts with localhost stays remote",
  );
  assert(
    ttlMs({
      provider: "openrouter",
      id: "unsloth/Qwen3.8-27B-GGUF:Q4_K_XL",
      baseUrl: "https://openrouter.ai/api/v1",
    } as M) ===
      60 * MINUTE_MS,
    "a quantized model id counts on any host",
  );
  assert(
    ttlMs({
      provider: "somewhere",
      id: "gemma-4-31b-nvfp4",
      baseUrl: "https://api.example.com/v1",
    } as M) ===
      60 * MINUTE_MS,
    "an fp4/fp8/bf16 suffix counts too",
  );
  assert(
    ttlMs({
      provider: "somewhere",
      id: "x",
      promptCache: { short: 60, long: 60 },
    } as M) ===
      60 * 1000,
    "a TTL shorter than the margin still gets its full TTL",
  );

  // ── summary heading tolerance ──
  assert(cleanSummary("### Goal\nx") === "### Goal\nx", "h3 goal");
  assert(cleanSummary("**Goal**\nx") === "**Goal**\nx", "bold goal");

  // ── anchors ──
  assert(
    pickAnchor(
      {
        content: [
          { type: "toolCall", name: "bash", arguments: { command: "ls /tmp" } },
        ],
      },
      [
        {
          content: [
            {
              type: "toolCall",
              name: "bash",
              arguments: { command: "ls /tmp" },
            },
          ],
        },
      ],
    ) === "bash ls /tmp",
    "tool call anchor when there is no text",
  );
  assert(
    pickAnchor({ content: "same\nunique tail" }, [
      { content: "same\nother" },
      { content: "same\nunique tail" },
    ]) === "same\nunique tail",
    "anchor grows past the first line",
  );
  assert(
    pickAnchor({ content: "same\r\nunique tail" }, [
      { content: "same\r\nother" },
      { content: "same\r\nunique tail" },
    ]) === "same\r\nunique tail",
    "anchor preserves CRLF when growing past the first line",
  );

  // ── retry trimming ──
  {
    const long = "x".repeat(TRIM_CHARS + 50);
    const trimmed = JSON.stringify(
      trimMessages([
        { role: "user", content: long },
        { role: "toolResult", content: [{ type: "text", text: long }] },
        { role: "toolResult", content: [{ type: "text", text: "ok" }] },
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              name: "write",
              arguments: { path: "a", body: long, n: 1 },
            },
          ],
        },
        { role: "bashExecution", command: "ls", output: long },
      ]),
    );
    assert(
      trimmed.split(long).length === 2,
      "only the user message keeps the long text",
    );
    assert(
      trimmed.split("50 more characters truncated").length === 4,
      "result, argument and bash output are cut and marked",
    );
    assert(
      trimmed.includes('"path":"a"') &&
        trimmed.includes('"n":1') &&
        trimmed.includes('"ok"'),
      "short values stay",
    );
    // Surrogate-pair safety: emoji straddling TRIM_CHARS must not leave a lone high surrogate.
    const emojiStr = `${"a".repeat(TRIM_CHARS - 1)}😀tail`;
    const emojiTrimmed = (
      trimMessages([
        { role: "toolResult", content: [{ type: "text", text: emojiStr }] },
      ])[0] as { content: { text: string }[] }
    ).content[0].text;
    assert(
      !/[\uD800-\uDBFF]$/.test(emojiTrimmed.split("\n")[0]),
      "clip strips dangling high surrogate",
    );
  }

  // ── stricter cache_control canonicalization & cleanSummary body check ──
  assert(
    cleanSummary("## Goal\n") === undefined &&
      cleanSummary("**Goal**") === undefined &&
      cleanSummary("## Goal\n### Empty\n```") === undefined,
    "heading-only summary is rejected",
  );
  assert(
    cleanSummary("**Goal**: Fix cache replay") ===
      "**Goal**: Fix cache replay" &&
      cleanSummary("## Goal: Fix cache replay") === "## Goal: Fix cache replay",
    "same-line body after Goal heading is accepted",
  );
  {
    // Nested cache_control inside tool arguments must NOT be stripped.
    const a = {
      role: "assistant",
      tool_calls: [{ name: "write", arguments: { cache_control: { x: 1 } } }],
    };
    const b = {
      role: "assistant",
      tool_calls: [{ name: "write", arguments: { cache_control: { x: 2 } } }],
    };
    let rejected = false;
    try {
      replay(
        { messages: [a] },
        { messages: [b, u("summary")] },
        false,
        "openai-completions",
      );
    } catch (err) {
      rejected = String(err).includes(MARK);
    }
    assert(rejected, "nested cache_control diff in tool args is not masked");
  }
  assert(
    pickAnchor({ content: "same\n\n  unique tail" }, [
      { content: "same\nother" },
      { content: "same\n\n  unique tail" },
    ]) === "same\n\n  unique tail",
    "anchor preserves blank lines and indentation verbatim",
  );
  assert(
    pickAnchor(
      {
        content: [
          { type: "toolCall", name: "read", arguments: { path: "dup.ts" } },
          { type: "toolCall", name: "read", arguments: { path: "uniq.ts" } },
        ],
      },
      [
        {
          content: [
            { type: "toolCall", name: "read", arguments: { path: "dup.ts" } },
          ],
        },
        {
          content: [
            { type: "toolCall", name: "read", arguments: { path: "dup.ts" } },
            { type: "toolCall", name: "read", arguments: { path: "uniq.ts" } },
          ],
        },
      ],
    ) === "read uniq.ts",
    "anchor falls back to second tool call when first is duplicated",
  );

  // ── context folding & recall helpers ──
  assert(
    normalizeFoldName("  debug-cache.md  ") === "debug-cache" &&
      normalizeFoldName("   ") === undefined &&
      normalizeFoldName("a".repeat(MAX_FOLD_NAME + 1)) === undefined,
    "normalizeFoldName strips .md and enforces bounds",
  );
  {
    const shortened = shortenFoldCallArgs(
      [
        { type: "text", text: "folding now" },
        {
          type: "toolCall",
          id: "c1",
          name: "fold_context",
          arguments: { name: "n1", body: "very long body" },
        },
        {
          type: "toolCall",
          id: "c2",
          name: "read",
          arguments: { path: "a.ts" },
        },
      ],
      new Map([["c1", "[saved to synopsis/n1]"]]),
    );
    const blocks = shortened.content as Record<string, unknown>[];
    assert(
      shortened.changed &&
        (blocks[1].arguments as Record<string, unknown>).body ===
          "[saved to synopsis/n1]" &&
        (blocks[2].arguments as Record<string, unknown>).path === "a.ts",
      "shortenFoldCallArgs only replaces target fold_context body",
    );
    const noop = shortenFoldCallArgs(
      [{ type: "text", text: "no fold calls" }],
      new Map([["c1", "[saved to synopsis/n1]"]]),
    );
    assert(
      !noop.changed,
      "shortenFoldCallArgs reports unchanged when no target call",
    );
  }
  {
    const page1 = paginateText("ab😀cd", 1, 3);
    assert(
      page1.startsWith("ab😀\n\n[showing chars 1-3 of 5; pass cursor=4"),
      "paginateText code-point pagination with emoji",
    );
    assert(
      paginateText("ab😀cd", 4, 3) === "cd",
      "paginateText emoji continuation",
    );
    assert(
      paginateText("abcdef", 9, 4).includes("exceeds total length 6"),
      "paginateText out-of-range cursor",
    );
  }
}
