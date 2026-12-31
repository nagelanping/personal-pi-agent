import type { FoldSpan, FoldTurn } from "./shared.ts";
import type { Segment } from "./segments.ts";
import type { SessionProjection } from "@earendil-works/pi-coding-agent";

// These estimates are for choosing work, not the commit-time savings check.
export const SYNOPSIS_OVERHEAD = 250;
export const MIN_RECOMMENDED_SAVINGS = 512;
export const RECOMMENDATION_LIMIT = 8;

const savings = ({ tokens }: { tokens: number }) => Math.max(0, tokens - SYNOPSIS_OVERHEAD);
const worthwhile = (s: { estimatedSavings: number }) => s.estimatedSavings >= MIN_RECOMMENDED_SAVINGS;

// The provider may preserve less (or more) than this prefix. Count each visible
// entry once, starting at the first result or archived call, not the run start.
export function rewriteCosts(projection: SessionProjection, tokens: (messages: readonly unknown[]) => number) {
  const suffix = new Map<string, number>();
  let total = 0;
  for (let i = projection.entries.length - 1; i >= 0; i--) {
    const {sourceEntry, messages} = projection.entries[i];
    total += tokens(messages);
    suffix.set(sourceEntry.id, total);
  }
  return { total, suffix };
}
type Costs = ReturnType<typeof rewriteCosts>;
type Recommendations = ReturnType<ReturnType<typeof foldOptions>["ranked"]>;

/** Page order is frozen while browsing. The status calls themselves grow the
 * suffix, so re-sorting on every page could skip or repeat a close pair. */
const key = (row: Recommendations[number]) =>
  row.kind === "segment" ? row.id : `${row.kind}:${row.startId}:${row.endId}`;

export function orderPage(rows: Recommendations, order?: readonly string[]) {
  if (!order) return {rows, order: rows.map(key)};
  const byId = new Map(rows.map(row => [key(row), row]));
  if (byId.size !== order.length || order.some(id => !byId.has(id)))
    throw Error("recommendations changed; restart with view:'recommended' without plan");
  return {rows: order.map(id => byId.get(id)!), order};
}

// Consecutive small turns can pay for one synopsis together. Never bridge a
// barrier or include a turn that already has its own recommendation.
function turnRanges(turns: FoldTurn[]) {
  const rows = [];
  for (let i = 0; i < turns.length;) {
    const first = turns[i], offset = i++;
    let tokens = first.tokens;
    if (savings(first) < MIN_RECOMMENDED_SAVINGS) {
      while (i < turns.length && turns[i].group === first.group && savings(turns[i]) < MIN_RECOMMENDED_SAVINGS)
        tokens += turns[i++].tokens;
    }
    const estimatedSavings = savings({tokens});
    if (estimatedSavings < MIN_RECOMMENDED_SAVINGS) continue;
    const last = turns[i - 1];
    rows.push({
      kind: first === last ? "turn" as const : "span" as const,
      group: first.group, startId: first.startId, endId: last.endId,
      ...(first === last ? {} : { turnCount: i - offset, inspectAllOffset: offset }),
      estimatedSavings, excerpt: first.excerpt, replyExcerpt: last.replyExcerpt,
    });
  }
  return rows;
}

/** Keep chronological sN handles. A whole turn and its segments are alternatives,
 * never two contributions to the same savings estimate. */
export function foldOptions(history: readonly Segment[], turns: FoldTurn[], spans: FoldSpan[]) {
  const whole = new Map(turns.map(({startId, endId, tokens}) => [startId, {startId, endId, tokens}]));
  let best: { id: string; offset: number; estimatedSavings: number } | undefined;
  const independent: Segment[] = [];
  const alternatives = new Map<string, Segment>();
  const segments = history.map((segment, offset) => {
    const {summary} = segment;
    const wholeTurn = whole.get(summary.request);
    if (wholeTurn) {
      if (summary.estimatedSavings > (alternatives.get(summary.request)?.summary.estimatedSavings ?? 0))
        alternatives.set(summary.request, segment);
      return { ...summary, wholeTurn };
    }
    independent.push(segment);
    if (summary.estimatedSavings > (best?.estimatedSavings ?? 0))
      best = { id: summary.id, offset, estimatedSavings: summary.estimatedSavings };
    return summary;
  });
  const independentSavings = independent.reduce((n, s) => n + s.summary.estimatedSavings, 0);
  const wholeSavings = spans.reduce((n, s) => n + savings(s), 0);
  const ranges = turnRanges(turns);
  return {
    segments, best, independentSegments: independent.length, independentSavings, wholeSavings,
    estimatedSavings: independentSavings + wholeSavings,
    hasRecommendations: (best && worthwhile(best)) || ranges.length > 0,
    ranked(costs: Costs) {
      const rows = [
        ...independent.filter(s => worthwhile(s.summary)).map(s => segmentRow(s, costs)),
        ...ranges.map(row => {
          const alt = row.kind === "turn" && alternatives.get(row.startId);
          return {
            ...row, affectedSuffix: costs.suffix.get(row.startId) ?? costs.total,
            alternative: alt && worthwhile(alt.summary) ? segmentRow(alt, costs) : undefined,
          };
        }),
      ];
      // At equal utility, prefer a shorter affected suffix. Cap the discount at
      // half so a tiny recent log cannot crowd out much larger older work.
      const score = (row: typeof rows[number]) =>
        row.estimatedSavings / (1 + row.affectedSuffix / Math.max(1, costs.total));
      return rows.sort((a, b) => score(b) - score(a));
    },
  };
}

function segmentRow(s: Segment, costs: Costs) {
  const { id, request, run, first, last, results, estimatedSavings, tools, from, to, shortReads } = s.summary;
  const affectedSuffix = Math.max(costs.suffix.get(s.resultIds[0]) ?? costs.total,
    s.edits.length ? costs.suffix.get(s.edits[0].id) ?? costs.total : 0);
  return {
    kind: "segment" as const, id, request, run, first, last, results, estimatedSavings, affectedSuffix,
    tools, from, to: to !== from ? to : undefined, shortReads,
  };
}
