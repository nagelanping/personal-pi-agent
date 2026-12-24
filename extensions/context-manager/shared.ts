import type * as Pi from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { EffortLevel } from "./config.ts";

export type { EffortLevel };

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
const UNRESOLVED_STATUSES = new Set([
  "pending",
  "running",
  "unknown",
  "queued",
  "partial",
  "unfinished",
  "aborted",
  "cancelled",
]);
const FAILED_STATUSES = new Set(["failed", "error"]);

/**
 * Shared metadata classification for tool results (`details` / `structuredContent`).
 * Explicit terminal success takes precedence over `background`/`async` launch flags,
 * while `unknown` is always classified as unresolved.
 */
export function isUnresolvedMeta(
  record: Payload,
  options: { includeBackground?: boolean; includeFailed?: boolean } = {},
): boolean {
  const status = typeof record.status === "string" ? record.status.toLowerCase() : "";
  if (
    record.pending ||
    record.running ||
    record.partial ||
    record.complete === false ||
    UNRESOLVED_STATUSES.has(status)
  )
    return true;
  if (
    options.includeFailed &&
    (record.success === false ||
      record.error ||
      record.isError ||
      record.ok === false ||
      FAILED_STATUSES.has(status))
  )
    return true;
  if (
    options.includeBackground &&
    !TERMINAL_OK_STATUSES.has(status) &&
    (record.background || record.async || record.mode === "background")
  )
    return true;
  return false;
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
