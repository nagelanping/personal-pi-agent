import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { importPi } from './pi-host.mjs';

test('usage uses Pi select and confirm in TUI and RPC; retry reuses the same request ID', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-quota-'));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prior;
    await rm(dir, { recursive: true, force: true });
  });
  const requests = [], branch = [], frames = [], prompts = [], errors = [];
  const inputs = ['Refresh', 'Redeem one credit', 'Redeem one credit', 'Retry credit reset', 'Close'];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push(init);
    if (url.endsWith('/usage')) return Response.json({ plan_type: 'plus\x1b[2J', rate_limit: { primary: { used_percent: 95 } } });
    if (url.endsWith('/consume')) return Response.json({ code: prompts.length === 2 ? 'unknown' : 'reset' });
    return Response.json({ available_count: 1 });
  });
  const { loadExtensions } = await importPi('dist/core/extensions/loader.js');
  const loaded = await loadExtensions([fileURLToPath(new URL('../src/extension.ts', import.meta.url))], dir);
  assert.deepEqual(loaded.errors, []);
  loaded.runtime.appendEntry = (customType, data) => branch.push({ type: 'custom', customType, data });
  const usage = loaded.extensions[0].commands.get('usage');
  const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'test' } };
  const ctx = {
    mode: 'tui', hasUI: true, sessionManager: { getBranch: () => branch },
    modelRegistry: { getProviderAuth: () => ({ auth: { apiKey: `test.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.test` } }) },
    ui: {
      custom: assert.fail,
      confirm(title, message) { prompts.push([title, message]); return prompts.length > 1; },
      notify(message, kind) { if (kind === 'error') errors.push(message); },
      select(title, actions) { frames.push([title, actions]); return inputs.shift(); },
    },
  };
  await usage.handler('', ctx);
  assert.deepEqual(errors, []);
  assert.equal(prompts.length, 3);
  assert.match(prompts[2][1], /same pending reset/);
  assert.equal(requests.filter(req => req.method === 'GET').length, 8);
  const posts = requests.filter(req => req.method === 'POST');
  assert.equal(posts.length, 2);
  assert.equal(posts[0].body, posts[1].body);
  assert.equal(JSON.parse(posts[0].body).redeem_request_id, branch[0].data.id);
  assert.equal(branch.at(-1).data, null);
  assert.deepEqual(frames[3][1], ['Refresh', 'Retry credit reset', 'Close']);
  await usage.handler('', { ...ctx, mode: 'rpc' });
  assert.match(frames.at(-1)[0], /5% remaining/);
  assert.doesNotMatch(frames.at(-1)[0], /\x1b/);
  assert.deepEqual(frames.at(-1)[1], ['Refresh', 'Redeem one credit', 'Close']);
});
