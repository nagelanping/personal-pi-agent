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

test('native split follows Pi’s projected turn boundaries except for our reminders', async t => {
  const { loadExtensions } = await import(hostModuleURL('core/extensions/loader.js'));
  const { prepareCompaction } = await import(hostModuleURL('core/compaction/compaction.js'));
  const { USAGE_REMINDER } = await import('../usage-reminder.ts');
  const path = fileURLToPath(new URL('../index.ts', import.meta.url));
  const loaded = await loadExtensions([path], process.cwd());
  assert.deepEqual(loaded.errors, []);
  const [handle] = loaded.extensions[0].handlers.get('session_before_compact');
  const model = { provider: 'mock', id: 'chat', maxTokens: 32768 };
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  const usage = { ...cost, totalTokens: 0, cost };
  const user = content => ({ type: 'message', message: { role: 'user', content } });
  const marker = { type: 'custom_message', customType: USAGE_REMINDER, content: 'watermark', display: false };
  const foreign = { ...marker, customType: 'subagent-update', content: 'external update' };
  const batch = id => [
    { type: 'message', id, message: { role: 'assistant', stopReason: 'toolUse', usage,
      content: [{ type: 'toolCall', id, name: 'read', arguments: { path: `${id}.ts` } }] } },
    { type: 'message', message: { role: 'toolResult', toolName: 'read', toolCallId: id, isError: false,
      content: [{ type: 'text', text: `${id}-result ${'x'.repeat(8000)}` }] } },
  ];
  async function run(before, middle, failures = 0) {
    const branchEntries = [...before, ...batch('first'), ...middle, ...batch('second'), ...batch('tail')]
      .map((entry, i, entries) => ({ id: `e${i}`, timestamp: new Date(0).toISOString(),
        parentId: i ? entries[i - 1].id ?? `e${i - 1}` : null, ...entry }));
    const preparation = prepareCompaction(branchEntries, { enabled: true, keepRecentTokens: 2200, reserveTokens: 500 });
    assert.equal(preparation.firstKeptEntryId, 'tail');
    if (middle.length) assert.equal(preparation.turnPrefixMessages[0].customType, middle.at(-1).customType);
    const original = structuredClone(preparation);
    const prompts = [];
    const result = await handle({ reason: 'manual', customInstructions: '-nc test-focus', branchEntries,
      preparation, signal: new AbortController().signal }, {
      model, sessionManager: { getSessionId: () => 'mock' }, ui: { notify() {} },
      modelRegistry: { getAvailable: () => [model], streamSimple(_, context) {
        prompts.push(context.messages.at(-1).content[0].text);
        const text = prompts.length <= failures ? '' : 'checkpoint';
        return { result: async () => ({ stopReason: 'stop', content: [{ type: 'text', text }] }) };
      } },
    });
    assert.deepEqual(preparation, original);
    if (failures >= 2) assert.deepEqual(result, { cancel: true });
    else {
      assert.equal(result.compaction.firstKeptEntryId, 'tail');
      assert.equal(result.compaction.tokensBefore, preparation.tokensBefore);
      assert.deepEqual(result.compaction.details.readFiles, ['first.ts', 'second.ts']);
    }
    for (const prompt of prompts) {
      assert.match(prompt, /test-focus/);
      assert.match(prompt, /latest user corrections/);
      assert.doesNotMatch(prompt, /tail-result|watermark/);
    }
    return prompts;
  }
  const goal = user('actual goal');
  await t.test('single long turn matches the one-call baseline', async () => {
    const baseline = await run([goal], []);
    assert.equal(baseline.length, 1);
    assert.match(baseline[0], /actual goal.*first-result.*second-result.*## Original Request/s);
    assert.deepEqual(await run([goal], [marker]), baseline);
    assert.deepEqual(await run([goal, marker], [marker]), baseline);
  });
  await t.test('earlier history stays separate; external custom starts its own span', async () => {
    for (const start of [goal, foreign]) {
      const before = [user('older history'), start];
      const baseline = await run(before, []);
      assert.equal(baseline.length, 2);
      assert.match(baseline[0], /older history/);
      assert.match(baseline[1], new RegExp(start.content ?? start.message.content));
      assert.deepEqual(await run(before, [marker]), baseline);
    }
    const external = await run([goal], [foreign]);
    assert.equal(external.length, 2);
    assert.match(external[1], /external update/);
    assert.doesNotMatch(external[1], /actual goal/);
  });
  await t.test('no surviving start: update prior summary without inventing a prefix', async () => {
    const before = [{ type: 'compaction', firstKeptEntryId: 'first', summary: 'prior checkpoint', tokensBefore: 100 }];
    const prompts = await run(before, [marker]);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /first-result.*second-result.*prior checkpoint/s);
    assert.deepEqual(prompts, await run(before, []));
  });
  await t.test('empty result retries the same repaired span trimmed, then cancels on repeat failure', async () => {
    const prompts = await run([goal], [marker], 1);
    assert.equal(prompts.length, 2);
    for (const prompt of prompts) assert.match(prompt, /actual goal.*first-result.*second-result/s);
    assert.ok(prompts[1].length < prompts[0].length);
    assert.deepEqual(await run([goal], [marker], 2), prompts);
  });
});
