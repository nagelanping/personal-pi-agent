import { createHash } from "node:crypto";
import type {
  SessionBoundaryDraft,
  SessionEntry,
  SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { isRecord } from "./shared.ts";
import { archivedContent } from "./archive-arguments.ts";
import {
  address,
  publicRow,
  projectionVersions,
  type Source,
} from "./sources.ts";

const WORKSET = "context-manager.workset";
type Kind = "preview" | "fold";
type Edit = { id: string; content: unknown[] };
type Result = Extract<SessionEntry, { type: "message" }>;
export const fingerprint = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const named = (s: unknown): s is string => typeof s === "string" && !!s.trim();
function text(content: unknown): content is unknown[] {
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every(
      (b) => isRecord(b) && b.type === "text" && typeof b.text === "string",
    )
  );
}
function evidence(entry: Result, content: unknown[]) {
  const row = publicRow(entry);
  if (!row) throw Error("Unavailable source");
  const message = { ...entry.message, content };
  const version = projectionVersions({
    entries: [{ sourceEntry: entry, messages: [message] }],
  } as SessionProjection)(entry.id);
  return {
    sources: row.blocks.map((b) => address(row, b, version)),
    originalFingerprint: fingerprint(entry.message),
    projectionFingerprint: fingerprint(message),
  };
}
function visible(projection: SessionProjection) {
  const messages = new Map<string, unknown>();
  for (const { sourceEntry, messages: items } of projection.entries) {
    const id = sourceEntry.id;
    messages.set(
      id,
      messages.has(id) || items.length !== 1 ? undefined : items[0],
    );
  }
  return messages;
}
function validKind(kind: unknown, synopsis: unknown) {
  return kind === "fold"
    ? named(synopsis)
    : kind === "preview" && synopsis === undefined;
}

// v2 adds whole assistant entries to a fold. The only permitted replacement is
// reproducible from the original call blocks and this operation's own results.
function pairedResults(entries: ReadonlyMap<string, SessionEntry>, ids: Iterable<string>) {
  const paired = new Map<string, Record<string, unknown>>();
  for (const id of ids) {
    const entry = entries.get(id);
    if (entry?.type !== "message" || entry.message.role !== "toolResult") continue;
    const m = entry.message;
    if (paired.has(m.toolCallId)) return;
    if (isRecord(m)) paired.set(m.toolCallId, m);
  }
  return paired;
}

function validAssistantEdit(entry: Result, paired: ReturnType<typeof pairedResults>, content: unknown) {
  const expected = paired && archivedContent(entry, paired);
  return !!expected && Array.isArray(content) && fingerprint(expected) === fingerprint(content);
}

export function makeOperation(
  branch: readonly SessionEntry[],
  projection: SessionProjection,
  opId: string,
  kind: Kind,
  edits: Edit[],
  synopsis?: string,
  state = operationState(branch, projection),
) {
  const { seen, owned, blocked } = state;
  if (
    !named(opId) ||
    seen.has(opId) ||
    !validKind(kind, synopsis) ||
    !edits.length ||
    new Set(edits.map((e) => e.id)).size !== edits.length
  )
    throw Error("Invalid or duplicate workset operation");
  const entries = new Map(branch.map((e) => [e.id, e]));
  const messages = visible(projection);
  const sources: Source[] = [];
  const version = edits.some(({id}) => {
    const e = entries.get(id);
    return e?.type === "message" && e.message.role === "assistant";
  }) ? 2 : 1;
  const paired = version === 2 && kind === "fold" ? pairedResults(entries, edits.map(e => e.id)) : undefined;
  const prior = new Set(branch.flatMap(e => e.type === "context_edit" ? [e.targetId] : []));
  const targets = edits.map(({ id, content }) => {
    const entry = entries.get(id),
      message = messages.get(id);
    if (
      !named(id) ||
      entry?.type !== "message" ||
      !isRecord(message) ||
      !Array.isArray(message.content) ||
      (entry.message.role === "assistant"
        ? prior.has(id) || !validAssistantEdit(entry, paired, content)
        : entry.message.role !== "toolResult" || !text(entry.message.content) || !text(content) || !text(message.content)) ||
      blocked.has(id) ||
      (owned.has(id)
        ? kind !== "fold"
        : fingerprint(message) !== fingerprint(entry.message))
    )
      throw Error(`Unsafe workset target ${id}`);
    const { sources: blocks, ...versions } = evidence(entry, message.content);
    sources.push(...blocks);
    return { id, ...versions, replacementFingerprint: fingerprint(content) };
  });
  return {
    type: "custom",
    customType: WORKSET,
    data: { version, opId, kind, sources, targets, synopsis },
  } satisfies SessionBoundaryDraft;
}

export function operationState(
  branch: readonly SessionEntry[],
  projection: SessionProjection,
) {
  const owned = new Set<string>(),
    blocked = new Set<string>(),
    seen = new Set<string>();
  const recent: { opId: string; status: string }[] = [];
  const messages = visible(projection);
  const results = new Map<string, Result>();
  const edits = new Map<string, number>();
  const accepted = new Map<string, number>();
  const latest = new Map<string, number>();
  for (const [i, e] of branch.entries())
    if (e.type === "context_edit") latest.set(e.targetId, i);
  const block = (id: string) => {
    blocked.add(id);
    owned.delete(id);
  };
  for (const [i, e] of branch.entries()) {
    if (e.type === "message" && (e.message.role === "toolResult" || e.message.role === "assistant")) {
      if (results.has(e.id)) block(e.id);
      results.set(e.id, e);
    }
    if (e.type === "context_edit" && results.has(e.targetId)) {
      edits.set(e.targetId, i);
      if (results.get(e.targetId)?.message.role === "toolResult" && accepted.get(e.targetId) !== i) block(e.targetId);
    }
    if (e.type !== "custom" || e.customType !== WORKSET || !isRecord(e.data))
      continue;
    const { version, kind, opId, synopsis, targets, sources } = e.data;
    const ids = new Set<string>();
    for (const item of [targets, sources])
      if (Array.isArray(item))
        for (const t of item) {
          const id = isRecord(t) ? (t.id ?? t.entryId) : t;
          if (named(id)) ids.add(id);
        }
    let valid =
      (version === 1 || (version === 2 && kind === "fold")) &&
      named(opId) &&
      !seen.has(opId) &&
      validKind(kind, synopsis) &&
      ids.size > 0 &&
      Array.isArray(targets) &&
      targets.length === ids.size;
    if (named(opId)) seen.add(opId);
    // Only the contiguous writes emitted by this operation can prove ownership.
    const writes = new Map<string, number>();
    let complete = kind === "preview";
    let missing = false;
    for (let j = i + 1; j < branch.length; j++) {
      const next = branch[j];
      if (next.type === "context_edit") {
        if (!complete || !ids.has(next.targetId) || writes.has(next.targetId)) break;
        writes.set(next.targetId, j);
      } else if (!complete && next.type === "custom") {
        const d = next.data;
        if (
          next.customType === "context-manager.fold" &&
          isRecord(d) &&
          d.version === 1 &&
          d.opId === opId &&
          d.name === synopsis &&
          typeof d.core === "string" &&
          typeof d.body === "string" &&
          Array.isArray(d.targetIds) &&
          d.targetIds.length === ids.size &&
          new Set(d.targetIds).size === ids.size &&
          d.targetIds.every(id => ids.has(id))
        )
          complete = true;
        else break;
      } else break;
    }
    const expected: Source[] = [];
    const checked = new Set<string>();
    const paired = version === 2 ? pairedResults(results, ids) : undefined;
    if (valid && Array.isArray(targets))
      for (const t of targets) {
        const id = t?.id,
          entry = results.get(id);
        const previous = edits.get(id);
        const before = previous === undefined ? undefined : branch[previous];
        const content =
          before?.type === "context_edit"
            ? before.replacement?.content
            : entry?.message.role === "assistant" || entry?.message.role === "toolResult"
              ? entry.message.content
              : undefined;
        const assistant = entry?.message.role === "assistant";
        if (
          !entry ||
          !publicRow(entry) ||
          blocked.has(id) ||
          checked.has(id) ||
          !Array.isArray(content) ||
          (assistant ? !paired || !!before : entry.message.role !== "toolResult" || !text(entry.message.content) || !text(content)) ||
          (before && (!owned.has(id) || kind !== "fold"))
        ) {
          valid = false;
          break;
        }
        checked.add(id);
        const ev = evidence(entry, content);
        expected.push(...ev.sources);
        if (
          t.originalFingerprint !== ev.originalFingerprint ||
          t.projectionFingerprint !== ev.projectionFingerprint ||
          !named(t.replacementFingerprint)
        ) {
          valid = false;
          break;
        }
        const index = writes.get(id);
        if (index === undefined) {
          missing = true;
          continue;
        }
        const edit = branch[index];
        const replacement =
          edit.type === "context_edit" ? edit.replacement?.content : null;
        if (
          (assistant ? !validAssistantEdit(entry, paired, replacement) : !text(replacement)) ||
          fingerprint(replacement) !== t.replacementFingerprint
        ) {
          valid = false;
          break;
        }
        // Only the last edit contributes to the current projection. Older previews
        // may have been legitimately folded on this same branch.
        if (latest.get(id) === index) {
          const message = messages.get(id);
          if (
            !message ||
            fingerprint(message) !==
              fingerprint({ ...entry.message, content: replacement })
          )
            missing = true;
        }
      }
    valid = valid && JSON.stringify(expected) === JSON.stringify(sources);
    const status = !valid
      ? "rejected"
      : complete && !missing
        ? "applied"
        : "partial";
    if (named(opId)) recent.push({ opId, status });
    for (const id of ids) {
      if (status === "applied" && kind === "preview") {
        owned.add(id);
        accepted.set(id, writes.get(id)!);
      } else block(id);
    }
  }
  return { owned, blocked, seen, recent: recent.reverse() };
}
