import type * as Pi from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { EffortLevel } from "./config.ts";

export type { EffortLevel };

/** Older Pi hosts and isolated test runners may not expose the tool registry. */
export function activeTools(pi: Pi.ExtensionAPI) {
  try {
    const names = pi.getActiveTools?.();
    if (Array.isArray(names)) return new Set(names);
  } catch {
    // No bound runtime yet. Unknown is distinct from an explicitly empty set.
    return undefined;
  }
}

export type M = NonNullable<ExtensionContext["model"]>;
/** `compact()`'s streamFn slot, taken from the real signature instead of hand-written types. */
export type CompactStreamFn = NonNullable<Parameters<typeof Pi.compact>[7]>;
export type CompactStreamFnArg<N extends 0 | 1 | 2> =
  Parameters<CompactStreamFn>[N];
export type CompactThinking = Parameters<typeof Pi.compact>[6];

/** Resolved once at session start from the two config constants in `config.ts`. */
export interface NativePick {
  /** Undefined when no model is configured: the session's current model is used. */
  model?: M;
  effort?: CompactThinking;
}

export type CompactUsage = Pi.CompactionResult["usage"];
export type Payload = Record<string, unknown>;
export type Files = {
  readFiles: string[];
  modifiedFiles: string[];
  unverifiedFiles?: string[];
};

export interface Snapshot {
  leafId: string;
  payload: Payload;
  at: number;
  model: string;
  thinking: string;
}

export interface Stat {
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

export interface Verdict {
  why?: string;
  warn?: "ttl" | "c-vs-model";
}

export interface FoldTurn {
  startId: string;
  endId: string;
  entryIds: string[];
  excerpt: string;
  replyExcerpt?: string;
  chars: number;
  tokens: number;
  group: number;
  toolCalls: number;
}

export interface FoldSpan {
  group: number;
  startId: string;
  endId: string;
  turnCount: number;
  entryCount: number;
  tokens: number;
}

export interface FoldRecord {
  focus?: import("./focus.ts").FocusRef[];
  focusReceipt?: { id: string; fingerprint: string };
  suspend?: string;
  retained?: string[];
  lesson?: string;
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

export interface PendingFold {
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

// ───────────────────────── Shared Pure Helpers ─────────────────────────

export const isRecord = (v: unknown): v is Payload =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const TERMINAL_OK_STATUSES = new Set(["completed", "succeeded", "done", "ok"]);
const WRITE_TOOLS = new Set([
  "write", "edit", "apply_patch", "replace", "replace_match", "insert", "copy", "move", "undo_last_change",
]);
const UNRESOLVED_STATUSES = new Set([
  "pending",
  "scheduled",
  "running",
  "unknown",
  "queued",
  "partial",
  "unfinished",
  "aborted",
  "cancelled",
  "canceled",
]);
const FAILED_STATUSES = new Set(["failed", "error"]);

const NON_UNCERTAIN_ERROR_RE =
  /^(?:Error:\s*)?(?:unknown (?:option|flag|argument|parameter|command|file extension)|invalid (?:option|flag|argument|parameter|timeout|value)|validation failed for tool)/i;
const UNCERTAIN_ERROR_RE =
  /\b(?:timed?\s*out|timeout|aborted|cancell?ed)\b|\b(?:outcome|status|state|result)\s*[:=]?\s*unknown\b|\bunknown\s+(?:outcome|status|state)\b|超时|状态不明|结果未知|写入结果未知/i;

export type ToolOutcome = "confirmed" | "failed" | "unresolved";

export const TASK_NOTIFICATION = "pi-background-task-notification";

// Neither a launch receipt nor a running/queued poll confirms completion.
export function backgroundAgentId(result: { toolName?: unknown; details?: unknown }): string | undefined {
  const d = result.details;
  if (!isRecord(d) || typeof d.agentId !== "string" || !d.agentId) return;
  if (result.toolName === "subagent" && d.status === "background") return d.agentId;
  if (result.toolName === "get_subagent_result" &&
      (d.status === "running" || d.status === "queued")) return d.agentId;
}

export function classifyNestedCallStatus(status: unknown): ToolOutcome {
  if (status === "ok") return "confirmed";
  if (status === "error") return "failed";
  return "unresolved";
}

/**
 * Single source of truth for classifying tool results across file tracking,
 * tool-group protection, and post-compaction recovery.
 * Priority: explicit unresolved > unresolved background (unless any metadata
 * reports a terminal status) > uncertain error text > explicit failure > confirmed.
 */
export function classifyToolResult(
  result: Payload,
  callArgs?: Payload,
): ToolOutcome {
  const details = isRecord(result.details) ? result.details : {};
  const structured = isRecord(result.structuredContent)
    ? result.structuredContent
    : {};
  // A non-error launch acknowledgement is not proof that a write finished.
  // Do not interpret e.g. numeric HTTP status codes on unrelated tools.
  const write = WRITE_TOOLS.has(String(result.toolName));
  const metas = write ? [result, details, structured] : [details, structured];

  // 1. Explicit unresolved flags or statuses always win.
  if (backgroundAgentId(result)) return "unresolved";
  // A pwsh supervisor can disappear without observing the command exit.
  if (result.toolName === "pwsh" && (details.status === "starting" ||
      (details.version === 1 && details.status === "failed" && !Number.isInteger(details.exitCode))))
    return "unresolved";
  for (const m of metas) {
    const status = typeof m.status === "string" ? m.status.toLowerCase() : "";
    if (
      m.pending ||
      m.running ||
      m.partial ||
      m.complete === false ||
      UNRESOLVED_STATUSES.has(status) ||
      (write && m.status !== undefined && !TERMINAL_OK_STATUSES.has(status) && !FAILED_STATUSES.has(status)) ||
      (write && isRecord(m.batch) && m.batch.last === false)
    )
      return "unresolved";
  }
  const nested = result.nestedCalls;
  if (
    isRecord(nested) &&
    (nested.complete === false ||
      (Array.isArray(nested.calls) &&
        nested.calls.some(
          (c) =>
            !isRecord(c) ||
            classifyNestedCallStatus(c.status) === "unresolved",
        )))
  )
    return "unresolved";

  // 2. Background/async flags remain unresolved unless any metadata reports a terminal status.
  const hasTerminalOk = metas.some(
    (m) =>
      typeof m.status === "string" &&
      TERMINAL_OK_STATUSES.has(m.status.toLowerCase()),
  );
  const hasTerminalFail = metas.some(
    (m) =>
      typeof m.status === "string" &&
      FAILED_STATUSES.has(m.status.toLowerCase()),
  );
  const hasBackground =
    Boolean(callArgs?.async || callArgs?.background) ||
    metas.some((m) => Boolean(m.background || m.async || m.mode === "background"));
  if (hasBackground && !hasTerminalOk && !hasTerminalFail) {
    if (
      result.isError === true &&
      NON_UNCERTAIN_ERROR_RE.test(messageText(result).trim())
    )
      return "failed";
    return "unresolved";
  }

  // 3. Error text fallback for uncertain execution outcomes (excluding CLI/arg validation errors).
  if (result.isError === true) {
    // Passing Node test names can describe cancellation or timeout scenarios.
    let errText = messageText(result).replace(/^ℹ cancelled 0\r?$/gm, "").trim();
    if (result.toolName === "bash" || result.toolName === "powershell" || result.toolName === "pwsh")
      errText = errText.replace(/^✔ [^\r\n]+ \([\d.]+ms\)\r?$/gm, "").trim();
    if (!NON_UNCERTAIN_ERROR_RE.test(errText) && UNCERTAIN_ERROR_RE.test(errText))
      return "unresolved";
    return "failed";
  }

  // 4. Explicit failure indicators in metadata.
  if (
    hasTerminalFail ||
    metas.some(
      (m) =>
        m.error ||
        m.isError ||
        m.success === false ||
        m.ok === false ||
        (typeof m.exitCode === "number" && m.exitCode !== 0),
    )
  )
    return "failed";

  // 5. Absent `isError: false` cannot confirm completion.
  if (result.isError !== false) return "unresolved";

  return "confirmed";
}

export const strings = (x: unknown): string[] =>
  Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : [];

export const modelKey = (
  model: { provider: string; id: string } | undefined,
): string => (model ? `${model.provider}/${model.id}` : "");

/**
 * 原生 Codex（openai-codex / openai-codex-responses）默认由 pi-codex-native 执行远端压缩：
 * 自动压缩、默认 `/compact` 与 `/compact -codex` 交给 pi-codex-native；
 * 手动 `/compact -c` / `-nc` 与 `/fold`（含上下文折叠工具）由本扩展处理。
 */
export const isNativeCodex = (
  model: { provider: string; api?: string } | undefined,
): boolean =>
  model?.provider === "openai-codex" && model.api === "openai-codex-responses";

export const CODEX_COMPACTION_STRATEGY = "openai-responses-compaction-v2";
export const CODEX_COMPACTION_SHIM_SUMMARY =
  "[OpenAI native compaction checkpoint]";

export function isNativeCodexCompaction(entry: unknown): boolean {
  if (!isRecord(entry) || entry.type !== "compaction") return false;
  return (
    isRecord(entry.details) &&
    entry.details.strategy === CODEX_COMPACTION_STRATEGY &&
    Array.isArray(entry.details.compactedWindow) &&
    entry.details.compactedWindow.length > 0
  );
}

export function isOpaqueCodexCheckpoint(entry: unknown): boolean {
  if (!isRecord(entry) || entry.type !== "compaction") return false;
  const summary = typeof entry.summary === "string" ? entry.summary.trim() : "";
  if (summary === CODEX_COMPACTION_SHIM_SUMMARY) return true;
  return isNativeCodexCompaction(entry) && !summary;
}

export function messageText(message: unknown): string {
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

// Use the same projected text and length limit for the parent lookup and the
// standalone reader. A fold can replace a user turn with an agent synopsis.
export function handoffMessage(entry: Pi.SessionProjection["entries"][number]) {
  const message = entry.messages.find(m => m.role === "user" || m.role === "assistant");
  if (!message || entry.sourceEntry.type !== "message") return;
  const text = typeof message.content === "string" ? message.content :
    message.content.filter(part => part.type === "text").map(part => part.text).join("\n");
  if (!text.trim() || text.startsWith("[Folded context: synopsis/")) return;
  const excerpt = text.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, "");
  return { id: entry.sourceEntry.id, role: message.role, text: excerpt, truncated: text.length > excerpt.length };
}

export function mergeFiles(
  prev: unknown,
  read: Iterable<string>,
  modified: Iterable<string>,
  unverified?: Iterable<string>,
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
  const unverifiedSet = new Set([
    ...strings(previous.unverifiedFiles),
    ...(unverified ?? []),
  ]);
  const files: Files = {
    readFiles: [...readSet].sort(),
    modifiedFiles: [...modifiedSet].sort(),
  };
  if (unverifiedSet.size) files.unverifiedFiles = [...unverifiedSet].sort();
  return files;
}

/** Same tags pi writes, so a later native compaction can still parse them. */
export function fileSection({ readFiles, modifiedFiles }: Files): string {
  const sections: string[] = [];
  if (readFiles.length)
    sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
  if (modifiedFiles.length)
    sections.push(
      `<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`,
    );
  return sections.length ? `\n\n${sections.join("\n\n")}` : "";
}

/** Remove only the suffix Pi appended from this compact() result's details. */
export function stripFileSections(text: string, files: Files): string {
  const suffix = fileSection(files);
  return suffix && text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;
}

export const toolText = (text: string) => [{ type: "text" as const, text }];

export const toolErr = (err: unknown) => ({
  content: toolText(
    `Error: ${err instanceof Error ? err.message : String(err)}`,
  ),
  details: undefined,
  isError: true,
});
