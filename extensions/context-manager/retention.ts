import { preflightCapacity } from "./recovery.ts";
import { randomUUID } from "node:crypto";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionBoundaryDraft,
  SessionEntry,
  SessionProjection,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { isRecord, toolErr, toolText } from "./shared.ts";
import { projectionVersions, publicRow } from "./sources.ts";
import { requestVersion } from "./groups.ts";

const customType = "context-manager.retention";
const name = "manage_context";
type Target = { id: string; owner: "agent" | "user"; scope: "branch" | "task"; taskId?: string };
export type Claim = Target & { action: "pin" | "once"; opId: string };
type Item = Target & {
  action: Claim["action"] | "unpin" | "cancel_once" | "drop";
  version: string;
  release?: string;
};
const key = (c: Target) => JSON.stringify([c.id, c.owner, c.scope, c.taskId]);
const valid = (s: unknown): s is string => typeof s === "string" && !!s.trim();

function draft(opId: string, items: object[]): SessionBoundaryDraft {
  return { type: "custom", customType, data: { version: 1, opId, items } };
}
export function expireDraft(items: Claim[]): SessionBoundaryDraft {
  return draft(
    randomUUID(),
    items
      .filter((c) => c.action === "once" && c.owner === "agent")
      .map(({ id, opId, scope, taskId }) => ({ action: "expire", id, opId, scope, taskId })),
  );
}

// Pins and once leases are independent: refreshing one never shortens the other.
function replay(entries: readonly (SessionEntry | SessionBoundaryDraft)[]) {
  const seen = new Set<string>(),
    active = new Map<string, Claim>();
  for (const e of entries) {
    if (e.type === "message" && e.message.role === "toolResult") {
      const m = e.message;
      if (
        m.toolName === "recall_context" &&
        m.isError === false &&
        isRecord(m.details) &&
        m.details.retention === "once"
      ) {
        const c: Claim = {
          id: e.id,
          owner: "agent",
          scope: "branch",
          action: "once",
          opId: "recall:" + e.id,
        };
        active.set("once" + key(c), c);
      }
    }
    if (e.type !== "custom" || e.customType !== customType || !isRecord(e.data)) continue;
    const { version, opId, items } = e.data;
    if (version !== 1 || !valid(opId) || seen.has(opId) || !Array.isArray(items)) continue;
    seen.add(opId);
    for (const item of items) {
      if (!isRecord(item) || !valid(item.id)) continue;
      const { id, owner, scope, taskId, action } = item;
      if (action === "expire") {
        for (const [k, c] of active)
          if (
            c.owner === "agent" && c.action === "once" && c.id === id && c.opId === item.opId &&
            // Legacy expiry records covered all leases for this ID and operation.
            (scope === undefined ? taskId === undefined : c.scope === scope && c.taskId === taskId)
          )
            active.delete(k);
        continue;
      }
      if ((owner !== "agent" && owner !== "user") || (scope !== "branch" && scope !== "task")) continue;
      if (scope === "task" ? !valid(taskId) : taskId !== undefined) continue;
      const target: Target = { id, owner, scope, ...(valid(taskId) ? { taskId } : {}) };
      if (action === "unpin" && item.release === active.get("pin" + key(target))?.opId)
        active.delete("pin" + key(target));
      if (action === "cancel_once" && item.release === active.get("once" + key(target))?.opId)
        active.delete("once" + key(target));
      if (action === "pin" || action === "once")
        active.set(action + key(target), { ...target, action, opId });
    }
  }
  return { seen, active: [...active.values()] };
}
export function claims(branch: readonly SessionEntry[]): Claim[] {
  return replay(branch).active;
}

function versions(branch: readonly SessionEntry[], projection: SessionProjection) {
  const projected = projectionVersions(projection);
  const raw = new Map(branch.map((e) => [e.id, e]));
  return (id: string, action: Item["action"]) => {
    const e = raw.get(id);
    if (!e || e.type !== "message" || !publicRow(e)) throw Error(`Unknown source ${id}`);
    if ((action === "once" || action === "drop") && (e.type !== "message" || e.message.role !== "toolResult"))
      throw Error(`${action} requires tool results`);
    const version = projected(id);
    if (action !== "unpin" && action !== "cancel_once") {
      const original = projectionVersions({
        ...projection,
        entries: [{ sourceEntry: e, messages: [e.message] }],
      })(id);
      if (version === "absent" || original !== version)
        throw Error(`${id}: original not visible; use recall_context first and target the copy`);
    }
    return version;
  };
}

type Pending = {
  callId: string;
  opId: string;
  ancestor: string;
  boundary?: string;
  request?: string;
  session: string;
  items: Item[];
};
function succeeded(p: Pending, event: TurnEndEvent, branch: readonly SessionEntry[]) {
  const index = branch.findIndex((e) => e.id === event.messageEntryId);
  const assistant = branch[index];
  if (
    assistant?.type !== "message" ||
    assistant.message.role !== "assistant" ||
    event.message.role !== "assistant"
  )
    return false;
  for (const m of [assistant.message, event.message]) {
    const calls = m.content.filter((b) => b.type === "toolCall" && b.id === p.callId);
    if (calls.length !== 1 || calls[0].type !== "toolCall" || calls[0].name !== name) return false;
  }
  const results = event.toolResults.filter((r) => r.toolCallId === p.callId);
  const stored = branch
    .slice(index + 1)
    .filter(
      (e) => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === p.callId,
    );
  const e = stored[0];
  if (
    results.length !== 1 ||
    stored.length !== 1 ||
    e.type !== "message" ||
    e.message.role !== "toolResult" ||
    event.toolResultEntryIds.filter((id) => id === e.id).length !== 1
  )
    return false;
  return [results[0], e.message].every(
    (r) => r.toolName === name && r.isError === false && isRecord(r.details) && r.details.opId === p.opId,
  );
}

export function registerRetention(pi: ExtensionAPI, resolve: (plan: string, targets: string[], branch: SessionEntry[]) => string[]) {
  const pending: Pending[] = [];
  pi.registerTool({
    name,
    label: "Manage Context",
    description:
      "Queue visible entry IDs or context_status group IDs with plan. Pin across this branch (default) or a named task (scope task + taskId); unpin only your matching pin. For tool results, once requests one verified use, cancel_once releases your matching once lease (even after compaction), and drop requests removal of unprotected noise. Recall hidden originals first and pin the copy. Use direct calls only.",
    promptSnippet:
      "Pin critical originals across folding/compaction, unpin/cancel_once finished leases, or drop obsolete tool noise",
    promptGuidelines: [
      "Use `manage_context` sparingly: `pin` binding user specs, contracts, or error baselines that must remain verbatim across folds or compaction (prefer `scope: \"task\"` for task-local items and `unpin` when finished), `cancel_once` to release un-expired `once` recall leases you no longer need, and `drop` large obsolete tool results.",
    ],
    parameters: {
      type: "object",
      required: ["ops"],
      additionalProperties: false,
      properties: {
        plan: { type: "string" },
        ops: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["action", "targets"],
            additionalProperties: false,
            properties: {
              action: { type: "string", enum: ["pin", "unpin", "once", "cancel_once", "drop"] },
              targets: { type: "array", minItems: 1, items: { type: "string" } },
              plan: { type: "string" },
              scope: { type: "string", enum: ["branch", "task"] },
              taskId: { type: "string" },
            },
          },
        },
      },
    } as never,
    async execute(callId, params, _signal, _update, ctx) {
      try {
        const raw: Record<string, unknown> = params;
        if (!isRecord(raw) || "owner" in raw || !Array.isArray(raw.ops) || !raw.ops.length)
          throw Error("Expected ops; owner cannot be specified");
        const sm = ctx.sessionManager,
          branch = sm.getBranch(),
          active = claims(branch);
        const projection = sm.buildSessionProjection();
        const version = versions(branch, projection);
        const items: Item[] = [];
        let request: string | undefined;
        for (const op of raw.ops) {
          if (!isRecord(op) || "owner" in op) throw Error("Invalid op; owner cannot be specified");
          const { action, scope = "branch", taskId, targets, plan = raw.plan } = op;
          if (
            action !== "pin" &&
            action !== "unpin" &&
            action !== "once" &&
            action !== "cancel_once" &&
            action !== "drop"
          )
            throw Error("Invalid action");
          if (
            (scope !== "branch" && scope !== "task") ||
            (scope === "task" ? !valid(taskId) : taskId !== undefined)
          )
            throw Error("Only task scope requires taskId");
          if (
            !Array.isArray(targets) ||
            !targets.length ||
            !targets.every(valid) ||
            (plan !== undefined && !valid(plan))
          )
            throw Error("Invalid targets or plan");
          const ids = valid(plan) ? resolve(plan, targets, branch) : targets;
          if (valid(plan)) request ??= requestVersion(branch);
          if (!ids.length) throw Error("Empty or stale selection");
          for (const id of new Set(ids)) {
            const item: Item = {
              id,
              owner: "agent",
              action,
              scope,
              ...(valid(taskId) ? { taskId } : {}),
              version: version(id, action),
            };
            if (action === "unpin") {
              item.release = active.find((c) => c.action === "pin" && key(c) === key(item))?.opId;
              if (!item.release) throw Error(`No matching agent pin for ${id}`);
            }
            if (action === "cancel_once") {
              item.release = active.find((c) => c.action === "once" && key(c) === key(item))?.opId;
              if (!item.release) throw Error(`No matching agent once lease for ${id}`);
            }
            if (action === "drop" && active.some((c) => c.id === id)) throw Error(`${id} is protected`);
            items.push(item);
          }
        }
        const pins = items.filter(i => i.action === "pin");
        if (pins.length) {
          const releases = items.filter(
            (i) => i.action === "unpin" || i.action === "cancel_once",
          );
          const previewBranch = releases.length
            ? [
                ...branch,
                {
                  type: "custom",
                  id: `preflight:${randomUUID()}`,
                  parentId: branch.at(-1)?.id ?? null,
                  timestamp: new Date().toISOString(),
                  customType,
                  data: { version: 1, opId: `preflight:${randomUUID()}`, items: releases },
                } as SessionEntry,
              ]
            : branch;
          const remaining = active.filter(
            (c) =>
              !releases.some(
                (i) =>
                  i.release === c.opId &&
                  key(i) === key(c) &&
                  c.action === (i.action === "cancel_once" ? "once" : "pin"),
              ),
          );
          const cap = preflightCapacity(pi, ctx, {
            messages: projection.messages,
            branch: previewBranch,
            ids: [...remaining, ...pins].map(c => c.id),
          });
          if (!cap.fits) throw Error(cap.message);
        }
        const opId = randomUUID();
        pending.push({
          opId,
          callId,
          items,
          request,
          ancestor: branch.at(-1)!.id,
          session: sm.getSessionId?.(),
          boundary: branch.findLast((e) => e.type === "compaction")?.id,
        });
        const details = { queued: true, opId };
        return { content: toolText(JSON.stringify(details)), details };
      } catch (err) {
        return toolErr(err);
      }
    },
  });
  function clear() {
    pending.length = 0;
  }
  function prepare(event: TurnEndEvent, ctx: ExtensionContext) {
    const plans = pending.splice(0),
      sm = ctx.sessionManager,
      branch = sm.getBranch();
    const prior = [...branch, ...event.entries];
    const { seen, active } = replay(prior);
    const drafts: SessionBoundaryDraft[] = [],
      extended = new Set<string>(),
      drop = new Set<string>();
    if (
      event.outcome !== "completed" ||
      event.entries.some((d) => d.type === "compaction") ||
      !event.context?.contextEntries
    )
      return { drafts, active, extended, drop: [] as string[] };
    for (const c of active) if (event.toolResultEntryIds.includes(c.id)) extended.add(c.id);
    if (!plans.length) return { drafts, active, extended, drop: [] as string[] };
    const version = versions(branch, {
      ...sm.buildSessionProjection(),
      entries: event.context.contextEntries,
    });
    const accepted = plans.filter((p) => {
      if (
        seen.has(p.opId) ||
        p.session !== sm.getSessionId?.() ||
        !branch.some((e) => e.id === p.ancestor) ||
        branch.findLast((e) => e.type === "compaction")?.id !== p.boundary ||
        (p.request !== undefined && p.request !== requestVersion(branch, event.entries)) ||
        !succeeded(p, event, branch)
      )
        return false;
      try {
        return p.items.every(
          (i) =>
            (!i.release ||
              active.some(
                (c) =>
                  c.opId === i.release &&
                  c.action === (i.action === "cancel_once" ? "once" : "pin") &&
                  key(c) === key(i),
              )) &&
            !event.entries.some((d) => d.type === "context_edit" && d.targetId === i.id) &&
            version(i.id, i.action) === i.version,
        );
      } catch {
        return false;
      }
    });
    const pins = new Set(accepted.flatMap((p) => p.items.filter((i) => i.action === "pin").map(key)));
    const onces = new Set(accepted.flatMap((p) => p.items.filter((i) => i.action === "once").map(key)));
    for (const p of accepted) {
      const items = p.items.filter(
        (i) =>
          (i.action !== "unpin" || !pins.has(key(i))) &&
          (i.action !== "cancel_once" || !onces.has(key(i))),
      );
      for (const i of items) {
        if (i.action === "drop") drop.add(i.id);
        if (i.action === "pin" || i.action === "once") extended.add(i.id);
      }
      if (items.length) drafts.push(draft(p.opId, items));
    }
    const updated = drafts.length ? replay([...prior, ...drafts]).active : active;
    for (const c of updated) drop.delete(c.id);
    return { drafts, active: updated, drop: [...drop], extended };
  }
  return { clear, prepare };
}
