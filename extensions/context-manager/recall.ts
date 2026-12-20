import type {
  ExtensionAPI,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  RECALL_DEFAULT_LIMIT,
  RECALL_MAX_LIMIT,
  RECALL_SNIPPET_CONTEXT,
  RECALL_SNIPPET_MAX_CHARS,
  RECALL_SNIPPET_MAX_MATCHES,
  RECALL_SNIPPET_THRESHOLD,
} from "./config.ts";
import { activeBoundaryIndex, collectFoldFiles, listSynopses } from "./fold.ts";
import { isRecord, messageText, toolErr, toolText } from "./shared.ts";

// ───────────────────────── Recall Formatting & Pagination ─────────────────────────

function describeImages(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const count = content.filter(
    (block) => isRecord(block) && block.type === "image",
  ).length;
  return count ? `\n[${count} image(s) omitted]` : "";
}

export function formatRecalledEntry(entry: SessionEntry): string | undefined {
  const head = `[entry=${entry.id} type=${entry.type} at=${entry.timestamp}]`;
  if (entry.type === "message") {
    const m = entry.message as Record<string, unknown>;
    const role = String(m.role ?? "unknown");
    if (role === "user") {
      return `[entry=${entry.id} role=user at=${entry.timestamp}]\n${messageText(m)}${describeImages(m.content)}`;
    }
    if (role === "assistant") {
      const parts: string[] = [];
      if (Array.isArray(m.content)) {
        for (const b of m.content) {
          if (!isRecord(b)) continue;
          if (b.type === "text" && typeof b.text === "string")
            parts.push(b.text);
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
      return `[entry=${entry.id} role=toolResult tool=${toolName}${isErr} at=${entry.timestamp}]\n${messageText(m)}${describeImages(m.content)}`;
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
    return `${head}\n${content}${describeImages(entry.content)}`;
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

const escapeRegex = (literal: string): string =>
  literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function alignStart(text: string, idx: number): number {
  if (idx <= 0) return 0;
  const code = text.charCodeAt(idx);
  return code >= 0xdc00 && code <= 0xdfff ? idx - 1 : idx;
}

function alignEnd(text: string, idx: number): number {
  if (idx >= text.length) return text.length;
  const code = text.charCodeAt(idx - 1);
  return code >= 0xd800 && code <= 0xdbff ? idx + 1 : idx;
}

/**
 * For long entries matched by a literal search query, return focused windows around the
 * matches so one huge tool output does not drown later search hits in pagination.
 */
export function excerptAroundMatch(
  formatted: string,
  needle: string,
  entryId: string,
): string {
  const totalChars = Array.from(formatted).length;
  if (!needle || totalChars <= RECALL_SNIPPET_THRESHOLD) return formatted;
  const nl = formatted.indexOf("\n");
  const header = nl >= 0 ? formatted.slice(0, nl) : "";
  const bodyText = nl >= 0 ? formatted.slice(nl + 1) : formatted;
  const re = new RegExp(escapeRegex(needle), "giu");

  const ranges: [number, number][] = [];
  let hits = 0;
  let m: RegExpExecArray | null;
  while (hits < RECALL_SNIPPET_MAX_MATCHES && (m = re.exec(bodyText))) {
    hits += 1;
    const matchStart = m.index;
    const matchEnd = m.index + m[0].length;
    const from = alignStart(bodyText, Math.max(0, matchStart - RECALL_SNIPPET_CONTEXT));
    const to = alignEnd(
      bodyText,
      Math.min(bodyText.length, matchEnd + RECALL_SNIPPET_CONTEXT),
    );
    const prev = ranges[ranges.length - 1];
    if (prev && from <= prev[1]) prev[1] = Math.max(prev[1], to);
    else ranges.push([from, to]);
    if (m[0].length === 0) re.lastIndex += 1;
  }
  if (!ranges.length) {
    // Match occurred only in the entry header (e.g., role=toolResult / tool=read):
    // return a bounded body preview instead of dumping the entire huge entry.
    const previewChars = Array.from(bodyText);
    const preview = previewChars.slice(0, RECALL_SNIPPET_CONTEXT).join("");
    const suffix = previewChars.length > RECALL_SNIPPET_CONTEXT ? "…" : "";
    return `${header ? `${header}\n` : ""}${preview}${suffix}\n[matched entry header; excerpted from ${totalChars} chars; pass query="${entryId}" for full entry]`;
  }

  const snippets: string[] = [];
  let budget = RECALL_SNIPPET_MAX_CHARS;
  for (const [from, to] of ranges) {
    if (budget <= 0) break;
    const raw = bodyText.slice(from, to);
    const chars = Array.from(raw);
    const clipped = chars.length > budget;
    const text = clipped ? chars.slice(0, budget).join("") : raw;
    budget -= clipped ? budget : chars.length;
    const prefix = from > 0 ? "…" : "";
    const suffix = clipped || to < bodyText.length ? "…" : "";
    snippets.push(`${prefix}${text}${suffix}`);
  }
  const body = snippets.join("\n...\n");
  return `${header ? `${header}\n` : ""}${body}\n[excerpted from ${totalChars} chars; pass query="${entryId}" for full entry]`;
}

const RECALL_META_TOOLS = new Set(["recall_context", "context_status"]);

function isRecallNoiseEntry(entry: SessionEntry): boolean {
  if (entry.type !== "message") return false;
  const m = entry.message as Record<string, unknown>;
  return (
    m.role === "toolResult" &&
    typeof m.toolName === "string" &&
    RECALL_META_TOOLS.has(m.toolName)
  );
}

// ───────────────────────── Recall Tool Registration ─────────────────────────

export function registerRecall(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "recall_context",
    label: "Recall Context",
    description: [
      "Read folded synopses or search message text and tool calls on the current session branch, including folded or compacted turns. Images are shown as placeholders.",
      "Call patterns:",
      "- {} -> list all folded synopses on this branch.",
      "- { name } -> read synopsis notes (`core`, `body`, and touched files).",
      "- { query } -> literal case-insensitive search (skips prior recall_context/context_status outputs; long entries are excerpted around matches) or exact entryId lookup (returns full entry) across branch history.",
      '- { name, query: "" } -> read the full text of the turns in that synopsis (or pass a non-empty query to search them).',
      "Use `cursor` from the pagination footer to read long outputs across pages.",
    ].join("\n"),
    promptSnippet:
      "Read folded synopses or search earlier message text and tool calls",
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
            'Literal substring or entryId; with name and empty string "", reads the text of the turns in that synopsis.',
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
            const parts = [
              `synopsis/${selected.name} (${selected.turnCount} turn(s), ${selected.targetIds.length} entries, ~${selected.tokens} tokens)`,
              selected.core,
              selected.body ||
                '(no additional notes; pass query="" to read original turns)',
            ];
            const files =
              selected.files ?? collectFoldFiles(branch, selected.targetIds);
            if (files.readFiles.length)
              parts.push(`Read files:\n${files.readFiles.join("\n")}`);
            if (files.modifiedFiles.length)
              parts.push(`Modified files:\n${files.modifiedFiles.join("\n")}`);
            output = parts.join("\n\n");
          } else if (!synopses.length) {
            output = "[No folded synopses on this branch.]";
          } else {
            const boundary = activeBoundaryIndex(branch);
            const activeIds = new Set(branch.slice(boundary).map((e) => e.id));
            output = synopses
              .map((s) => {
                const flags: string[] = [];
                if (!s.targetIds.some((id) => activeIds.has(id)))
                  flags.push("archived");
                if (!s.body) flags.push("core-only");
                const tag = flags.length ? ` [${flags.join(", ")}]` : "";
                return `- synopsis/${s.name} (${s.turnCount} turn(s), ~${s.tokens} tokens)${tag}: ${s.core}`;
              })
              .join("\n");
          }
        } else {
          const targetSet = selected ? new Set(selected.targetIds) : undefined;
          const rawQuery = query!;
          const lowerId = rawQuery.toLowerCase();
          // Exact entryId lookup takes precedence so referencing entries (e.g. prior
          // recall_context outputs) are not mixed into a targeted ID read.
          const exactEntry = rawQuery
            ? branch.find(
                (entry) =>
                  (!targetSet || targetSet.has(entry.id)) &&
                  entry.id.toLowerCase() === lowerId,
              )
            : undefined;
          if (exactEntry) {
            const formatted = formatRecalledEntry(exactEntry);
            output = formatted ?? "[No matching entries found.]";
          } else {
            const searchRe = rawQuery
              ? new RegExp(escapeRegex(rawQuery), "iu")
              : undefined;
            const matched: string[] = [];
            for (const entry of branch) {
              if (targetSet && !targetSet.has(entry.id)) continue;
              if (rawQuery && !targetSet && isRecallNoiseEntry(entry)) continue;
              const formatted = formatRecalledEntry(entry);
              if (!formatted) continue;
              if (rawQuery && !searchRe!.test(formatted)) continue;
              matched.push(
                rawQuery
                  ? excerptAroundMatch(formatted, rawQuery, entry.id)
                  : formatted,
              );
            }
            const header =
              rawQuery && matched.length > 1
                ? `[Matched ${matched.length} entries (oldest to newest)]\n\n`
                : "";
            output = matched.length
              ? `${header}${matched.join("\n\n---\n\n")}`
              : "[No matching entries found.]";
          }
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
}
