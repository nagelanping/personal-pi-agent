import type {
  ExtensionAPI,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { RECALL_DEFAULT_LIMIT, RECALL_MAX_LIMIT } from "./config.ts";
import { listSynopses } from "./fold.ts";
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

// ───────────────────────── Recall Tool Registration ─────────────────────────

export function registerRecall(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "recall_context",
    label: "Recall Context",
    description: [
      "Read folded synopses or search message text and tool calls on the current session branch, including folded or compacted turns. Images are shown as placeholders.",
      "Call patterns:",
      "- {} -> list all folded synopses on this branch.",
      "- { name } -> read full notes (`core` + `body`) of that synopsis.",
      "- { query } -> literal case-insensitive search (or exact entryId lookup) across branch history.",
      '- { name, query: "" } -> read the text of the turns in that synopsis (or pass a non-empty query to search them).',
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
}
