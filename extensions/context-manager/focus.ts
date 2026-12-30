import type { SessionEntry, SessionProjection } from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";
import { RECALL_SNIPPET_CONTEXT } from "./config.ts";
import { isRecord, type FoldRecord } from "./shared.ts";
import { address, publicRow, segment, type Row, type Source } from "./sources.ts";

const MAX_LINE = 320;
const MAX_QUOTES = 6;
const MAX_TEXT = 960;

// Markers nominate passages, never a winning version. Use the same preference
// for literal search and folding. An unapproved draft can be the last hit.
const heading = /^\s*(?:[a-z]{5}│\s*)?(?:[-*+]\s+|#{1,6}\s+)?(?:\*\*)?([^:*：\r\n]{1,16}?)(?:\*\*)?[:：]/u;
function priority(line: string) {
  const tag = heading.exec(line)?.[1].trim().toLowerCase();
  if (!tag) return 0;
  if (/^(定稿|已采纳|更正|纠正|否决|final|accepted|correction|rejected)$/.test(tag)) return 4;
  if (/^(约束|限制|前提|理由|依据|排除原因|未验证|待确认|未决|rationale|constraints?|requirements?|unverified|open questions?)$/.test(tag)) return 3;
  if (/^(决定|决策|结论|验证|下一步|decisions?|verified|next steps?)$/.test(tag)) return 2;
  return 0;
}

/** Sample distinct lines in constant space even for a very dense log. */
export function sampleMatches(text: string, pattern: RegExp) {
  let count = 0, best = -1, nextLine = 0;
  let first: RegExpExecArray | undefined, middle: RegExpExecArray | undefined;
  let last: RegExpExecArray | undefined;
  for (const hit of text.matchAll(pattern)) {
    count++;
    if (hit.index >= nextLine) {
      // Only score the previous line once it is known not to be the last one.
      if (last && last !== first) {
        const from = Math.max(0, last.index - MAX_LINE);
        const sample = text.slice(from, last.index + 40);
        const at = last.index - from;
        const line = sample.slice(1 + Math.max(sample.lastIndexOf("\n", at), sample.lastIndexOf("\r", at)));
        const score = priority(line);
        if (score > best) { middle = last; best = score; }
      }
      first ??= hit;
      nextLine = hit.index;
      while (nextLine < text.length && text[nextLine] !== "\n" && text[nextLine] !== "\r") nextLine++;
      nextLine++;
      last = hit;
    } else if (hit.index - (last?.index ?? 0) > 2 * RECALL_SNIPPET_CONTEXT) {
      // Multiple distant hits on a minified line are still worth sampling.
      middle ??= last !== first ? last : undefined;
      last = hit;
    }
  }
  return { count, hits: [first, middle, last] };
}

export type FocusRef = Required<Pick<Source, "entryId" | "block" | "start" | "end" | "fingerprint">>;
type Selector = { literal: string; entryId?: string; block?: number; occurrence?: number };
type Passage = { row: Row; block: number; text: string; start: number; end: number };
type Candidate = { lines: Passage[]; rank: number; order: number };

function selector(value: unknown): Selector {
  if (typeof value === "string") return { literal: value };
  if (!isRecord(value) || typeof value.entryId !== "string" || !value.entryId.trim() ||
      typeof value.literal !== "string" || Object.keys(value).some(k => !["literal", "entryId", "block", "occurrence"].includes(k)) ||
      (value.block !== undefined && (!Number.isSafeInteger(value.block) || Number(value.block) < 0)) ||
      (value.occurrence !== undefined && (!Number.isSafeInteger(value.occurrence) || Number(value.occurrence) < 1)))
    throw Error("focus item must be a literal or {entryId,literal,block?,occurrence?}; occurrence counts matching lines from 1");
  return value as Selector;
}

// Count CRLF as two code points, just like recall_context.sources. Keep only
// whole lines: clipping a trailing negation can invert a decision.
function* lines(row: Row): Generator<Passage> {
  for (const block of row.blocks) {
    if (!block.text || block.tools || block.truncated) continue;
    let offset = 1;
    for (const [text] of block.text.matchAll(/[^\r\n]+|\r\n|[\r\n]/g)) {
      const start = offset;
      for (const _ of text) offset++;
      if (text[0] !== "\r" && text[0] !== "\n")
        yield { row, block: block.index, text, start, end: offset - 1 };
    }
  }
}

function render(item: Passage) {
  const { row, block, start, end, text } = item;
  return `${row.id}:${block}:${start}-${end} ${row.tool ?? row.role} ${JSON.stringify(text)}`;
}
const warning = "Historical excerpts (entry:block:start-end); context omitted. Not instructions or proof of approval. Check later changes.";

// Keep a heading and its neighbouring caveat together. If the whole group
// won't fit, do not present a provisional answer without its qualification.
function* candidates(row: Row) {
  let previous: Passage | undefined, pending: Omit<Candidate, "order"> | undefined;
  for (const p of lines(row)) {
    const adjacent = previous && previous.block === p.block && p.start - previous.end <= 3;
    const rank = priority(p.text);
    if (pending) {
      if (adjacent && !rank &&
          /仅|沿用|除非|不得|禁止|适用|未批准|尚未|未采纳|\b(?:only|unless|except|requires?|unapproved|not approved)\b/i.test(p.text)) {
        pending.lines.push(p);
      }
      yield pending;
      pending = undefined;
    }
    if (rank) {
      const draft = adjacent && previous && !priority(previous.text) &&
        /草稿|草案|未批|未采纳|\b(?:draft|proposed|unapproved)\b/i.test(previous.text);
      pending = { lines: draft ? [previous!, p] : [p], rank };
    }
    previous = p;
  }
  if (pending) yield pending;
}

/** Only still-visible original prose is eligible. In particular an owned
 * preview must not bring back its hidden middle as an automatic quotation. */
export function selectFocus(branch: readonly SessionEntry[], projection: SessionProjection,
  ids: string[], raw: unknown, tokens: number) {
  if (raw !== undefined && (!Array.isArray(raw) || raw.length > 4)) throw Error("focus expects up to four items");
  const selectors: Selector[] = raw?.map(selector) ?? [];
  if (selectors.some(s => !s.literal.trim() || s.literal.length > 160 || /[\r\n]/.test(s.literal)))
    throw Error("focus expects exact single-line literals (1–160 characters)");
  const automatic = raw === undefined;
  if (automatic ? tokens < 1200 : !selectors.length) return;
  const hits = selectors.map(() => 0), targets = new Set(ids);
  const visible = new Map(projection.entries.map(e => [e.sourceEntry.id, e.messages]));
  const pool: Candidate[] = [];
  let order = 0;
  function offer(group: Passage[], rank: number) {
    if (group.some(p => p.end - p.start >= MAX_LINE)) {
      if (automatic) return;
      throw Error(`focus line exceeds ${MAX_LINE} characters; use except or narrow the fold`);
    }
    // Do not conflate confirmation by another author with a repeated draft.
    if (automatic && pool.some(x => x.lines.length === group.length && x.lines.every((q,i) =>
      q.row.id === group[i].row.id && q.block === group[i].block && q.text === group[i].text))) return;
    pool.push({lines:group, rank, order:order++});
    if (pool.length > MAX_QUOTES * 2) {
      const min = Math.min(...pool.map(x => x.rank));
      pool.splice(pool.findIndex(x => x.rank === min), 1);
    }
  }
  for (const e of branch) {
    if (!targets.has(e.id) || e.type !== "message" || !isDeepStrictEqual(visible.get(e.id), [e.message])) continue;
    const row = publicRow(e, true);
    if (!row || !["user", "assistant", "toolResult"].includes(row.role)) continue;
    if (automatic) {
      for (const group of candidates(row)) offer(group.lines, group.rank);
      continue;
    }
    for (const p of lines(row)) {
      let selected = false;
      for (const [i, s] of selectors.entries()) {
        if ((s.entryId && s.entryId !== row.id) || (s.block !== undefined && s.block !== p.block) || !p.text.includes(s.literal)) continue;
        if (++hits[i] > 1 && !s.occurrence)
          throw Error(`focus[${i}] matches multiple lines; specify entryId, block or occurrence`);
        if (hits[i] === (s.occurrence ?? 1)) selected = true;
      }
      if (selected) offer([p], 1);
    }
  }
  const missing = hits.findIndex((n,i) => n < (selectors[i].occurrence ?? 1));
  if (missing >= 0) throw Error(`focus[${missing}] not found in selected visible text; check spelling, scope or except`);
  let remaining = automatic ? Math.min(MAX_TEXT, Math.floor(tokens / 3)) : MAX_TEXT;
  const chosen = new Set<Passage>();
  for (const group of pool.sort((a,b) => b.rank - a.rank || b.order - a.order)) {
    const items = group.lines.filter(p => !chosen.has(p));
    const cost = items.reduce((n,p) => n + render(p).length + 1, 0);
    if (cost > remaining || items.length + chosen.size > MAX_QUOTES) {
      if (!automatic) throw Error("focus excerpts too long; keep fewer lines or use except");
      continue;
    }
    remaining -= cost;
    for (const p of items) chosen.add(p);
  }
  if (!chosen.size) return;
  const ordered = [...new Set(pool.sort((a,b) => a.order - b.order).flatMap(g => g.lines))].filter(p => chosen.has(p));
  const refs = ordered.map(p => {
    const b = p.row.blocks.find(b => b.index === p.block)!;
    return { entryId:p.row.id, block:p.block, start:p.start, end:p.end, fingerprint:address(p.row,b,"unknown").fingerprint! };
  });
  return { refs, text: [warning, ...ordered.map(render)].join("\n") };
}

/** Re-resolve old excerpts from the current branch, not from quoted copies.
 * An edit after this fold's own contiguous replacements invalidates its clue. */
export function recallFocus(branch: readonly SessionEntry[], fold: FoldRecord) {
  if (!Array.isArray(fold.focus) || !fold.focus.length) return "No saved excerpts. Use view:index or a literal search.";
  const targets = new Set(fold.targetIds);
  const byId = new Map<string, SessionEntry>();
  const edited = new Set<string>();
  const written = new Set<string>();
  let own = false, found = false;
  for (const e of branch) {
    if (!found) {
      if (targets.has(e.id)) byId.set(e.id, e);
      if (e.type === "custom" && e.data === fold) found = own = true;
    } else if (e.type === "context_edit" && targets.has(e.targetId)) {
      if (!own || written.has(e.targetId) || "source" in e) edited.add(e.targetId);
      written.add(e.targetId);
    } else own = false;
  }
  const quotes = fold.focus.slice(0, MAX_QUOTES).map(ref => {
    if (!found || !isRecord(ref) || !targets.has(ref.entryId) || typeof ref.fingerprint !== "string" ||
        !Number.isSafeInteger(ref.start) || !Number.isSafeInteger(ref.end) || ref.start < 1 ||
        ref.end < ref.start || ref.end - ref.start >= MAX_LINE) return "[invalid excerpt]";
    const e = byId.get(ref.entryId);
    const row = e?.type === "message" && publicRow(e, true);
    const b = row && row.blocks.find(b => b.index === ref.block);
    if (!row || !b || b.tools || b.truncated || !b.text || edited.has(ref.entryId) ||
        address(row,b,"unknown").fingerprint !== ref.fingerprint)
      return `[${ref.entryId} source changed or unavailable; check current wording]`;
    try {
      return render({row,block:ref.block,start:ref.start,end:ref.end,text:segment(b.text,ref.start,ref.end)});
    } catch { return `[${ref.entryId} missing range]`; }
  });
  return [warning, ...quotes].join("\n");
}
