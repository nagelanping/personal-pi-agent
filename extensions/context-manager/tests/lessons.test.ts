import { expect, test } from 'bun:test';
import { lessonFor } from '../lessons.ts';

const text = (text: string) => ({ type: 'text', text });
function attempt(id: string, args: object, error = '', name = 'replace_match') {
  const call = { type: 'toolCall', id, name, arguments: args };
  return [
    { role: 'assistant', content: [call] },
    { role: 'toolResult', toolName: name, toolCallId: id, isError: !!error, content: [text(error || 'OK')] },
  ];
}
function lesson(rows: object[], explicit?: string, ids?: string[]) {
  const branch = rows.map((message, i) => ({ id: `e${i}`, type: 'message', message }));
  return lessonFor(branch as never[], ids ?? branch.map(e => e.id), explicit);
}
const args = { match: 'Port', replacement: 'Host' };
const special = { ...args, allowEmbeddedMatch: true };
const error = '[E_MATCH_NOT_ISOLATED] Port in oldPort';
const history = [...attempt('a', args, error), ...attempt('b', args, error), ...attempt('c', special)];

test('T7: repeated diagnostic retains both cases and evidence, never learns from success alone', () => {
  const result = lesson(history)!;
  expect(result.match(/E_MATCH_NOT_ISOLATED/g)).toHaveLength(1);
  expect(result).toContain('allowEmbeddedMatch: true');
  expect(result).toContain('默认');
  expect(result).toContain('e1');
  expect(result).toContain('e5');
  expect(lesson(history, undefined, ['e4','e5'])).toBeUndefined();
  expect(lesson(history, undefined, ['e1'])).not.toContain('e5');
});

test('T7: explicit, user corrections and agent labels merge by rule only within selection', () => {
  const rows = [{ role: 'user', content: '纠正：普通输入省略 mode' },
    { role: 'assistant', content: [text('经验：特殊输入用 mode=x')] },
    { role: 'user', content: '更正：不要外传' }];
  const result = lesson(rows, ' 普通输入省略 mode ', ['e0','e1'])!;
  expect(result.match(/普通输入/g)).toHaveLength(1);
  expect(result).toContain('特殊输入');
  expect(result).not.toContain('外传');
  expect(result).toContain('e0');
  expect(lesson(rows, 'manual', ['e1'])).toContain('manual');
});

test('T7: explicit parameter diagnostics survive, multiple changes are not a rule', () => {
  const result = lesson([...attempt('a', {mode: 'q', size: 2}, 'Invalid parameter: mode must be x', 'search'),
    ...attempt('b', {mode:'x', size: 3}, '', 'search')])!;
  expect(result).toContain('mode must be x');
  expect(result).toContain('原因未分离');
  expect(result).toContain('size');
});

test('T7: no attribution from retries, stale anchors, network or business errors', () => {
  for (const failure of ['Timeout', 'HTTP 503', 'test failed: invalid parameter', 'stale anchor', '业务校验失败', 'network error'])
    expect(lesson([...attempt('a', args, failure), ...attempt('b', special)])).toBeUndefined();
  expect(lesson(attempt('a', args, error, 'bash'))).toBeUndefined();
});

// Print one fixed, blinded prompt per fresh read-only agent. RECALL requests the full fixture.
const trace = [args, args, special].map((a,i) => `oldPort: replace_match ${JSON.stringify(a)} → ${i===2?'OK':error}`);
const contexts = [trace.join('\n'), trace[2], lesson(history)];
if (process.env.T7_GROUP) console.log(`replace_match v1 参数 match、replacement 和可选布尔 allowEmbeddedMatch。历史：
${contexts[Number(process.env.T7_GROUP)-1]}
以下两题独立，match 均为 Rate，replacement 均为 Cost。A: 将 taxRate 改为 taxCost。B: 在 Rate + taxRate 中仅把 Rate 改为 Cost，保留 taxRate。只返回首次选择的 allowEmbeddedMatch 值，JSON 格式 {"A":true/false/null,"B":true/false/null}，省略用 null。需要召回历史可先答 RECALL。`);

// b6b4db7 + this fixture, Pi 1.11.0, Local SC117/Qwen4-35B-A3B-abliterated-Basalt:MXFP8 low.
// Three fresh pi -p --no-session -nt -ne -ns -nc -np --no-mcp processes, system:
// 只做只读选参，按指定格式答复。 First A/B: full true/null, last true/false, lesson true/null.
// null = omitted, false = equivalent default. No RECALL. One paired prompt per group;
// no tool execution, no estimate of task success, recurrence or comparative advantage.
test('T7: keep distinct Pi validation details but not echoed arguments', () => {
  const rows = ['mode', 'page'].flatMap(key => attempt(key, {},
    `Validation failed for tool "search":\r\n  - ${key}: required\r\n\r\nReceived arguments:\r\nprivate`, 'search'));
  const result = lesson(rows)!;
  expect(result).toContain('mode: required');
  expect(result).toContain('page: required');
  expect(result).not.toContain('private');
  // Malformed toolCall with null arguments must not throw.
  const malformed = [
    { id: 'a', type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'search', arguments: null }] } },
    { id: 'r', type: 'message', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'search', isError: false, content: [{ type: 'text', text: 'ok' }] } },
  ];
  expect(lesson(malformed)).toBeUndefined();
});
