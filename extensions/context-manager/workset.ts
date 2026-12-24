import type { SessionEntry, SessionProjection, SessionBoundaryDraft, TurnEndEvent } from '@earendil-works/pi-coding-agent';
import { randomUUID, createHash } from 'node:crypto';
import { toolGroups } from './groups.ts';
import { operationState, makeOperation } from './operations.ts';
import { previewText } from './preview.ts';
import { projectedTokens } from './fold.ts';
import { isRecord, toolText } from './shared.ts';
import { claims } from './retention.ts';

const TARGET_KEYS = [
  'path',
  'file',
  'filePath',
  'pattern',
  'query',
  'command',
  'cmd',
  'url',
  'name',
  'target',
] as const;

function truncateCodePoints(text: string, max: number): string {
  let out = '';
  let count = 0;
  let prevSpace = false;
  for (const ch of text) {
    const isSpace = /\s/.test(ch);
    if (isSpace) {
      if (!out || prevSpace) continue;
      prevSpace = true;
      if (++count > max) return `${out}…`;
      out += ' ';
      continue;
    }
    prevSpace = false;
    if (++count > max) return `${out.trimEnd()}…`;
    out += ch;
  }
  return out.trimEnd();
}

function itemTarget(args: unknown): string | undefined {
  if (!isRecord(args)) return undefined;
  for (const key of TARGET_KEYS) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) return truncateCodePoints(val, 48);
  }
  return undefined;
}

// A status handle is ephemeral. Queued plans retain their own immutable snapshot.
export function inspectGroups(branch: SessionEntry[], projection: SessionProjection) {
  const state = operationState(branch, projection);
  const tasks = new Map<string,string>();
  const active = claims(branch);
  for (const c of active) {
    if (c.owner==="agent" && c.action==="pin" && c.scope==="task" && c.taskId &&
        !active.some(other=>other.id===c.id && other!==c)) tasks.set(c.id,c.taskId);
    else state.blocked.add(c.id);
  }
  const groups = toolGroups(branch, projection, state.owned, state.blocked);
  const visible = new Map(projection.entries.map(e => [e.sourceEntry.id, e.messages]));
  const versions = new Map<string, string>();
  const candidates = groups.map((group, index) => {
    const targets = group.items.map(item => item.id);
    const protectedItems = group.items.filter(i => i.reason).map(i => ({id:i.id,reason:i.reason}));
    let tokens = 0;
    let suspendableTokens = 0;
    const items: { id: string; tool: string; target?: string; tokens: number; protected?: string }[] = [];
    for (const item of group.items) {
      const messages = visible.get(item.id);
      const itemTokens = projectedTokens(messages);
      const target = itemTarget(item.call.arguments);
      const task = tasks.get(item.id);
      const reason = item.reason ?? (task ? `task:${task}` : undefined);
      items.push({
        id: item.id,
        tool: String(item.call.name ?? ''),
        ...(target ? { target } : {}),
        tokens: itemTokens,
        ...(reason ? { protected: reason } : {}),
      });
      if (item.reason) continue;
      if (task) protectedItems.push({id:item.id,reason:`task:${task}`});
      versions.set(item.id, createHash('sha256').update(JSON.stringify([
        group.assistantId, targets, item.call, item.result, messages, state.owned.has(item.id),task,
      ])).digest('hex'));
      if (task) suspendableTokens += itemTokens;
      else tokens += itemTokens;
    }
    return {
      id: `g${index+1}`,
      assistantId: group.assistantId,
      targets,
      items,
      protected: protectedItems,
      tokens,
      ...(suspendableTokens > 0 ? { suspendableTokens } : {}),
    };
  }).filter(g => g.tokens > 0 || (g.suspendableTokens ?? 0) > 0);
  return { id:randomUUID() as string, ancestor:branch.at(-1)?.id, boundary:branch.findLast(e=>e.type==='compaction')?.id, versions, tasks, candidates, operations:state.recent };
}
export type GroupPlan = ReturnType<typeof inspectGroups>;

export function selectResults(plan:GroupPlan, branch:SessionEntry[], projection:SessionProjection,
  targets:unknown, except:unknown = [], suspend?:string) {
  if (!Array.isArray(targets) || !targets.length || !Array.isArray(except)) throw Error('invalid targets or except');
  if (!branch.some(e => e.id===plan.ancestor) || branch.findLast(e=>e.type==='compaction')?.id!==plan.boundary) throw Error('stale branch or compaction');
  const ids = new Set<string>();
  for (const target of targets) {
    const g = plan.candidates.find(c=>c.id===target);
    if (g) for (const id of g.targets) ids.add(id);
    else if (plan.versions.has(target)) ids.add(target);
    else throw Error('unknown or protected target');
  }
  const requested = [...ids];
  for (const id of except) if (!ids.delete(id)) throw Error('except must be within targets');
  const now = inspectGroups(branch,projection);
  const selected = [...ids].filter(id=>plan.versions.has(id) && plan.tasks.get(id)===suspend);
  if (!selected.length || selected.some(id=>now.versions.get(id)!==plan.versions.get(id)))
    throw Error('empty or stale group selection');
  const entries = projection.entries.filter(e=>selected.includes(e.sourceEntry.id));
  if (entries.length!==selected.length) throw Error('missing projected result');
  return { skipped:requested.filter(id=>!selected.includes(id)), entryIds:entries.map(e=>e.sourceEntry.id),turnCount:0,chars:0,
    tokens:entries.reduce((sum,e)=>sum+projectedTokens(e.messages),0) };
}

export function resultEdits(ids:string[], disclosure:string, name:string) {
  return ids.map((id,i)=>({
    id,
    content:toolText(i ? `[Folded ${id}; synopsis/${name}]` : disclosure),
  }));
}
export function editDrafts(edits: ReturnType<typeof resultEdits>):SessionBoundaryDraft[] {
  return edits.map(({id,content})=>({type:'context_edit', targetId:id, replacement:{content}}));
}

export function inbound(event:TurnEndEvent, branch:SessionEntry[], projection:SessionProjection, protectedIds: ReadonlySet<string>):SessionBoundaryDraft[] {
  if (!event.context?.contextEntries || !event.toolResultEntryIds?.length) return [];
  const state = operationState(branch,projection);
  for (const id of protectedIds) state.blocked.add(id);
  const opId = `preview:${event.messageEntryId}`;
  if (state.seen.has(opId)) return [];
  const excluded = new Set(event.entries.flatMap(d=>d.type==='context_edit'?[d.targetId]:[]));
  const group = toolGroups(branch,projection,state.owned,state.blocked).find(g=>g.assistantId===event.messageEntryId);
  if (!group || excluded.has(group.assistantId) || group.items.length!==event.toolResultEntryIds.length) return [];
  const edits: ReturnType<typeof resultEdits> = [];
  for (const {id,call,result,reason} of group.items) {
    if (!event.toolResultEntryIds.includes(id) || !event.toolResults.some(r=>r.toolCallId===call.id && r.toolName===call.name)) return [];
    if (reason || excluded.has(id) || state.owned.has(id)) continue;
    const text = previewText(id, call, result);
    if (!text) continue;
    const content = toolText(text);
    if (projectedTokens([result])>projectedTokens([{...result,content}])) edits.push({id,content});
  }
  if (!edits.length) return [];
  return [makeOperation(branch,projection,opId,'preview',edits),...editDrafts(edits)];
}
