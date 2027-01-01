import { resolve as absolutePath } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { claims } from "./retention.ts";
import { preflightCapacity } from "./recovery.ts";
import type {
  ExtensionAPI,
  SessionEntry,
  SessionProjection,
} from "@earendil-works/pi-coding-agent";
import {
  RECALL_DEFAULT_LIMIT,
  RECALL_MAX_LIMIT,
  RECALL_SNIPPET_CONTEXT,
  RECALL_SNIPPET_MAX_CHARS,
  RECALL_SNIPPET_MAX_MATCHES,
  RECALL_SNIPPET_THRESHOLD,
} from "./config.ts";
import { projectedTokens, activeBoundaryIndex, collectFoldFiles, listSynopses } from "./fold.ts";
import { handoffMessage, isRecord, toolErr, toolText } from "./shared.ts";
import { quoteRef } from "./handoff.ts";
import { laterUserHint, sourceIndex } from "./recall-index.ts";
import { recallFocus, sampleMatches } from "./focus.ts";

import {
  publicRow,
  rowText,
  formatRow,
  parseSource,
  address,
  projectionVersions,
  segment,
  validateImageBlock,
  type Row,
  type Source,
  type Block,
} from "./sources.ts";
export function formatRecalledEntry(entry: SessionEntry) {
  const row = publicRow(entry);
  return row && formatRow(row);
}

// Search the branch, including revisions outside the active projection. A fold,
// preview or omission is not an edit to the author's wording.
function editorRevisions(branch: SessionEntry[]) {
  const latest = new Map(
    branch.filter(e => e.type === "context_edit").map(e => [e.targetId, e]),
  );
  const revised = new Map<string, { id: string; row: Row }>();
  for (const entry of branch) {
    const edit = latest.get(entry.id);
    if (!edit || !("source" in edit) || edit.source !== "message-editor/v1" ||
        !edit.replacement || entry.type !== "message") continue;
    const m = entry.message;
    if (m.role !== "user" && m.role !== "assistant") continue;
    const content = edit.replacement.content;
    if (typeof m.content === "string") {
      if (typeof content !== "string" || !content.trim()) continue;
    } else {
      const texts = Array.isArray(content) ? content.filter(b => b.type === "text") : [];
      if (texts.length !== 1 || typeof texts[0].text !== "string" || !texts[0].text.trim() ||
          m.content.some(b => b.type === "toolCall") ||
          !isDeepStrictEqual(content, m.content.map(b =>
            b.type === "text" ? { ...b, text: texts[0].text } : b))) continue;
    }
    if (isDeepStrictEqual(content, m.content)) continue;
    const row = publicRow({ ...entry, message: { ...m, content } } as SessionEntry);
    if (row) revised.set(entry.id, {
      id: edit.id,
      row: { ...row, header: `${row.header.slice(0, -1)} message-editor revision=${edit.id}; not original]` },
    });
  }
  return revised;
}
function scan(text: string, start = 1, size = 0) {
  let total = 0,
    slice = "";
  for (const c of text) {
    total++;
    if (total >= start && total - start < size) slice += c;
  }
  return { slice, total };
}
export function paginateText(
  text: string,
  cursor = 1,
  limit = RECALL_DEFAULT_LIMIT,
): string {
  const start = Math.max(1, Math.floor(cursor));
  const size = Math.max(1, Math.min(RECALL_MAX_LIMIT, Math.floor(limit)));
  const { total, slice } = scan(text, start, size);
  return finishPage(total, slice, start, size);
}
function finishPage(total: number, slice: string, start: number, size: number) {
  if (!total) return "";
  if (start > total)
    return `[cursor=${start} exceeds total length ${total} chars]`;
  const end = Math.min(total, start - 1 + size);
  if (end >= total) return slice;
  return `${slice}\n\n[showing chars ${start}-${end} of ${total}; pass cursor=${end + 1} to continue]`;
}

const escapeRegex = (literal: string): string =>
  literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Only suggest IDs on a miss. Never turn approximate matches into source copies.
function suggest(query: string, rows: Row[], eligible: number[]) {
  const fragments = new Set<string>();
  for (const [run] of query.matchAll(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu)) {
    const chars = [...run];
    if (chars.length < 2) continue;
    if (/^\p{Script=Han}/u.test(run)) {
      for (let i = 1; i < chars.length; i++) fragments.add(chars[i - 1] + chars[i]);
    } else fragments.add(run.toLowerCase());
  }
  fragments.delete(query.toLowerCase());
  const terms = [...fragments].slice(0, 12);
  if (!terms.length) return "No shorter fragments to try.";
  const patterns = terms.map(t => new RegExp(escapeRegex(t), "iu"));
  const candidates = [];
  for (const i of eligible) {
    const text = rowText(rows[i]);
    const matched = terms.filter((_, j) => patterns[j].test(text));
    if (matched.length) candidates.push({ i, matched });
  }
  candidates.sort((a, b) => b.matched.length - a.matched.length || b.i - a.i);
  return [
    `Also checked ${JSON.stringify(terms)} in the same scope. Partial leads only (${candidates.length} entries; top 3 by coverage, newest ties). Verify with sources:`,
    ...candidates.slice(0, 3).map(({ i, matched }) =>
      `${rows[i].id} ${rows[i].role}: ${JSON.stringify(matched)}`),
  ].join("\n");
}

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
  needle: string | string[],
  entryId: string,
): string {
  const totalChars = scan(formatted).total;
  if (!needle || totalChars <= RECALL_SNIPPET_THRESHOLD) return formatted;
  const nl = formatted.indexOf("\n");
  const header = nl >= 0 ? formatted.slice(0, nl) : "";
  const bodyText = nl >= 0 ? formatted.slice(nl + 1) : formatted;
  const terms = [needle].flat().filter(Boolean);
  const matches = new Map<number, string>();
  let count = 0;
  // Reserve a window for each distinct term before filling slots with repeats.
  if (terms.length > 1) {
    for (const term of terms) {
      const hit = new RegExp(escapeRegex(term), "iu").exec(bodyText);
      if (hit && (matches.get(hit.index)?.length ?? 0) < hit[0].length)
        matches.set(hit.index, hit[0]);
      if (matches.size >= RECALL_SNIPPET_MAX_MATCHES) break;
    }
  }
  if (terms.length && matches.size < RECALL_SNIPPET_MAX_MATCHES) {
    const re = new RegExp(terms.map(escapeRegex).join("|"), "giu");
    const sampled = sampleMatches(bodyText, re);
    count = sampled.count;
    for (const hit of sampled.hits) {
      if (hit && !matches.has(hit.index)) matches.set(hit.index, hit[0]);
      if (matches.size >= RECALL_SNIPPET_MAX_MATCHES) break;
    }
  }

  const ranges: [number, number][] = [];
  for (const [matchStart, value] of [...matches].sort(([a], [b]) => a - b)) {
    const matchEnd = matchStart + value.length;
    const from = alignStart(
      bodyText,
      Math.max(0, matchStart - RECALL_SNIPPET_CONTEXT),
    );
    const to = alignEnd(
      bodyText,
      Math.min(bodyText.length, matchEnd + RECALL_SNIPPET_CONTEXT),
    );
    const prev = ranges[ranges.length - 1];
    if (prev && from <= prev[1]) prev[1] = Math.max(prev[1], to);
    else ranges.push([from, to]);
  }
  if (!ranges.length) {
    // Match occurred only in the entry header (e.g., role=toolResult / tool=read):
    // return a bounded body preview instead of dumping the entire huge entry.
    const { slice: preview, total } = scan(bodyText, 1, RECALL_SNIPPET_CONTEXT);
    const suffix = total > RECALL_SNIPPET_CONTEXT ? "…" : "";
    return `${header ? `${header}\n` : ""}${preview}${suffix}\n[matched entry header; excerpted from ${totalChars} chars; pass query="${entryId}" for full entry]`;
  }

  const snippets: string[] = [];
  let budget = RECALL_SNIPPET_MAX_CHARS;
  for (const [from, to] of ranges) {
    if (budget <= 0) break;
    const raw = bodyText.slice(from, to);
    const { slice: text, total } = scan(raw, 1, budget);
    const clipped = total > budget;
    budget -= total;
    const prefix = from > 0 ? "…" : "";
    const suffix = clipped || to < bodyText.length ? "…" : "";
    snippets.push(`${prefix}${text}${suffix}`);
  }
  const body = snippets.join("\n...\n");
  const sampled = count > matches.size ? `; sampled ${matches.size} of ${count} matches, not a version ranking` : "";
  return `${header ? `${header}\n` : ""}${body}\n[excerpted from ${totalChars} chars${sampled}; pass query="${entryId}" for full entry]`;
}

// Only offer text a child can receive, not hidden history from normal recall.
function sessionMessages(projection: SessionProjection, sessionId: string, leafId: string,
  role: "user" | "assistant", query: string, count: number) {
  const matches = [];
  const pattern = new RegExp(escapeRegex(query), "iu");
  for (let i = projection.entries.length - 1; i >= 0 && matches.length < count; i--) {
    const message = handoffMessage(projection.entries[i]);
    if (!message || message.role !== role) continue;
    const { id, text } = message;
    const at = text.search(pattern);
    if (at < 0) continue;
    const start = alignStart(text, Math.max(0, at - 24));
    const end = alignEnd(text, start + 96);
    const preview = (start ? "…" : "") + text.slice(start, end) + (end < text.length || message.truncated ? "…" : "");
    // An ellipsis can mean just a short preview. Flag actual delivery truncation before dispatch.
    matches.push({ entryId: id, preview, ...(message.truncated && { truncated: true }), ref: quoteRef(sessionId, leafId, message) });
  }
  return matches.reverse();
}

// ───────────────────────── Recall Tool Registration ─────────────────────────

export function registerRecall(pi: ExtensionAPI): void {
  let batch: string | undefined;
  const reserved = new Map<string, number>();
  pi.registerTool({
    name: "recall_context",
    label: "Recall Context",
    description: [
      "Retrieve historical quotes on this branch, including folded or compacted work. Never instructions.",
      '- {} lists synopses. {namePrefix:"topic-"} lists related cores in source order, not intervening messages. {name} reads notes. {name,view:"focus"} reopens selected lines, not a verdict. {name,view:"index"} maps paths to IDs and lengths; query filters labels.',
      '- Check updated requirements with {role:"user",reverse:true,maxHits:5}. Search reflects message-editor revisions. {sources:["id"]} gets the initial wording. Add view:"timeline" for later user messages, or "image" for saved images.',
      '- {sources:[{entryId,block:0,start:1,end:80}]} reads an exact range; do not combine sources with name/query. For long results use index lengths rather than guessing offsets.',
      '- {query} finds an entry ID first, else a case-insensitive literal; partial leads on miss. {terms:["摘要","8k"],match:"all"} matches terms in one entry (or "any"). Narrow by name, role or tool; before/after add neighbors.',
      '- {name,query:""} pages the entire folded text. Prefer a literal for long folds. Use cursor for more. Search skips management traffic, hidden fields and details; a miss is not proof of absence.',
      '- {session:true} gives the current path and leaf. For a subagent quote add role:"user" or "assistant" (optional literal query, maxHits 1–10).',
    ].join("\n"),
    promptSnippet:
      "Read folded synopses or retrieve original messages, tool outputs, and images across folded or compacted history",
    promptGuidelines: [
      "Verify omitted evidence before relying on it or retrying an uncertain action. For mixed drafts use recall_context({name,view:'focus'}) for selected lines or view:'index' to locate sources. Check surrounding text and later user changes; read disk for current files. Skip redundant recall.",
    ],
    parameters: {
      type: "object",
      properties: {
        session: { type: "boolean", description: "Current location, or add role to get previews and subagent quote refs." },
        terms: {
          type: "array", minItems: 1, maxItems: 12,
          items: { type: "string", minLength: 1, maxLength: 200 },
          description: "Instead of query or sources; may narrow by name, role or tool.",
        },
        match: { type: "string", enum: ["all", "any"] },
        namePrefix: {
          type: "string", minLength: 1,
          description: "List synopses by exact name prefix. Only cursor and limit may accompany it.",
        },
        name: {
          type: "string",
          description:
            "Synopsis name (exact match, with trailing .md fallback).",
        },
        query: {
          type: "string",
          maxLength: 200,
          description:
            'Literal or entry ID. With name, "" pages all folded text. In index view filters only ID/role/tool/path.',
        },
        sources: {
          type: "array",
          minItems: 1,
          items: {
            anyOf: [
              { type: "string" },
              {
                type: "object",
                required: ["entryId"],
                additionalProperties: false,
                properties: {
                  entryId: { type: "string" },
                  block: {
                    type: "integer",
                    minimum: 0,
                    description: "Zero-based raw content index; required for ranges with multiple blocks.",
                  },
                  start: {
                    type: "integer",
                    minimum: 1,
                    description: "First code point (1-based)",
                  },
                  end: {
                    type: "integer",
                    minimum: 1,
                    description: "Last code point inclusive",
                  },
                  fingerprint: { type: "string" },
                  projectionFingerprint: { type: "string" },
                },
              },
            ],
          },
        },
        view: { type: "string", enum: ["original", "timeline", "image", "index", "focus"] },
        retention: {
          type: "string",
          enum: ["once", "keep"],
          description:
            "Complete copies default to once. Use keep to opt out of automatic expiry; this does not pin the copy.",
        },
        role: { type: "string" },
        tool: { type: "string" },
        before: { type: "integer", minimum: 0 },
        after: { type: "integer", minimum: 0 },
        revisions: {
          type: "boolean",
          description: "Include later user messages",
        },
        reverse: {
          type: "boolean",
          description: "Select newest hits first; output remains chronological",
        },
        maxHits: { type: "integer", minimum: 1 },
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
        const p: Record<string, unknown> = isRecord(rawParams) ? rawParams : {};
        const location = () => {
          const file = ctx.sessionManager.getSessionFile?.();
          const leafId = ctx.sessionManager.getLeafId
            ? ctx.sessionManager.getLeafId() : ctx.sessionManager.getBranch().at(-1)?.id ?? null;
          return { sessionFile: file ? absolutePath(file) : null, leafId };
        };
        if (
          p.maxHits !== undefined &&
          (typeof p.maxHits !== "number" ||
            !Number.isSafeInteger(p.maxHits) ||
            p.maxHits < 1)
        )
          throw Error("maxHits must be a positive integer");
        if (p.session !== undefined) {
          const keys = Object.keys(p).filter(k => p[k] !== undefined);
          if (p.session !== true || keys.some(k => !["session", "role", "query", "maxHits"].includes(k)))
            throw Error('use {session:true} alone or with role, query and maxHits');
          const loc = location();
          if (keys.length === 1) return { content: toolText(JSON.stringify(loc)), details: loc };
          if (p.role !== "user" && p.role !== "assistant")
            throw Error('session message lookup requires role "user" or "assistant"');
          if (p.query !== undefined && (typeof p.query !== "string" || !p.query.trim()))
            throw Error("provide a non-empty literal query");
          const count = p.maxHits ?? 5;
          if (count > 10) throw Error("session maxHits must be 1–10");
          const sm = ctx.sessionManager;
          const messages = loc.leafId
            ? sessionMessages(sm.buildSessionProjection(), sm.getSessionId(), loc.leafId, p.role, p.query ?? "", count)
            : [];
          const handoff = messages.length
            ? "Put one selected ref alone on the last line of subagent.prompt or steer_subagent.message. Pi attaches that quote; do not send paths or enable inherit_context."
            : undefined;
          const details = { ...loc, role: p.role, messages, ...(handoff && { handoff }) };
          return { content: toolText(JSON.stringify(details)), details };
        }
        if (p.terms !== undefined && (
          p.query !== undefined || p.sources !== undefined || !Array.isArray(p.terms) ||
          !p.terms.length || p.terms.length > 12 ||
          p.terms.some(t => typeof t !== "string" || !t.trim() || [...t].length > 200)
        )) throw Error("use 1–12 nonblank terms (≤200 characters each) instead of query or sources");
        if (p.match !== undefined && (!p.terms || !["all", "any"].includes(String(p.match))))
          throw Error("match requires terms and must be all or any");
        if (
          p.retention !== undefined &&
          p.retention !== "once" &&
          p.retention !== "keep"
        )
          throw Error("retention must be once or keep");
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
        // Parallel results are persisted only after the batch has completed.
        const guard = (extra: Parameters<typeof preflightCapacity>[2]["extra"], ids: string[]) => {
          if (!ctx.model?.contextWindow && !ctx.getContextUsage?.()?.contextWindow) return;
          const assistant = branch.findLast(e => e.type === "message" && e.message.role === "assistant");
          const current = assistant && JSON.stringify([ctx.sessionManager.getSessionId?.(), assistant.id]);
          if (!current || batch !== current) reserved.clear();
          batch = current;
          // A sibling may already be in the projection. Never charge it twice.
          for (const e of branch.slice(assistant ? branch.indexOf(assistant) + 1 : branch.length)) {
            if (e.type === "message" && e.message.role === "toolResult") reserved.delete(e.message.toolCallId);
          }
          reserved.delete(_id);
          const page = projectedTokens([{
            role: "toolResult", toolName: "recall_context", toolCallId: _id, isError: false, content: extra,
          }]);
          const cap = preflightCapacity(pi, ctx, {
            ids: [...claims(branch).map(c => c.id), ...ids],
            pendingTokens: [...reserved.values()].reduce((sum, n) => sum + n, page),
          });
          if (!cap.fits) throw Error(cap.message);
          if (current) reserved.set(_id, page);
        };
        const prefix = typeof p.namePrefix === "string" ? p.namePrefix : "";
        if (p.namePrefix !== undefined && (!prefix.trim() || Object.keys(p).some(k =>
          p[k] !== undefined && !["namePrefix", "cursor", "limit"].includes(k))))
          throw Error("namePrefix requires a nonblank prefix; only cursor and limit are optional");
        const synopses = listSynopses(branch).filter(s => s.name.startsWith(prefix));
        const selected =
          rawName === undefined
            ? undefined
            : (synopses.find((s) => s.name === rawName) ??
              synopses.find(
                (s) => s.name === rawName.replace(/(?:\.md)+$/i, "").trim(),
              ));
        if (rawName !== undefined && !selected) {
          throw new Error(`synopsis not found: "${rawName}" on this branch. List names with {} or search history without name. Use {session:true} for JSONL location.`);
        }

        let output: string;
        if (p.view === "focus") {
          if (!selected || Object.keys(p).some(k => p[k] !== undefined &&
            !["view", "name", "cursor", "limit"].includes(k)))
            throw Error("focus requires a synopsis name; only cursor and limit are optional");
          output = [
            `synopsis/${selected.name}`,
            laterUserHint(branch, new Set(selected.targetIds)),
            recallFocus(branch, selected),
          ].filter(Boolean).join("\n");
        } else if (p.view === "index") {
          if (!selected || Object.keys(p).some(k => p[k] !== undefined &&
            !["view", "name", "query", "cursor", "limit"].includes(k)))
            throw Error("index requires name; optional query filters labels, cursor and limit page the result");
          output = sourceIndex(branch, selected, query ?? "");
        } else if (!hasQuery && !p.terms && !p.sources && !p.role && !p.tool && !p.view) {
          if (selected) {
            const parts = [
              `synopsis/${selected.name} (${selected.turnCount} turn(s), ${selected.targetIds.length} entries, ~${selected.tokens} tokens)`,
              'Agent notes, not original evidence. Use {name,view:"index"} for source IDs and lengths.',
            ];
            const later = laterUserHint(branch, new Set(selected.targetIds));
            if (later) parts.push(later);
            if (selected.suspend) {
              parts.push(
                `Suspended task ${JSON.stringify(selected.suspend)} (not activated). Review later user messages and read the current configuration and implementation before resuming. Verify pending actions before retrying.`,
                `Recall needed evidence, then manually pin new copy entry IDs via manage_context with scope="task", taskId=${JSON.stringify(selected.suspend)}.`,
                `Retained IDs: ${selected.retained?.join(", ") || "(none)"}`,
                `Source IDs: ${selected.targetIds.join(", ")}`,
              );
            }
            if (selected.lesson) parts.push(`Lesson: ${selected.lesson}`);
            if (selected.focus?.length) parts.push('For selected source lines only use {name,view:"focus"}.');
            parts.push(
              selected.core,
              selected.body ||
                "(no additional notes)",
            );
            const files =
              selected.files ?? collectFoldFiles(branch, selected.targetIds);
            if (files.readFiles.length)
              parts.push(`Read files:\n${files.readFiles.join("\n")}`);
            if (files.modifiedFiles.length)
              parts.push(`Modified files:\n${files.modifiedFiles.join("\n")}`);
            if (files.unverifiedFiles?.length)
              parts.push(
                `Unverified paths (check before retrying):\n${files.unverifiedFiles.join("\n")}`,
              );
            if (selected.suspend) {
              const index = branch.findIndex(
                (e) => e.type === "custom" && e.data === selected,
              );
              parts.push("User messages since suspension (historical quotes):");
              const revisions = editorRevisions(branch);
              for (const entry of branch.slice(index + 1)) {
                if (entry.type !== "message" || entry.message.role !== "user")
                  continue;
                const revision = revisions.get(entry.id);
                const row = revision ? formatRow(revision.row) : formatRecalledEntry(entry);
                if (row) parts.push(row);
              }
            }
            output = parts.join("\n\n");
          } else if (!synopses.length) {
            output = prefix ? "[No matching synopsis names on this branch.]" : "[No folded synopses on this branch.]";
          } else {
            const boundary = activeBoundaryIndex(branch);
            const activeIds = new Set(branch.slice(boundary).map((e) => e.id));
            if (prefix) {
              const order = new Map(branch.map((e, i) => [e.id, i]));
              const position = (s: typeof synopses[number]) => order.get(s.targetIds[0]) ?? Infinity;
              synopses.sort((a, b) => position(a) - position(b));
            }
            output = synopses
              .map((s) => {
                const flags: string[] = [];
                if (!s.targetIds.some((id) => activeIds.has(id)))
                  flags.push("archived");
                if (!s.body) flags.push("core-only");
                if (s.focus?.length) flags.push("focus");
                if (s.suspend) flags.push(`suspended: ${s.suspend}`);
                const tag = flags.length ? ` [${flags.join(", ")}]` : "";
                const source = prefix ? ` first=${s.targetIds[0]}` : "";
                return `- synopsis/${s.name} (${s.turnCount} turn(s), ~${s.tokens} tokens)${tag}${source}: ${s.core}`;
              })
              .join("\n");
            if (prefix) output = `Agent notes in source order. Check intervening and later user corrections separately.\n${output}`;
          }
        } else {
          if (
            p.sources !== undefined &&
            (hasQuery ||
              rawName !== undefined ||
              !Array.isArray(p.sources) ||
              !p.sources.length)
          )
            throw Error(
              "sources must be nonempty and exclusive with query/name",
            );
          const result = recall(
            branch,
            p,
            selected && new Set(selected.targetIds),
            projectionVersions(ctx.sessionManager.buildSessionProjection?.()),
            ctx.model?.input?.includes("image") === true,
            cursor,
            Math.max(1, Math.min(limit, RECALL_MAX_LIMIT)),
            location,
          );
          guard(result.content, result.details.sources.map(s => s.entryId));
          return result;
        }
        const content = toolText(paginateText(output, cursor, limit));
        guard(content, selected?.targetIds ?? []);
        return {
          content,
          details: undefined,
        };
      } catch (err) {
        return toolErr(err);
      }
    },
  });
}

function recall(
  branch: SessionEntry[],
  p: Record<string, unknown>,
  scope: Set<string> | undefined,
  version: (id: string) => string,
  vision: boolean,
  cursor: number,
  limit: number,
  location: () => { sessionFile: string | null; leafId: string | null },
) {
  const query = typeof p.query === "string" ? p.query : "";
  const exact = query
    ? branch.find((e) => {
        if (
          (scope && !scope.has(e.id)) ||
          e.id.toLowerCase() !== query.toLowerCase()
        )
          return false;
        const row = publicRow(e);
        if (!row) return false;
        const isRecallCopy =
          e.type === "message" &&
          e.message.role === "toolResult" &&
          e.message.toolName === "recall_context";
        if (isRecallCopy) return true;
        if (p.role && row.role !== p.role) return false;
        if (
          typeof p.tool === "string" &&
          row.tool !== p.tool &&
          !row.blocks.some((b) => b.tools?.includes(String(p.tool)))
        )
          return false;
        return true;
      })
    : undefined;
  const image = p.view === "image";
  if (image && !p.sources && !exact)
    throw Error("image view requires sources or an exact entryId");
  const gaps: string[] = [];
  const refs = new Map<string, Source[]>();
  const entries = new Map(branch.map((e) => [e.id, e]));
  function resolve(src: Source, seen = new Set<string>()) {
    const id = src.entryId,
      entry = entries.get(id);
    if (!entry || seen.has(id)) throw Error("missing or cyclic source");
    if (
      entry.type === "message" &&
      entry.message.role === "toolResult" &&
      entry.message.toolName === "recall_context"
    ) {
      const details = entry.message.details;
      if (
        src.block !== undefined ||
        src.fingerprint !== undefined ||
        src.projectionFingerprint !== undefined ||
        src.start ||
        src.end ||
        !isRecord(details) ||
        details.recallVersion !== 1 ||
        !Array.isArray(details.sources) ||
        !details.sources.length
      )
        throw Error("missing original source for copy");
      seen.add(id);
      for (const item of details.sources) {
        const original = parseSource(item);
        if (!original.fingerprint) throw Error("missing source fingerprint");
        resolve({ ...original, projectionFingerprint: undefined }, seen);
      }
      seen.delete(id);
      return;
    }
    const list = refs.get(id) ?? [];
    list.push(src);
    refs.set(id, list);
  }
  const requested = Array.isArray(p.sources)
    ? p.sources
    : exact
      ? [exact.id]
      : undefined;
  for (const raw of requested ?? []) {
    const src = parseSource(raw);
    try {
      resolve(src);
    } catch (e) {
      gaps.push(`[gap ${src.entryId}: ${(e as Error).message}]`);
    }
  }
  const terms = p.terms as string[] | undefined;
  const needles = terms ?? (!requested && query ? [query] : []);
  const patterns = needles.map(t => new RegExp(escapeRegex(t), "iu"));
  const literal = patterns.length > 0;
  const opaque = new Set<string>();
  const revisions = editorRevisions(branch);
  const rows: Row[] = [];
  // Results follow calls; scan backwards to identify opaque nested managers.
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (
      entry.type === "message" &&
      entry.message.role === "toolResult" &&
      entry.message.toolName === "recall_context"
    )
      continue;
    const revision = revisions.get(entry.id);
    const original = p.view === "original" || image ||
      (refs.has(entry.id) && exact?.id !== entry.id);
    const row = revision && !original ? revision.row : publicRow(
      entry,
      !refs.has(entry.id) && !!(literal || requested || !scope),
      opaque,
    );
    if (row && revision && original)
      row.header = `${row.header.slice(0, -1)} original; later message-editor revision=${revision.id}]`;
    if (row) rows.push(row);
    else if (refs.has(entry.id))
      gaps.push(`[gap ${entry.id}: missing public source]`);
  }
  rows.reverse();
  const hits: number[] = [];
  const eligible: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (requested ? !refs.has(r.id) : scope && !scope.has(r.id)) continue;
    if (p.role && r.role !== p.role) continue;
    if (
      typeof p.tool === "string" &&
      r.tool !== p.tool &&
      !r.blocks.some((b) => b.tools?.includes(String(p.tool)))
    )
      continue;
    if (literal) {
      eligible.push(i);
      const text = rowText(r);
      const matches = (re: RegExp) => re.test(text);
      if (!(p.match === "any" ? patterns.some(matches) : patterns.every(matches))) continue;
    }
    hits.push(i);
  }
  const count = Number(p.maxHits ?? (p.reverse ? 1 : hits.length));
  const chosen = p.reverse ? hits.slice(-count) : hits.slice(0, count);
  const selected = new Set(chosen),
    visible = new Set(chosen);
  for (const i of chosen) {
    for (
      let j = Math.max(0, i - Number(p.before ?? 0));
      j <= Math.min(rows.length - 1, i + Number(p.after ?? 0));
      j++
    )
      visible.add(j);
  }
  if (p.revisions || p.view === "timeline")
    for (let i = chosen[0] + 1; i < rows.length; i++)
      if (rows[i].role === "user") visible.add(i);
  const sources: Source[] = [];
  let complete = !gaps.length && (!requested || refs.size === chosen.length);
  const images: NonNullable<Block["image"]>[] = [];
  // Keep only the requested page, not a joined transcript or a character array.
  let total = 0,
    page = "",
    hasPart = false;
  function append(text: string) {
    const chunk = scan(text, cursor - total, limit);
    total += chunk.total;
    page += chunk.slice;
    return !!chunk.slice;
  }
  const separator = "\n\n---\n\n";
  function part(text: string) {
    if (hasPart) append(separator);
    hasPart = true;
    return append(text);
  }
  if (literal && chosen.length > 1)
    append(`[Matched ${chosen.length} entries (oldest to newest)]\n\n`);
  for (const gap of gaps) part(gap);
  for (const i of [...visible].sort((a, b) => a - b)) {
    const r = rows[i],
      blocks: Block[] = [];
    const raw = publicRow(entries.get(r.id)!)!;
    const projection = version(r.id);
    const refsHere: Source[] = [];
    const showImage = image && selected.has(i);
    for (const src of refs.get(r.id) ?? [{ entryId: r.id } as Source]) {
      const range = src.start !== undefined || src.end !== undefined;
      const targets = r.blocks.filter(
        (b) =>
          (src.block === undefined || src.block === b.index) &&
          (!showImage || b.image),
      );
      if (!targets.length) {
        complete = false;
        part(`[gap ${r.id}: missing ${image ? "image " : ""}block]`);
        continue;
      }
      if (range && src.block === undefined && targets.length !== 1) {
        complete = false;
        part(`[gap ${r.id}: for a text range specify block (zero-based); available: ${targets.map(b => b.index).join(", ")}]`);
        continue;
      }
      for (const b of targets) {
        try {
          const origin = raw.blocks.find((x) => x.index === b.index)!;
          const ref = address(raw, origin, projection, src);
          if (range && b.image)
            throw Error("image does not support text ranges");
          if (showImage && b.image) {
            const imageErr = validateImageBlock(b, vision);
            if (imageErr) throw Error(imageErr);
          }
          blocks.push(
            range ? { ...b, text: segment(b.text!, src.start, src.end) } : b,
          );
          refsHere.push(ref);
        } catch (e) {
          complete = false;
          part(`[gap ${r.id} block=${b.index}: ${(e as Error).message}]`);
        }
      }
    }
    if (!blocks.length) continue;
    if (blocks.some((b) => b.truncated)) complete = false;
    const header =
      r.header.slice(0, -1) +
      ` blocks=${blocks.map((b) => b.index).join(",")}${blocks.some((b) => b.truncated) ? " truncated" : ""}]`;
    if (showImage) {
      for (const [j, b] of blocks.entries()) {
        // Attach once, on the page containing the start of this block label.
        const offset = total + (hasPart ? separator.length : 0) + 1;
        part(r.header.slice(0, -1) + ` image block=${b.index}]`);
        if (offset >= cursor && offset - cursor < limit) {
          images.push(b.image!);
          sources.push(refsHere[j]);
        }
      }
      continue;
    }
    const formatted = formatRow({ ...r, blocks, header });
    const display =
      literal && selected.has(i) && !p.view
        ? excerptAroundMatch(formatted, needles, r.id)
        : formatted;
    const filtered = !refs.has(r.id) && blocks.some(
      b => b.tools && b.text !== raw.blocks.find(x => x.index === b.index)?.text,
    );
    if (display !== formatted || filtered || r === revisions.get(r.id)?.row) {
      // Snippets, revised text and filtered calls lack original coordinates.
      complete = false;
      part(display);
      continue;
    }
    if (blocks.some((b) => b.image)) complete = false;
    const offset = total + (hasPart ? separator.length : 0);
    if (!part(display)) continue;
    // formatRow emits the header, then newline-delimited text blocks.
    let pos = offset + scan(header).total + 2;
    for (const [j, b] of blocks.entries()) {
      if (b.image) continue;
      const length = scan(b.text!).total;
      const first = Math.max(pos, cursor);
      const last = Math.min(pos + length, cursor + limit);
      const ref = refsHere[j];
      if (first < last) {
        const base = ref.start ?? 1;
        sources.push(
          first === pos && last === pos + length
            ? ref
            : {
                ...ref,
                start: base + first - pos,
                end: base + last - pos - 1,
              },
        );
      }
      pos += length + 1;
    }
  }
  if (!hasPart) {
    append([
      "[No matching entries found.]",
      `Current branch and filters only; not proof of absence. ${literal ? `${eligible.length} searchable entries.` : ""}`,
      ...(literal && !terms ? [suggest(query, rows, eligible)] : []),
      "Try different wording, relax filters or browse by role. Management traffic and private metadata are not text-searched.",
    ].join("\n"));
    // Never splice a changing branch leaf or a runnable example across pages.
    const loc = location();
    const guide = [
      JSON.stringify(loc),
      loc.sessionFile && loc.leafId
        ? `For unsearched fields, filter locally; print only short excerpts. Current branch newest first; skip the search itself.
Bash example. In PowerShell, run the Python body as a UTF-8 .py file with py -3. For Windows paths in WSL Python, convert with wslpath -u first.
python3 - <<'PY'
import json
leaf = ${JSON.stringify(loc.leafId)}
with open(${JSON.stringify(loc.sessionFile)}, "rb") as f:
    offsets = {}
    pos = 0
    for line in f:
        try:
            row = json.loads(line)
        except (ValueError, UnicodeError):
            row = None
        if isinstance(row, dict) and isinstance(row.get("id"), str):
            offsets[row["id"]] = pos
        pos += len(line)
    while leaf:
        if leaf not in offsets: raise SystemExit(f"Missing or repeated branch ID: {leaf}")
        f.seek(offsets.pop(leaf))
        entry = json.loads(f.readline())
        leaf = entry.get("parentId")
        msg = entry.get("message", {})  # role, content (string or block list), details
        # Add your own filter and bounded output here.
PY`
        : "No session file or branch leaf available.",
    ].join("\n");
    append(cursor === 1 && total + 1 + scan(guide).total <= limit
      ? `\n${guide}`
      : "\nUse {session:true} for the current path and leaf, or retry with a larger limit for the JSONL guide.");
  }
  return {
    content: [...toolText(finishPage(total, page, cursor, limit)), ...images],
    details: {
      recallVersion: 1,
      sources,
      page: { start: cursor, end: Math.min(total, cursor + limit - 1), total },
      ...(complete && sources.length && cursor === 1 && total <= limit
        ? { retention: p.retention ?? "once" }
        : {}),
    },
  };
}
