import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { hostModuleURL } from './pi-test-host.mjs';

test('native split summaries receive handoff guidance even without user focus', async () => {
  const { loadExtensions } = await import(hostModuleURL('core/extensions/loader.js'));
  const { SessionManager } = await import(hostModuleURL('core/session-manager.js'));
  const path = fileURLToPath(new URL('../index.ts', import.meta.url));
  const loaded = await loadExtensions([path], process.cwd());
  assert.deepEqual(loaded.errors, []);
  const model = { provider: 'mock', id: 'chat', maxTokens: 32768, reasoning: true };
  const prompts = [];
  const body = 'Example:\n<read-files>\nexample.ts\n</read-files>\nStill needed.';
  const ctx = {
    sessionManager: SessionManager.inMemory(), model, ui: { notify() {} },
    modelRegistry: {
      getAvailable: () => [model],
      streamSimple(_, context) {
        prompts.push(context.messages.at(-1).content[0].text);
        return { result: async () => ({ stopReason: 'stop', content: [{ type: 'text', text: body }] }) };
      },
    },
  };
  const user = content => ({ role: 'user', content, timestamp: 0 });
  const event = {
    reason: 'manual', customInstructions: '-nc', branchEntries: [], signal: new AbortController().signal,
    preparation: {
      firstKeptEntryId: 'tail', tokensBefore: 5000, isSplitTurn: true,
      messagesToSummarize: [user('history')], turnPrefixMessages: [user('correction')],
      fileOps: { read: new Set(['actual.ts']), written: new Set(), edited: new Set() },
    },
  };
  const [handle] = loaded.extensions[0].handlers.get('session_before_compact');
  const { compaction } = await handle(event, ctx);
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) {
    assert.match(prompt, /latest user corrections/i);
    assert.match(prompt, /before retrying/i);
    assert.doesNotMatch(prompt, /COMPACTION CHECKPOINT/);
  }
  assert.equal(compaction.summary.split(body).length, 3);
  assert.equal(compaction.summary.split('actual.ts').length, 2);
});
