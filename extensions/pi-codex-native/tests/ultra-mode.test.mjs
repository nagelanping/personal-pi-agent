import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { importPi, piRoot } from './pi-host.mjs';
import { ultraRequest } from '../src/provider/ultra-mode.ts';
import { reasoningRequest } from '../src/provider/reasoning-updates.ts';

const body = {
  model: 'gpt-6-astra', reasoning: { effort: 'low', summary: 'auto' },
  tools: [{ type: 'function', name: 'subagent' }], tool_choice: 'auto',
  input: [{ role: 'user', content: 'test' }],
};

test('Ultra is a session option and leaves the default unchanged', async () => {
  const { createJiti } = await importPi('dist/core/extensions/jiti-loader.js');
  const jiti = createJiti(import.meta.filename, {
    alias: { '@earendil-works/pi-coding-agent': join(piRoot, 'dist/index.js') }, fsCache: false,
  });
  const settings = await jiti.import('../src/settings.ts');
  assert.equal(settings.DEFAULT_CODEX_NATIVE_SETTINGS.reasoningMode, 'pi');
  assert.equal(settings.CODEX_NATIVE_SETTING_DEFINITIONS.reasoningMode.scope, 'session');
  assert.deepEqual(settings.parseCodexNativeSettingInput('reasoningMode', 'ultra'), { ok: true, value: 'ultra' });
});

test('Ultra resolves catalog efforts without changing unsupported models', () => {
  for (const model of ['gpt-6-astra', 'openai-codex/gpt-6.3-astra', 'gpt-6.2-sol']) {
    assert.deepEqual(ultraRequest({ ...body, model }, true).reasoning, { effort: 'xhigh', summary: 'auto' });
  }
  assert.equal(ultraRequest({ ...body, model: 'gpt-6-sol' }, true).reasoning.effort, 'max');
  const other = { ...body, model: 'gpt-5.5' };
  assert.equal(ultraRequest(other, true), other);
});

test('only an available subagent enables proactive delegation', () => {
  const result = ultraRequest(body, true);
  assert.equal(result.tools, body.tools);
  assert.equal(result.input[0].role, 'developer');
  assert.match(result.input[0].content, /Proactive.*\n\n.*subagent tool/);
  assert.doesNotMatch(result.input[0].content, /spawn_agent|persistent_mode/);
  assert.deepEqual(result.input.slice(1), body.input);
  for (const request of [ultraRequest(body, false), ultraRequest({ ...body, tools: [] }, true),
    ultraRequest({ ...body, tool_choice: 'none' }, true)]) {
    assert.equal(request.input, body.input);
    assert.equal(request.reasoning.effort, 'xhigh');
  }
});

test('Ultra leaves the native checkpoint and its locked prefix together', () => {
  const prefix = [
    { role: 'developer', content: 'locked' },
    { type: 'message', role: 'user', content: 'retained' },
    { type: 'compaction', encrypted_content: 'checkpoint' },
  ];
  const request = { ...body, input: [...prefix, ...body.input] };
  const active = ultraRequest(request, true);
  assert.deepEqual(active.input.slice(0, prefix.length), prefix);
  assert.match(active.input[prefix.length].content, /multi_agent_mode/);
  assert.deepEqual(active.input.slice(prefix.length + 1), body.input);
  assert.deepEqual(ultraRequest(request, false).input, [...prefix, ...body.input]);
});

test('Astra mode switches use native effort updates without leaking the policy', () => {
  const initial = reasoningRequest(body, [], 'initial');
  const active = reasoningRequest(ultraRequest(body, true), initial.entries, 'initial');
  assert.deepEqual(active.body.input.at(-1), { type: 'configuration_update', reasoning: { effort: 'xhigh' } });
  const restored = reasoningRequest(body, active.entries, 'initial');
  assert.equal(restored.body.input.at(-1).reasoning.effort, 'low');
  assert.doesNotMatch(JSON.stringify(restored.body), /multi_agent_mode/);
});

test('later turns preserve the exact prefix when a developer reminder precedes an effort update', () => {
  const model = 'gpt-6.3-astra';
  const initial = reasoningRequest({ ...body, model }, [], 'initial');
  const active = {
    ...body, model, reasoning: { effort: 'disabled' },
    input: [...body.input, { role: 'user', content: 'watch' }, { role: 'developer', content: 'time reminder' }],
  };
  const adjusted = reasoningRequest(active, initial.entries, 'initial');
  const next = reasoningRequest({
    ...active, input: [...active.input, { role: 'assistant', content: 'working' }],
  }, adjusted.entries, 'initial');
  assert.deepEqual(next.body.input.slice(0, -1), adjusted.body.input);
  const branch = reasoningRequest({ ...active, input: [{ role: 'user', content: 'other' }] }, next.entries, 'initial');
  assert.equal(branch.added.reset, true);
  assert.equal(branch.body.reasoning.effort, 'disabled');
  assert.equal(branch.body.input.length, 1);
});
