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
  for (const [reason, partial] of [['stop', '  '], ['aborted', 'partial'], ['toolUse', 'partial']]) {
    let calls = 0;
    ctx.modelRegistry.streamSimple = () => {
      const prefix = ++calls % 2 === 0;
      return { result: async () => ({
        stopReason: prefix ? reason : 'stop',
        content: [{ type: 'text', text: prefix ? partial : body }],
      }) };
    };
    assert.deepEqual(await handle(event, ctx), { cancel: true }, `${reason} split prefix`);
    assert.equal(calls, 4);
  }
});

test('compaction preserves folded unverifiedFiles and all tools register guidance', async () => {
  const { loadExtensions } = await import(hostModuleURL('core/extensions/loader.js'));
  const { SessionManager } = await import(hostModuleURL('core/session-manager.js'));
  const path = fileURLToPath(new URL('../index.ts', import.meta.url));
  const loaded = await loadExtensions([path], process.cwd());
  assert.deepEqual(loaded.errors, []);

  const tools = loaded.extensions[0].tools;
  for (const name of ['context_status', 'fold_context', 'recall_context', 'manage_context']) {
    const tool = tools.get(name);
    assert.ok(tool, `tool ${name} registered`);
    assert.ok(typeof tool.definition.promptSnippet === 'string' && tool.definition.promptSnippet.trim(), `${name} has promptSnippet`);
  }
  for (const name of ['fold_context', 'recall_context', 'manage_context']) {
    const guidelines = tools.get(name).definition.promptGuidelines;
    assert.ok(Array.isArray(guidelines) && guidelines.length > 0, `${name} has promptGuidelines`);
  }

  const model = { provider: 'mock', id: 'chat', maxTokens: 32768, reasoning: true };
  const prompts = [];
  const ctx = {
    sessionManager: SessionManager.inMemory(), model, ui: { notify() {} },
    modelRegistry: {
      getAvailable: () => [model],
      streamSimple(_, context) {
        prompts.push(context.messages.at(-1).content[0].text);
        return { result: async () => ({ stopReason: 'stop', content: [{ type: 'text', text: '## Goal\nKeep going.' }] }) };
      },
    },
  };
  const branchEntries = [
    { type: 'message', id: 'u1', parentId: null, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'hi', timestamp: 0 } },
    {
      type: 'custom',
      id: 'f1',
      parentId: 'u1',
      timestamp: '2026-01-01T00:00:01Z',
      customType: 'context-manager.fold',
      data: {
        version: 1,
        opId: 'op1',
        name: 'partial-patch',
        core: 'attempted patch',
        body: '',
        targetIds: ['u1'],
        turnCount: 1,
        tokens: 100,
        files: { readFiles: ['a.ts'], modifiedFiles: ['b.ts'], unverifiedFiles: ['pending.ts'] },
      },
    },
    { type: 'message', id: 'tail', parentId: 'f1', timestamp: '2026-01-01T00:00:02Z', message: { role: 'user', content: 'next', timestamp: 1 } },
  ];
  const event = {
    reason: 'manual', customInstructions: '-nc', branchEntries, signal: new AbortController().signal,
    preparation: {
      firstKeptEntryId: 'tail', tokensBefore: 5000, isSplitTurn: false,
      messagesToSummarize: [{ role: 'user', content: 'hi', timestamp: 0 }], turnPrefixMessages: [],
      fileOps: { read: new Set(), written: new Set(), edited: new Set() },
    },
  };
  const [handle] = loaded.extensions[0].handlers.get('session_before_compact');
  const { compaction } = await handle(event, ctx);
  assert.match(prompts[0], /synopsis\/partial-patch/);
  assert.match(prompts[0], /pending\.ts/);
  assert.deepEqual(compaction.details.unverifiedFiles, ['pending.ts']);
  assert.deepEqual(compaction.details.modifiedFiles, ['b.ts']);
  assert.deepEqual(compaction.details.readFiles, ['a.ts']);

  // Second consecutive compaction with no new folds still passes prior unverifiedFiles in prompt & details.
  prompts.length = 0;
  const secondBranch = [
    ...branchEntries,
    {
      type: 'compaction',
      id: 'cmp1',
      parentId: 'tail',
      timestamp: '2026-01-01T00:00:03Z',
      summary: '## Goal\nSummary that omitted pending path.',
      firstKeptEntryId: 'tail',
      tokensBefore: 5000,
      details: compaction.details,
    },
    { type: 'message', id: 'tail2', parentId: 'cmp1', timestamp: '2026-01-01T00:00:04Z', message: { role: 'user', content: 'again', timestamp: 2 } },
  ];
  const second = await handle({
    ...event,
    branchEntries: secondBranch,
    preparation: { ...event.preparation, firstKeptEntryId: 'tail2' },
  }, ctx);
  assert.match(prompts[0], /pending\.ts/);
  assert.deepEqual(second.compaction.details.unverifiedFiles, ['pending.ts']);
});
