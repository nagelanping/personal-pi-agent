import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { importPi, piRoot } from './pi-host.mjs';
import { persistentRequest } from '../src/provider/persistent-mode.ts';

const clock = 'clock__curr_time', sleep = 'clock__sleep';
const message = 'send_message_to_user_async', question = 'request_user_input_async';
const astra = { provider: 'openai-codex', api: 'openai-codex-responses', id: 'gpt-6.3-astra', contextWindow: 272000 };

async function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'pi-codex-conversation-'));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = temp;
  t.after(() => {
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prior;
    rmSync(temp, { recursive: true, force: true });
  });
  const { loadExtensions } = await importPi('dist/core/extensions/loader.js');
  const loaded = await loadExtensions([fileURLToPath(new URL('../src/extension.ts', import.meta.url))], temp);
  assert.deepEqual(loaded.errors, []);
  const ext = loaded.extensions[0];
  const notices = [], branch = [];
  const ctx = {
    cwd: temp, hasUI: true, mode: 'tui', model: { ...astra }, modelRegistry: { getAvailable: () => [] },
    sessionManager: { getSessionId: () => 'test', getBranch: () => branch, getEntries: () => branch, getSessionFile() {} },
    ui: { setWidget() {}, setStatus() {}, notify: text => notices.push(text), theme: { fg: (_, text) => text } },
    isProjectTrusted: () => true, hasPendingMessages: () => false, getContextUsage: () => ({ tokens: 50, contextWindow: ctx.model.contextWindow, percent: 0.01 }),
  };
  let active = ['read', 'change_reasoning', clock, sleep, question, message];
  let level = 'medium';
  Object.assign(loaded.runtime, {
    getActiveTools: () => [...active], setActiveTools: names => { active = names; },
    appendEntry: (customType, data) => branch.push({ type: 'custom', customType, data }),
    getThinkingLevel: () => level, setThinkingLevel: value => { level = value; },
    setModel: async model => { ctx.model = model; return true; },
  });
  const emit = async name => { for (const handler of ext.handlers.get(name) ?? []) await handler({ model: ctx.model }, ctx); };
  const tool = name => ext.tools.get(name).definition;
  const call = (name, params, signal) => tool(name).execute('call', params, signal, undefined, ctx);
  const cmd = (name, args = '') => ext.commands.get(name).handler(args, ctx);
  await emit('session_start');
  t.after(() => emit('session_shutdown'));
  return { ctx, tool, call, cmd, emit, notices, branch, entryRenderers: ext.entryRenderers, active: () => active, level: () => level };
}

test('clock reports UTC; sleep completes, wakes on queued input, and observes abort', { timeout: 5000 }, async t => {
  const { call, ctx, cmd, active } = await fixture(t);
  const now = await call(clock, {});
  assert.match(now.structuredContent.current_time, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC$/);
  assert.equal(now.content[0].text, `It is ${now.structuredContent.current_time}.`);
  for (const duration_ms of [0, 0.5, 43200001]) await assert.rejects(call(sleep, { duration_ms }), /duration_ms/);
  assert.match((await call(sleep, { duration_ms: 1 })).content[0].text, /Wall time: \d+\.\d{4} seconds\nSleep completed\./);
  const abort = new AbortController();
  const pending = call(sleep, { duration_ms: 43200000 }, abort.signal);
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  let probes = 0;
  ctx.hasPendingMessages = () => ++probes > 1;
  assert.match((await call(sleep, { duration_ms: 43200000 })).content[0].text, /interrupted by new input/);
  assert.equal(probes, 2);
  await cmd('codex', 'sleepTool off');
  assert.ok(!active().includes(sleep));
  await assert.rejects(call(sleep, { duration_ms: 1 }), /unavailable/);
  await cmd('codex', 'sleepTool on');
  assert.ok(active().includes(sleep));
});

test('asynchronous prompts render in the main TUI only, without consuming or manufacturing a reply', async t => {
  const { tool, call, ctx, emit, cmd, active, branch, entryRenderers } = await fixture(t);
  const args = { questions: [{ title: 'Which one?', options: ['A', 'B'] }, { title: 'Why?' }] };
  const result = await call(question, args);
  assert.deepEqual(JSON.parse(result.content[0].text), { accepted: true });
  assert.equal(branch.length, 1);
  assert.equal(branch[0].type, 'custom');
  const render = entryRenderers.get(branch[0].customType);
  const card = render(branch[0], { expanded: false }, ctx.ui.theme);
  assert.match(card.render(80).join('\n'), /Which one\?[\s\S]+1\. A[\s\S]+2\. B[\s\S]+Why\?/);
  const renderTool = details => tool(question).renderResult({ ...result, details }, { expanded: false }, ctx.ui.theme, { args });
  assert.equal(renderTool(result.details).render(80).join('').trim(), '');
  assert.match(renderTool(undefined).render(80).join(''), /Which one\?/);
  await call(message, { message: 'Check \x1b]52;c;AAAA\x07this' });
  assert.equal(branch.length, 2);
  assert.match(render(branch[1], {}, ctx.ui.theme).render(50).join(''), /Check this/);
  assert.equal(render({ data: {} }, {}, ctx.ui.theme), undefined);
  assert.ok(branch.every(entry => entry.type === 'custom' && !entry.role));
  assert.equal(tool(message).exposure, 'model-only');
  await assert.rejects(call(message, { message: '  ' }), /empty/);
  await assert.rejects(call(question, { questions: [{ title: 'test', options: [' '] }] }), /empty/);
  await cmd('codex', 'sendMessageToUserAsync off');
  assert.ok(!active().includes(message) && !active().includes(question));
  await cmd('codex', 'sendMessageToUserAsync on');
  ctx.mode = 'rpc';
  await emit('model_select');
  assert.ok(!active().includes(message) && !active().includes(question));
  ctx.mode = 'tui';
  branch.push({ type: 'custom', customType: 'session.identity/v1', data: { agentName: '/child' } });
  await emit('session_tree');
  await assert.rejects(call(message, { message: 'test' }), /unavailable/);
  branch.pop();
  ctx.model = { ...astra, id: 'gpt-6.2-sol' };
  await emit('model_select');
  assert.ok(active().includes(question) && !active().includes('change_reasoning'));
  ctx.model = { ...astra, provider: 'other' };
  await emit('model_select');
  assert.deepEqual(active(), ['read']);
});

test('branch mode toggles keep the active window, auto reasoning floor, and prior Ultra choice', async t => {
  const { cmd, call, emit, level, branch, ctx, notices, active } = await fixture(t);
  await emit('before_agent_start');
  await call('change_reasoning', { level: 'high' });
  assert.equal(level(), 'high');
  await cmd('codex', 'context large');
  await emit('model_select');
  await emit('agent_settled');
  assert.equal(level(), 'medium');
  await cmd('codex', 'reasoningMode ultra');
  await cmd('persistent', 'on');
  const length = branch.length;
  await cmd('persistent', 'on');
  await cmd('persistent', 'status');
  assert.equal(branch.length, length);
  assert.ok(!active().includes('change_reasoning'));
  assert.equal(ctx.model.contextWindow, 600000);
  await cmd('codex', 'persistent off');
  await cmd('status');
  assert.match(notices.at(-1), /600,000[\s\S]+ultra \(xhigh\)/);
  branch.pop();
  await emit('session_tree');
  await cmd('status');
  assert.match(notices.at(-1), /Reasoning: persistent · Speed:/);
  assert.doesNotMatch(notices.at(-1), /Pi: medium/);
  assert.equal(level(), 'medium');
  await cmd('codex', 'currentTimeReminderIntervalSeconds 18446744073709551616');
  assert.match(notices.at(-1), /Invalid value/);
});

test('persistent instructions name only available tools, preserve history and remove the policy on exit', () => {
  const body = { model: astra.id, input: [{ role: 'user', content: 'one' }] };
  const settings = { reasoningMode: 'persistent', currentTimeReminder: 'auto' };
  const first = persistentRequest(body, settings, [message, question, sleep], 0);
  const policy = first.body.input[1].content;
  assert.match(policy, /functions\.send_message_to_user_async/);
  assert.match(policy, /functions\.request_user_input_async/);
  assert.match(policy, /clock\.sleep/);
  assert.doesNotMatch(policy, /deadline|update_up_next|send_user_message_async|\{\{/);
  assert.match(first.body.input[2].content, /1970-01-01 00:00:00 UTC/);
  const next = persistentRequest(body, settings, [], 100, first.state);
  assert.deepEqual(next.body.input.slice(0, -1), first.body.input);
  assert.doesNotMatch(next.body.input.at(-1).content, /functions\.|clock\.sleep/);
  const off = persistentRequest(body, { ...settings, reasoningMode: 'pi' }, [], 200, next.state);
  assert.match(off.body.input.at(-1).content, /no longer apply/);
  assert.equal(off.body.reasoning, undefined);
});

test('local diff separates staged and unstaged reversals, shows untracked files, ignores filters and does not change the index', async t => {
  const { ctx, cmd } = await fixture(t);
  const { createJiti } = await importPi('dist/core/extensions/jiti-loader.js');
  const jiti = createJiti(import.meta.url, { alias: { '@earendil-works/pi-tui': join(dirname(piRoot), 'pi-tui/dist/index.js') } });
  const { collectDiff } = await jiti.import('../src/ui/git-diff.ts');
  const root = join(ctx.cwd, 'work tree');
  ctx.cwd = join(root, 'sub');
  mkdirSync(ctx.cwd, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '--quiet');
  git('config', 'core.autocrlf', 'false');
  const file = join(root, 'file.txt');
  writeFileSync(file, 'one\n');
  writeFileSync(join(root, '.gitignore'), 'ignored\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'one');
  assert.deepEqual(await collectDiff(ctx.cwd), []);
  writeFileSync(file, 'two\n');
  git('add', 'file.txt');
  writeFileSync(file, 'one\n');
  writeFileSync(join(root, 'ignored'), 'hidden file');
  writeFileSync(join(root, '.gitattributes'), '*.txt filter=mock\n*.dat -text\n');
  git('config', 'filter.mock.clean', 'echo bad > filter-ran; cat');
  git('config', 'core.autocrlf', 'true');
  git('config', 'core.safecrlf', 'warn');
  writeFileSync(join(root, '-文 件.txt'), 'untracked text\x1b[2J\n');
  writeFileSync(join(root, 'windows.dat'), 'one\r\ntwo  \r\n');
  const before = git('ls-files', '-s');
  const rows = await collectDiff(ctx.cwd);
  const text = rows.join('\n');
  assert.match(text, /Staged\n[\s\S]*-one\n\+two\nUnstaged\n[\s\S]*-two\n\+one\nUntracked/);
  assert.match(text, /-文 件\.txt/);
  assert.match(text, /untracked text/);
  assert.match(text, /\+one\n\+two  (?:\n|$)/);
  assert.doesNotMatch(text, /hidden file|\x1b/);
  assert.equal(git('ls-files', '-s'), before);
  assert.ok(!existsSync(join(root, 'filter-ran')));
  const { visibleWidth } = await importPi('../pi-tui/dist/index.js');
  let closed = false;
  ctx.ui.custom = async factory => {
    const view = factory({ terminal: { rows: 12 }, requestRender() {} }, ctx.ui.theme, {}, () => { closed = true; });
    assert.match(view.render(40)[0], /Git diff/);
    view.handleInput('\x1b[F');
    assert.ok(view.render(11).every(row => visibleWidth(row) <= 11));
    view.handleInput('q');
  };
  await cmd('diff');
  assert.equal(closed, true);
});
