import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as flush } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { importPi } from './pi-host.mjs';

const model = {
  provider: 'openai-codex', api: 'openai-codex-responses', baseUrl: 'https://chatgpt.com/backend-api',
  id: 'gpt-5.4', name: 'GPT-5.4', contextWindow: 272000, maxTokens: 128000, reasoning: true, input: ['text'],
};
const apiKey = `mock.${Buffer.from(JSON.stringify({
  'https://api.openai.com/auth': { chatgpt_account_id: 'fake' },
})).toString('base64url')}.mock`;
const payload = {
  rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000 }, secondary_window: { used_percent: 101 } },
  additional_rate_limits: [{ limit_name: 'Codex Spark', rate_limit: { primary_window: { used_percent: 8, window_minutes: 10080 } } }],
};

async function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'pi-quota-'));
  const old = process.env.PI_CODING_AGENT_DIR;
  const oldWebRun = process.env.PI_CODEX_WEB_RUN_BIN;
  process.env.PI_CODEX_WEB_RUN_BIN = process.execPath; // Quota tests must never start a Cargo build.
  process.env.PI_CODING_AGENT_DIR = temp;
  t.after(() => {
    if (oldWebRun === undefined) delete process.env.PI_CODEX_WEB_RUN_BIN;
    else process.env.PI_CODEX_WEB_RUN_BIN = oldWebRun;
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(temp, { recursive: true, force: true });
  });
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(payload));
  const auth = t.mock.fn(async () => ({ auth: { apiKey } }));
  const { loadExtensions } = await importPi('dist/core/extensions/loader.js');
  const loaded = await loadExtensions([fileURLToPath(new URL('../src/extension.ts', import.meta.url))], temp);
  assert.deepEqual(loaded.errors, []);
  Object.assign(loaded.runtime, {
    getActiveTools: () => [], setActiveTools() {}, getThinkingLevel: () => 'medium', setModel: async () => true,
  });
  const statuses = [];
  const ctx = {
    cwd: temp, mode: 'tui', hasUI: true, model: { ...model }, isProjectTrusted: () => true,
    modelRegistry: { getAvailable: () => [], getProviderAuth: auth },
    sessionManager: { getSessionId: () => 'fake', getBranch: () => [], getEntries: () => [], getHeader: () => null, getSessionFile() {} },
    ui: { setStatus(key, value) { if (key === 'codex-usage') statuses.push(value); }, setWidget() {}, notify() {}, theme: { fg: (_, s) => s } },
  };
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  async function emit(type, reason) {
    for (const handler of loaded.extensions[0].handlers.get(type)) {
      await handler({ type, reason, model: ctx.model, toolResults: [] }, ctx);
    }
    await flush();
  }
  return { emit, ctx, auth, fetch, statuses, commands: loaded.extensions[0].commands };
}

test('Native quota status uses usage only, throttles turns, picks Spark and stops on reload', async t => {
  const { emit, ctx, fetch, statuses, commands } = await fixture(t);
  await emit('session_start', 'startup');
  assert.deepEqual(statuses, ['Codex 5h 75% · 7d 0% left']);
  ctx.getContextUsage = () => ({ tokens: null, contextWindow: 272000, percent: null });
  const notices = [];
  ctx.ui.notify = text => notices.push(text);
  await commands.get("status").handler("", ctx);
  assert.match(notices[0], /Context: unknown \/ 272,000/);
  assert.match(notices[0], /Codex 5h 75% · 7d 0% left/);
  await emit('model_select');
  await emit('turn_end');
  assert.equal(fetch.mock.callCount(), 1);
  t.mock.timers.tick(15000);
  await emit('turn_end');
  assert.equal(fetch.mock.callCount(), 2);
  ctx.model = { ...model, id: 'gpt-5.3-codex-spark' };
  await emit('model_select');
  assert.equal(statuses.at(-1), undefined);
  await commands.get("codex").handler("status", ctx);
  assert.doesNotMatch(notices.at(-1), /5h 75%/);
  t.mock.timers.tick(15000);
  await flush();
  assert.equal(statuses.at(-1), 'Spark 7d 92% left');
  fetch.mock.mockImplementationOnce(async () => Response.json({ rate_limit: payload.rate_limit }));
  t.mock.timers.tick(60000);
  await flush();
  assert.equal(statuses.at(-1), undefined);
  await emit('session_shutdown', 'reload');
  t.mock.timers.tick(120000);
  await flush();
  assert.equal(fetch.mock.callCount(), 4);
  for (const { arguments: [url, opts] } of fetch.mock.calls) {
    assert.equal(url, 'https://chatgpt.com/backend-api/wham/usage');
    assert.equal(opts.method, 'GET');
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.headers.has('x-openai-codex-luna-reserve'), false);
  }
});

test('Only live canonical TUI targets poll; switch and shutdown invalidate late responses', async t => {
  const { emit, ctx, auth, fetch, statuses } = await fixture(t);
  ctx.mode = 'rpc';
  await emit('session_start', 'startup');
  await emit('turn_end');
  ctx.mode = 'tui';
  for (const diff of [{ provider: 'other' }, { api: 'other' }, { baseUrl: 'https://example.org' }, { id: 'gpt-reserve' }]) {
    ctx.model = { ...model, ...diff };
    await emit('model_select');
  }
  assert.equal(auth.mock.callCount(), 0);
  const pending = Promise.withResolvers();
  fetch.mock.mockImplementationOnce(() => pending.promise);
  ctx.model = model;
  await emit('model_select');
  const signal = fetch.mock.calls[0].arguments[1].signal;
  ctx.model = { ...model, provider: 'other' };
  await emit('model_select');
  assert.ok(signal.aborted);
  t.mock.timers.tick(120000);
  ctx.model = model;
  await emit('model_select');
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(statuses.at(-1), 'Codex 5h 75% · 7d 0% left');
  const count = statuses.length;
  pending.resolve(Response.json({}));
  await flush();
  assert.equal(statuses.length, count);
  const delayedAuth = Promise.withResolvers();
  auth.mock.mockImplementationOnce(() => delayedAuth.promise);
  t.mock.timers.tick(60000);
  await emit('session_shutdown', 'quit');
  delayedAuth.resolve({ auth: { apiKey } });
  await flush();
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(statuses.at(-1), undefined);
});

test('Status discards timed-out data, retries on schedule and rejects noncanonical auth', async t => {
  const { emit, fetch, auth, statuses } = await fixture(t);
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const pending = Promise.withResolvers();
  fetch.mock.mockImplementationOnce(() => pending.promise);
  await emit('session_start', 'reload');
  assert.equal(timeout.mock.calls[0].arguments[0], 10000);
  timeout.mock.restore();
  deadline.abort();
  assert.ok(fetch.mock.calls[0].arguments[1].signal.aborted);
  pending.resolve(Response.json(payload));
  await flush();
  assert.equal(statuses.at(-1), undefined);
  t.mock.timers.tick(60000);
  await flush();
  assert.equal(statuses.at(-1), 'Codex 5h 75% · 7d 0% left');
  auth.mock.mockImplementationOnce(async () => ({ auth: { apiKey, baseUrl: 'https://example.org' } }));
  t.mock.timers.tick(60000);
  await flush();
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(statuses.at(-1), undefined);
  await emit('session_shutdown', 'quit');
});
