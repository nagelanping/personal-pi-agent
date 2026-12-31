import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { SessionEntry, SessionProjection } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { archivedContent } from "./archive-arguments.ts";
import { activeBoundaryIndex, projectedTokens } from "./fold.ts";
import { toolGroups } from "./groups.ts";
import { MIN_RECOMMENDED_SAVINGS, SYNOPSIS_OVERHEAD } from "./recommendations.ts";

// A segment is an explicit alternative to result-only g IDs. The model decides
// whether the work is finished. Cut long runs without enumerating subranges.
const MAX_STEPS = 32;
const TARGET_TOKENS = 32_000;

export type ArgumentEdit = { id: string; content: AssistantMessage["content"] };

export interface Segment {
  summary: {
    id: string; request: string; run: string; first: string; last: string;
    steps: number; results: number; resultTokens: number; argumentSavings: number; estimatedSavings: number;
    tools: string[]; from?: string; to?: string;
    shortReads?: { id: string; path: string }[];
  };
  resultIds: string[];
  costs: Map<string, number>;
  steps: string[];
  edits: (ArgumentEdit & { batch: string[]; savings: number })[];
  version: string;
}

export function segments(
  branch: readonly SessionEntry[], projection: SessionProjection,
  owned: ReadonlySet<string>, blocked: ReadonlySet<string>, cue: (args: unknown) => string | undefined,
): Segment[] {
  const batches = toolGroups(branch, projection, owned, blocked, "segments");
  const byAssistant = new Map(batches.map(g => [g.assistantId, g.items]));
  const visible = new Map(projection.entries.map(e => [e.sourceEntry.id, e.messages]));
  const order = new Map(projection.entries.map((e, i) => [e.sourceEntry.id, i]));
  const edited = new Set(branch.flatMap(e => e.type === "context_edit" ? [e.targetId] : []));
  const start = activeBoundaryIndex(branch);
  let request = branch.slice(0, start).findLast(e => e.type === "message" && e.message.role === "user")?.id;
  const out: Segment[] = [];
  let run: string | undefined, current: Segment | undefined;
  let stubTokens = 0;
  let digest = createHash("sha256");
  function close(split = true) {
    if (current) {
      // The first *visible* result should carry the synopsis even when tools
      // finished in a different order from the original calls.
      current.resultIds.sort((a, b) => order.get(a)! - order.get(b)!);
      const s = current.summary;
      // Rough guidance for choosing a batch, not the actual commit gate.
      s.estimatedSavings = Math.max(0, s.resultTokens + s.argumentSavings - stubTokens - SYNOPSIS_OVERHEAD);
      // Surface a few cheap originals amid much larger results. Length is
      // not a relevance score; the model decides what needs to stay verbatim.
      if (s.estimatedSavings < MIN_RECOMMENDED_SAVINGS || s.results === 1) delete s.shortReads;
      stubTokens = 0;
      current.version = digest.digest("hex");
      out.push(current);
      current = undefined;
      digest = createHash("sha256");
    }
    if (split) run = undefined;
  }
  for (let i = start; i < branch.length; i++) {
    const entry = branch[i];
    if (entry.type !== "message") {
      if (entry.type === "compaction" || entry.type === "branch_summary" || entry.type === "custom_message") close();
      continue;
    }
    const message = entry.message;
    if (message.role === "user") request = entry.id;
    if (message.role === "toolResult") continue; // already checked by the closed-batch scanner
    const batch = byAssistant.get(entry.id);
    if (!request || !batch || edited.has(entry.id) || !isDeepStrictEqual(visible.get(entry.id), [message])) {
      close();
      continue;
    }
    const eligible = batch.filter(item => !item.reason);
    const mixed = eligible.length !== batch.length;
    if (mixed) close();
    if (!eligible.length) continue;
    run ??= entry.id;
    current ??= {
      summary: {
        id: `s${out.length + 1}`, request, run, first: entry.id, last: entry.id,
        steps: 0, results: 0, resultTokens: 0, argumentSavings: 0, estimatedSavings: 0, tools: [],
      },
      resultIds: [], costs: new Map(), steps: [], edits: [], version: "",
    };
    const s = current.summary;
    s.last = entry.id;
    s.steps++;
    current.steps.push(entry.id);
    digest.update(JSON.stringify([request, run, entry.id, message]));
    for (const { id, call, result } of eligible) {
      const views = visible.get(id);
      digest.update(JSON.stringify([id, result, views, owned.has(id)]));
      s.results++;
      const cost = projectedTokens(views);
      current.costs.set(id, cost);
      s.resultTokens += cost;
      stubTokens += projectedTokens([{...result, content: `[Folded ${id}; synopsis/phase]`}]);
      const tool = String(call.name);
      if (s.tools.length < 6 && !s.tools.includes(tool)) s.tools.push(tool);
      const target = cue(call.arguments);
      if (tool === "read" && target && cost <= 160 && (s.shortReads?.length ?? 0) < 3)
        (s.shortReads ??= []).push({ id, path: target });
      s.from ??= target;
      if (target) s.to = target;
      current.resultIds.push(id);
    }
    const content = !mixed && archivedContent(entry, new Map(eligible.map(t => [String(t.call.id), t.result])));
    if (content) {
      const savings = projectedTokens([message]) - projectedTokens([{ ...message, content }]);
      if (savings > 0) {
        s.argumentSavings += savings;
        current.edits.push({ id: entry.id, content, savings, batch: eligible.map(t => t.id) });
      }
    }
    if (mixed || s.steps >= MAX_STEPS || s.resultTokens + s.argumentSavings >= TARGET_TOKENS) close(mixed);
  }
  close();
  return out;
}

export function selectSegments(original: Segment[], fresh: Segment[], targets: unknown[], except: unknown[]) {
  const ids = new Set(targets);
  const selected = original.filter(s => ids.has(s.summary.id));
  const first = selected[0];
  const start = original.indexOf(first);
  if (!first || selected.length !== targets.length || selected.some((s, i) =>
    s.summary.run !== first.summary.run || original[start + i] !== s))
    throw Error("select adjacent segments of one run, without mixing groups, entries or duplicate IDs");
  const now = new Map(fresh.map(s => [s.summary.first, s]));
  const checked = selected.map(s => {
    const next = now.get(s.summary.first);
    if (next?.version !== s.version) throw Error("stale segment; refresh context_status");
    return next;
  });
  const keep = new Set(except);
  let tokens = 0;
  const skipped: string[] = [];
  const resultIds = checked.flatMap(s => s.resultIds.filter(id => {
    if (keep.has(id)) {
      skipped.push(id);
      return false;
    }
    tokens += s.costs.get(id)!;
    return true;
  }));
  if (skipped.length !== except.length || !resultIds.length)
    throw Error("except must list distinct result IDs in these segments and leave at least one result");
  // Replacing any part of an assistant would also rewrite its kept sibling.
  const edits: ArgumentEdit[] = [];
  for (const s of checked) for (const edit of s.edits) {
    if (edit.batch.some(id => keep.has(id))) continue;
    tokens += edit.savings;
    edits.push({ id: edit.id, content: edit.content });
  }
  return {
    entryIds: [...resultIds, ...edits.map(e => e.id)],
    resultIds, edits, skipped, steps: checked.flatMap(s => s.steps), turnCount: 0, chars: 0, tokens,
  };
}
