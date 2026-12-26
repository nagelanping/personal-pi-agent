import type { ExtensionContext, SessionBoundaryDraft, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { toolGroups } from "./groups.ts";
import { operationState } from "./operations.ts";
import { expireDraft, type Claim } from "./retention.ts";
import { isRecord, toolText, type Payload } from "./shared.ts";

function recoveryHint(id: string, call: Payload, result: Payload) {
  const { details } = result;
  if (call.name === "recall_context") {
    const args = isRecord(call.arguments) ? call.arguments : {};
    // Only complete copies get retention. Partial pages can also have sources.
    if (isRecord(details) && details.recallVersion === 1 &&
        (details.retention === "once" || details.retention === "keep") &&
        Array.isArray(details.sources) && details.sources.length) {
      if (args.view !== "image")
        return `recall_context(${JSON.stringify({ sources: [id] })})`;
      // Image view filters out text neighbors, so repeat mixed calls instead.
      if (Array.isArray(result.content) &&
          result.content.filter(b => isRecord(b) && b.type === "image").length === details.sources.length)
        return `recall_context(${JSON.stringify({ sources: [id], view: "image" })})`;
    }
    if (args.query !== undefined || args.terms !== undefined || args.session !== undefined || args.sources || args.view || args.role || args.tool)
      return `repeat recall_context call ${call.id}`;
    const { name, cursor, limit } = args;
    return `recall_context(${JSON.stringify({ name, cursor, limit })})`;
  }
  return `recall_context(${JSON.stringify({ sources: [id] })})`;
}

/** Retire only the addressed copy. A fresh declaration always wins this boundary. */
export function retireResults(
  ctx: ExtensionContext,
  event: TurnEndEvent,
  drafts: SessionBoundaryDraft[],
  changes: { active: Claim[]; extended: Set<string>; drop: string[] },
  delivered: ReadonlySet<string>,
) {
  const branch = ctx.sessionManager.getBranch();
  const projection = { ...ctx.sessionManager.buildSessionProjection(), entries:event.context.contextEntries };
  const {blocked} = operationState(branch,projection);
  for (const draft of drafts) if (draft.type==="context_edit") blocked.add(draft.targetId);
  const skipExpire = new Set([...changes.extended, ...event.toolResultEntryIds]);
  for (const id of skipExpire) blocked.add(id);
  const due = new Map<string,Claim[]>();
  for (const claim of changes.active) {
    if (claim.action!=="once" || claim.owner!=="agent" || !delivered.has(claim.id)) {
      blocked.add(claim.id);
      continue;
    }
    const list = due.get(claim.id) ?? [];
    list.push(claim);
    due.set(claim.id,list);
  }
  const wanted = new Set([...changes.drop,...due.keys()]);
  if (!wanted.size) return;
  const expired = new Set<string>();
  const groups = toolGroups(branch,projection,new Set(),blocked,true);
  for (const {id,reason,result,call} of groups.flatMap(g=>g.items)) {
    if (!wanted.has(id) || reason || result.isError!==false) continue;
    const leases = due.get(id);
    const label = leases ? "used once" : "dropped";
    drafts.push({type:"context_edit",targetId:id,replacement:{content:toolText(
      `[Result ${label}; ${recoveryHint(id, call, result)}]`,
    )}});
    if (leases) {
      drafts.push(expireDraft(leases));
      expired.add(id);
    }
    wanted.delete(id);
  }
  // Expire delivered agent once leases even when content stays in place (e.g. pinned or image toolResult),
  // unless extended/created in the current turn.
  for (const [id, leases] of due) {
    if (expired.has(id) || skipExpire.has(id)) continue;
    drafts.push(expireDraft(leases));
  }
  const kept = changes.drop.filter(id=>wanted.has(id));
  if (kept.length) ctx.ui.notify(`context-manager: protected or unresolved results retained: ${kept.join(", ")}`,"warning");
}
