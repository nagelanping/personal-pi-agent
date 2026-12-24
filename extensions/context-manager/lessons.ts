import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { isDeepStrictEqual } from 'node:util';
import { messageText } from './shared.ts';

const embedded = 'replace_match [E_MATCH_NOT_ISOLATED]：仅明确要改较长标识符内部片段时用 allowEmbeddedMatch: true；完整名称保持默认，不要连带替换。';

function diagnostic(tool: string, raw: string) {
  const line = raw.trim().split(/\r?\n/, 1)[0].replace(/^Error:\s*/i, '');
  if (tool === 'replace_match' && /^\[?E_MATCH_NOT_ISOLATED\b/.test(line)) return embedded;
  if (line === `Validation failed for tool "${tool}":`) {
    const errors = raw.split(/\r?\n\s*Received arguments:/, 1)[0].trim().split(/\r?\n/).slice(1);
    if (errors.length) return `${tool} 参数诊断：${errors.map(s => s.trim()).join('；')}`;
  }
  if (/^(bash|powershell|recall_context)$/.test(tool)) return;
  if (/^(?:invalid (?:tool )?(?:arguments?|parameters?)\b|missing required (?:property|parameter|argument)\b|参数(?:错误|无效|校验失败)|\[?E_(?:INVALID|MISSING)_(?:ARGUMENT|PARAMETER)\b)/i.test(line))
    return `${tool} 参数诊断：${line}`;
}

type Attempt = { name: string; args: Record<string, unknown>; turn: string };

/** Only selected messages supply evidence. A later success is a comparison, not a cause. */
export function lessonFor(branch: readonly SessionEntry[], ids: readonly string[], explicit?: string): string | undefined {
  const selected = new Set(ids);
  const notes = new Map<string, Set<string>>();
  function add(note: string, source: string) {
    const sources = notes.get(note) ?? new Set<string>();
    sources.add(source);
    notes.set(note, sources);
  }
  const calls = new Map<string, Attempt>();
  const failures = new Map<string, Attempt & { note: string }>();
  let first: string | undefined;
  for (const entry of branch) {
    if (!selected.has(entry.id) || entry.type !== 'message') continue;
    const { id, message: m } = entry;
    first ??= id;
    if (m.role === 'user' || m.role === 'assistant') {
      if (m.role === 'user') {
        calls.clear();
        failures.clear();
      } else if (Array.isArray(m.content)) {
        for (const b of m.content) if (b.type === 'toolCall' && b.arguments && typeof b.arguments === 'object')
          calls.set(b.id, { name: b.name, args: b.arguments as Record<string, unknown>, turn: id });
      }
      const label = m.role === 'user' ? /^(?:更正|纠正|correction)[:：]\s*(.+)/i : /^(?:经验|lesson)[:：]\s*(.+)/i;
      for (const line of messageText(m).split('\n')) {
        const note = line.trim().match(label)?.[1].trim();
        if (note) add(note, id);
      }
    } else if (m.role === 'toolResult') {
      const tool = m.toolName;
      const call = calls.get(m.toolCallId);
      calls.delete(m.toolCallId);
      const previous = failures.get(tool);
      failures.delete(tool);
      if (m.isError) {
        const note = diagnostic(tool, messageText(m));
        if (!note) continue;
        add(note, id);
        if (call?.name === tool) failures.set(tool, { ...call, note });
      } else if (previous && call?.name === tool && call.turn !== previous.turn) {
        const keys = new Set([...Object.keys(previous.args), ...Object.keys(call.args)]);
        const diff = [...keys].filter(k => !isDeepStrictEqual(previous.args[k], call.args[k]));
        if (!diff.length) continue;
        add(previous.note, id);
        if (diff.length > 1) add(`${tool} 对照：${diff.join(', ')} 同时变化，原因未分离`, id);
      }
    }
  }
  if (first && explicit?.trim()) add(explicit.trim(), first);
  return [...notes].map(([note, sources]) => `${note}（来源：${[...sources].join(', ')}）`).join('\n') || undefined;
}
