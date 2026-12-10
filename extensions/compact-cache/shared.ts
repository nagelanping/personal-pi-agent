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
export type Files = { readFiles: string[]; modifiedFiles: string[] };

export interface Snapshot {
  payload: Payload;
  headers?: Record<string, string | null>;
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

export const strings = (x: unknown): string[] =>
  Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : [];

export const modelKey = (
  model: { provider: string; id: string } | undefined,
): string => (model ? `${model.provider}/${model.id}` : "");

/**
 * pi-codex-native 独占原生 Codex 的远端压缩、请求头与 replay 校验：
 * 本扩展不参与其全量压缩，也禁止对其写入 `context_edit` 折叠（pi-codex-native 的
 * replay parity 校验不识别 `context_edit`，折叠后会在下一次请求直接抛错）。
 */
export const isNativeCodex = (
  model: { provider: string; api?: string } | undefined,
): boolean =>
  model?.provider === "openai-codex" && model.api === "openai-codex-responses";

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

export const stripFileSections = (text: string): string =>
  text
    .replace(/\n*<read-files>[\s\S]*?<\/read-files>/g, "")
    .replace(/\n*<modified-files>[\s\S]*?<\/modified-files>/g, "")
    .trimEnd();

export const toolText = (text: string) => [{ type: "text" as const, text }];

export const toolErr = (err: unknown) => ({
  content: toolText(
    `Error: ${err instanceof Error ? err.message : String(err)}`,
  ),
  details: undefined,
  isError: true,
});
