import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { isMainThread, Worker, workerData } from 'node:worker_threads';
import { importPi } from '../../pi-codex-native/tests/pi-host.mjs';

// Keep this loader test out of Bun's mock.module environment. It needs Pi's
// actual aliases for the native provider and both copies of the hash store.

if (isMainThread) {
  test('Codex FREEFORM input reaches hashline and replays with its original call type', async t => {
    const cwd = await mkdtemp(join(tmpdir(), 'pi-native-patch-'));
    t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 3 }));
    // Both loader instances cache SQLite handles. Exit the worker before removing them on Windows.
    const worker = new Worker(new URL(import.meta.url), {
      workerData: cwd,
      env: { ...process.env, PI_CODING_AGENT_DIR: cwd, PI_HASHLINE_DIR: join(cwd, 'store') },
    });
    const [code] = await once(worker, 'exit');
    assert.equal(code, 0);
  });
} else {
  const cwd = workerData;
  const { loadExtensions } = await importPi('dist/core/extensions/loader.js');
  const paths = ['../../../npm/node_modules/pi-hashline-edit-pro/index.ts', '../index.ts', '../../pi-codex-native/src/extension.ts'];
  const loaded = await loadExtensions(paths.map(p => fileURLToPath(new URL(p, import.meta.url))), cwd);
  assert.deepEqual(loaded.errors, []);
  const provider = loaded.runtime.pendingNativeProviderRegistrations.find(r => r.provider.id === 'openai-codex').provider;
  const tools = loaded.extensions.flatMap(ext => [...ext.tools.values()].map(tool => tool.definition));
  const patch = tools.find(tool => tool.name === 'apply_patch');
  const ctx = {
    cwd, tools, sessionManager: { getSessionId: () => 'case' },
    async executeTool(name, args) {
      const tool = tools.find(t => t.name === name);
      const result = await tool.execute('test', args, undefined, undefined, ctx);
      return { result, isError: result.isError === true };
    },
  };
  const model = (await provider.getModels()).find(m => m.id === 'gpt-6.3-astra');
  assert.ok(model);
  const input = '*** Begin Patch\n*** Add File: native.txt\n+from Codex\n*** End Patch\n';
  const item = { type: 'custom_tool_call', id: 'ctc_test', call_id: 'call_test', name: 'apply_patch', input };
  const responses = [
    { type: 'response.output_item.added', output_index: 0, item: { ...item, input: '' } },
    { type: 'response.custom_tool_call_input.delta', output_index: 0, item_id: item.id, delta: input },
    { type: 'response.output_item.done', output_index: 0, item },
  ];
  const apiKey = `test.${Buffer.from(JSON.stringify({
    'https://api.openai.com/auth': { chatgpt_account_id: 'test-account' },
  })).toString('base64url')}.test`;
  const requests = [];
  const messages = [{ role: 'user', content: 'patch', timestamp: 1 }];
  const run = supportsOpenAIGrammarTools => provider.stream(
    { ...model, baseUrl: 'https://codex.invalid', compat: { ...model.compat, supportsOpenAIGrammarTools } },
    { messages, tools: [patch] },
    {
      apiKey, transport: 'sse', maxRetries: 0,
      onPayload(payload) { requests.push(payload); },
      fetch: async () => {
        const events = [...responses.splice(0), { type: 'response.done', response: { status: 'completed', id: 'resp_test' } }];
        return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
      },
    },
  ).result();
  const assistant = await run(true);
  assert.equal(assistant.stopReason, 'toolUse', assistant.errorMessage);
  assert.equal(requests[0].tools[0].format.syntax, 'lark');
  const call = assistant.content[0];
  assert.equal(call.type, 'toolCall');
  assert.deepEqual(call.arguments, { input });
  const { result, isError } = await ctx.executeTool(call.name, call.arguments);
  assert.equal(isError, false);
  assert.equal(await readFile(join(cwd, 'native.txt'), 'utf8'), 'from Codex\n');
  messages.push(assistant, { role: 'toolResult', toolName: call.name, toolCallId: call.id, content: result.content, timestamp: 2 });
  for (const grammar of [true, false]) {
    assert.equal((await run(grammar)).stopReason, 'stop');
    const body = requests.at(-1);
    assert.equal(body.tools[0].type, grammar ? 'custom' : 'function');
    assert.deepEqual(body.input.at(-2), { ...item, status: 'completed' });
    const output = body.input.at(-1);
    assert.equal(output.type, 'custom_tool_call_output');
    assert.equal(output.call_id, item.call_id);
    assert.match(output.output, /\+[a-z]{5}│from Codex/);
  }
}
