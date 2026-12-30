import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { hostModuleURL } from './pi-test-host.mjs';
import { registerFold, listSynopses, projectedTokens, collectCompactedFoldFiles } from '../fold.ts';
import { registerRecall } from '../recall.ts';
import { operationState } from '../operations.ts';
import { inspectGroups } from '../workset.ts';

const { SessionManager, buildSessionProjection } = await import(hostModuleURL('core/session-manager.js'));
const text = text => ({ type: 'text', text });
const large = 'x'.repeat(4000);
const call = (id, name, args) => ({ type: 'toolCall', id, name, arguments: args });
const result = (c, value = 'OK', extra = {}) => ({ role: 'toolResult', toolName: c.name, toolCallId: c.id,
  isError: false, content: [text(value)], ...extra });

function host(usage = null) {
  const sm = SessionManager.inMemory(), tools = new Map(), hooks = new Map();
  const prompts = [];
  const pi = { on: (name, fn) => hooks.set(name, fn), registerTool: t => tools.set(t.name, t),
    registerCommand: (name, cmd) => hooks.set('/' + name, cmd.handler), sendUserMessage: text => prompts.push(text) };
  registerFold(pi, { onCommitted() {} });
  registerRecall(pi);
  const ctx = { sessionManager: sm, isIdle: () => true, getContextUsage: () => usage, ui: { notify() {} } };
  const project = () => sm.buildSessionProjection();
  const tokens = () => projectedTokens(project().messages);
  const view = id => project().entries.find(e => e.sourceEntry.id === id)?.messages[0];
  let n = 0;
  const user = () => sm.appendMessage({role: 'user', content: 'continue'});
  user();
  const assistant = content => ({role: 'assistant', stopReason: 'toolUse', content});
  function work(name, size = 4000, path = `src/a${n}.ts`) {
    const value = 'x'.repeat(size);
    const c = call('call_' + n++, name, name === 'write' ? { path, content: value } : { path });
    const aid = sm.appendMessage(assistant([c]));
    const rid = sm.appendMessage(result(c, name === 'write' ? `Successfully wrote ${Buffer.byteLength(value)} bytes to ${path}` : value));
    return {aid, rid};
  }
  const invoke = (name, args, id = 'probe') => tools.get(name).execute(id, args, undefined, undefined, ctx);
  async function run(name, args = {}, beforeCommit) {
    const c = call('call_' + n++, name, args), message = assistant([c]);
    const messageEntryId = sm.appendMessage(message);
    const out = await invoke(name, args, c.id);
    assert.ok(!out.isError, out.content[0].text);
    const r = result(c, '', out), rid = sm.appendMessage(r);
    const event = { outcome: 'completed', entries: [], message, messageEntryId, toolResults: [r], toolResultEntryIds: [rid],
      context: { contextEntries: project().entries } };
    beforeCommit?.(event);
    const drafts = hooks.get('turn_end')(event, ctx)?.entries ?? [];
    for (const d of drafts) {
      if (d.type === 'custom') sm.appendCustomEntry(d.customType, d.data);
      else if (d.type === 'context_edit') sm.appendContextEdit(d.targetId, d.replacement);
      else assert.fail(`unexpected draft ${d.type}`);
    }
    return { rid, out, drafts };
  }
  const status = async (args = {view:'segments'}) => JSON.parse((await run('context_status', args)).out.content[0].text);
  const fold = (s, name, beforeCommit) => run('fold_context', {plan:s.plan, targets:s.segments.map(x => x.id), name, core:'Checked sources.'}, beforeCommit);
  return {sm, invoke, project, view, user, assistant, work, run, status, fold, tokens, prompts,
    command: focus => hooks.get('/fold')(focus, ctx)};
}

test('/fold requests a fresh plan for a single large request, not a stale handle or a no-op', async () => {
  const h = host();
  await h.command('');
  h.work('read', 50);
  h.work('write', 1200);
  await h.command('');
  assert.equal(h.prompts.length, 0);
  h.work('write');
  await h.command('资料');
  assert.match(h.prompts[0], /context_status.*segments.*\nUser focus: 资料/);
});

test('/fold finds a large late segment beyond tiny closed turns and the first page', async () => {
  const h = host();
  for (let i=0; i<3; i++) {
    h.sm.appendMessage({role:'assistant',stopReason:'stop',content:[text('ok')]});
    h.user();
  }
  for (let i=0; i<21; i++) {
    h.work('read', 10);
    h.sm.appendCustomMessageEntry('subagent-update','progress',false);
  }
  h.work('write', 16000);
  const s = await h.status();
  assert.ok(s.totalCandidates > 0 && s.segments.every(row => row.estimatedSavings === 0));
  assert.equal(s.bestSegment.offset, 21);
  await h.command('');
  assert.match(h.prompts[0], /context_status.*segments.*offset:21/);
});

test('a segment warns about losing a larger complete turn before selection', async () => {
  const h = host(), startId = h.sm.getLeafId();
  h.work('read');
  const endId = h.sm.appendMessage({role:'assistant',stopReason:'stop',content:[text(large.repeat(6))]});
  for (let i=0; i<3; i++) h.user();
  const s = await h.status();
  assert.deepEqual(s.segments[0].wholeTurn,{startId,endId,tokens:s.totalFoldableTokens});
  assert.equal(s.bestSegment, undefined);
  assert.equal(s.workingSet.over, null);
  assert.equal(s.workingSet.estimatedSavings, s.totalFoldableTokens - 250);
});

test('retain a rule among completed logs; the excepted source stays visible and out of the journal', async t => {
  const h = host({tokens:106000,contextWindow:600000});
  const rule = call('rule','read',{path:'ops/west.rules'});
  h.sm.appendMessage(h.assistant([rule]));
  const keep = h.sm.appendMessage(result(rule, '水位大于 47 时停止，禁止自动补发，需双人复核。'));
  const logs = Array.from({length:21}, (_,i)=>h.work('read',5000,`trace/${i}.txt`));
  const initial = h.tokens();
  const s = await h.status();
  assert.deepEqual(s.workingSet,{target:96000,over:10000,estimatedSavings:s.segments[0].estimatedSavings});
  assert.deepEqual(s.segments[0].shortReads,[{id:keep,path:rule.arguments.path}]);
  const params = {plan:s.plan,targets:['s1'],name:'checks',core:'只读。检查 ops/west.rules，复核人未定。'};
  for (const except of [[keep, keep], [logs[0].aid], ['s1'], [keep,...logs.map(l=>l.rid)]])
    assert.match((await h.invoke('fold_context',{...params,except})).content[0].text,/except/);
  const {out} = await h.run('fold_context',{...params,except:[keep]});
  assert.ok(out.content[0].text.includes(keep));
  assert.deepEqual(h.view(keep),h.sm.getEntry(keep).message);
  assert.match(h.view(logs[0].rid).content[0].text,/ops\/west\.rules.*\n.*"view":"index"/);
  const branch = h.sm.getBranch(), [fold] = listSynopses(branch);
  assert.deepEqual(fold.targetIds, logs.map(l=>l.rid));
  assert.ok(!fold.files.readFiles.includes(rule.arguments.path));
  assert.equal(operationState(branch,h.project()).recent[0].status,'applied');
  assert.ok(h.tokens() < initial / 8);
  t.diagnostic(`21 logs and 1 retained rule: ${initial} -> ${h.tokens()} tokens`);
  assert.equal((await h.status()).segments[0].results,1); // except never pins
});

test('a kept parallel read prevents shortening any sibling arguments or claiming their savings', async () => {
  const h = host();
  const w = call('w','write',{path:'dest',content:large.repeat(3)}), r = call('r','read',{path:'keep'});
  const aid = h.sm.appendMessage(h.assistant([w,r]));
  const kept = h.sm.appendMessage(result(r,'keep'));
  const receipt = h.sm.appendMessage(result(w,'Successfully wrote 12000 bytes to dest'));
  const log = h.work('read',9000);
  const s = await h.status();
  const params = {plan:s.plan,targets:['s1'],except:[kept],name:'mixed',core:'Wrote dest.'};
  assert.ok(s.segments[0].argumentSavings>2500);
  assert.match((await h.invoke('fold_context',{...params,except:[kept,log.rid]})).content[0].text,/not reduce/);
  await h.run('fold_context',params);
  assert.deepEqual(h.view(kept),h.sm.getEntry(kept).message);
  assert.deepEqual(h.view(aid),h.sm.getEntry(aid).message);
  assert.match(h.view(receipt).content[0].text,/synopsis\/mixed/);
});

test('a spent segments page retires across folds, but a page with usable result handles survives', async () => {
  for (const view of ['segments','all']) {
    const h = host();
    const keep = h.work('read', 100).rid;
    h.work('read');
    h.sm.appendCustomMessageEntry('subagent-update','phase complete',false);
    h.work('read');
    const page = await h.run('context_status',{view});
    const {plan, segments} = JSON.parse(page.out.content[0].text);
    assert.equal(segments.length,2);
    await h.run('fold_context',{plan,targets:['s1'],except:[keep],name:'first',core:'Retain the rule.'});
    assert.equal(h.view(page.rid).content[0].text,page.out.content[0].text);
    await h.run('fold_context',{plan,targets:['s2'],name:'second',core:'Complete.'});
    assert.equal(listSynopses(h.sm.getBranch()).length,2);
    assert.equal(h.view(page.rid).content[0].text.includes('obsolete'),view === 'segments');
    assert.deepEqual(h.view(keep),h.sm.getEntry(keep).message);
  }
});

test('a result-only fold can be located by filename and verified by Unicode range after compaction', async t => {
  const h = host(), path = 'C:\\数据\\lane-v2.toml';
  const value = 'key_rp = "brown-moon-083"\r\nGateId = "QV-8724"';
  const body = '# 🌙\r\n'.repeat(3600) + value;
  const c = call('file','read',{path});
  h.work('read',8000);
  h.sm.appendMessage(h.assistant([c]));
  const rid = h.sm.appendMessage(result(c,body));
  h.work('read',8000);
  const s = await h.status();
  await h.fold(s,'crossing');
  const next = h.sm.appendMessage({role:'user',content:'New limit: 23. No retries.'});
  h.sm.appendCompaction('Historical work omitted.',next,20000);
  const recall = async args => (await h.invoke('recall_context', args)).content[0].text;
  const first = await recall({name:'crossing',query:''});
  assert.ok(!first.includes('QV-8724'));
  const index = await recall({name:'crossing',view:'index',query:'LANE-V2'});
  assert.ok(index.includes(`${rid} toolResult read ${JSON.stringify(path)}`));
  assert.doesNotMatch(index,/ call=|src\/a/); // no ownership of the assistant
  const [_,entryId,block,length] = index.match(/\n(\w+) toolResult read .*? (\d+):(\d+) /);
  assert.equal(Number(length),Array.from(body).length);
  const exact = await recall({sources:[{entryId,block:Number(block),start:Number(length)-63,end:Number(length)}]});
  assert.ok(exact.endsWith(value));
  assert.ok(index.length + exact.length < first.length / 2);
  t.diagnostic(`Source index + verified tail: ${index.length + exact.length} chars; unfiltered first page: ${first.length}`);
});

test('the index names the original write block, not just the receipt, for a parallel archived call', async () => {
  const h = host(), path = '\\\\share\\中文\\a.ts';
  const read = call('r','read',{path:'unrelated.txt'});
  const write = call('w','write',{path,content:large});
  const aid = h.sm.appendMessage(h.assistant([text('keep'),read,write]));
  const rid = h.sm.appendMessage(result(write,`Successfully wrote 4000 bytes to ${path}`));
  h.sm.appendMessage(result(read,large));
  await h.fold(await h.status(),'wrote');
  const index = await h.invoke('recall_context',{name:'wrote',view:'index',query:'a.ts'});
  assert.ok(index.content[0].text.includes(`${rid} toolResult write ${JSON.stringify(path)} call=${aid}:2`));
  assert.doesNotMatch(index.content[0].text,/unrelated|x{50}/);
  const original = await h.invoke('recall_context',{sources:[{entryId:aid,block:2}],limit:8000});
  assert.ok(original.content[0].text.includes(large));
});

test('group management checks plan scope both at execution and at commit', async () => {
  for (const mode of ['new user','revision','commit','normal']) {
    const h = host(), request = h.sm.getLeafId(), {rid} = h.work('read');
    const s = await h.status({});
    const ops = {plan:s.plan,ops:[{action:'drop', targets:[s.groups[0].id]}]};
    if (mode === 'new user') h.user();
    if (mode === 'revision') h.sm.appendContextEdit(request,{content:'revise'});
    if (mode === 'normal' || mode === 'commit') {
      await h.run('manage_context', ops, e => {
        if (mode === 'commit') e.entries.push({type:'context_edit',targetId:request,replacement:{content:'revise'}});
      });
    } else {
      assert.match((await h.invoke('manage_context', ops)).content[0].text, /stale/);
    }
    assert.equal(h.view(rid).content[0].text === large, mode !== 'normal');
  }
});

test('a message-editor revision invalidates the plan, even with the same latest request ID', async () => {
  const h = host();
  const request = h.sm.getLeafId();
  h.work('write');
  const s = await h.status();
  h.sm.appendContextEdit(request, {content:'Correction'});
  assert.match((await h.invoke('fold_context', {plan:s.plan, targets:['s1'], name:'no', core:'no'})).content[0].text,/stale/);
  await h.fold(await h.status(), 'fresh');
  assert.equal(h.view(request).content, 'Correction');
  assert.equal(listSynopses(h.sm.getBranch()).length, 1);
});

test('40 writes: recover long arguments without detaching results, including after CRLF session replay', async t => {
  const h = host();
  const paths = ['C:\\中文 文件\\例.ts', '\\\\server\\共享\\例.ts', '/work/a:b.ts'];
  const writes = Array.from({length:40}, (_, i) => h.work('write', 4000, paths[i]));
  const initial = h.tokens();
  const s = await h.status();
  assert.equal(s.totalCandidates, 0);
  assert.equal(s.totalSegments, 2);
  assert.ok(s.totalSegmentTokens > 38000 && s.totalGroupTokens < 1500);
  assert.equal(s.groups, undefined);
  const {drafts} = await h.fold(s, 'writes');
  assert.equal(drafts[0].data.version, 2);
  assert.doesNotMatch(JSON.stringify(drafts[0]), /x{100}/);
  assert.ok(h.tokens() < initial / 6);
  t.diagnostic(`40 writes: ${initial} -> ${h.tokens()} tokens including status and fold`);
  const branch = h.sm.getBranch().map(row => JSON.parse(JSON.stringify(row) + '\r\n'));
  const projected = buildSessionProjection(branch);
  assert.deepEqual(operationState(branch, projected).recent.map(o => o.status), ['applied']);
  assert.equal(inspectGroups(branch, projected).segments.length, 0);
  assert.deepEqual(collectCompactedFoldFiles(branch, null).modifiedFiles, [...paths, ...Array.from({length:37}, (_,i)=>`src/a${i+3}.ts`)].sort());
  for (const [i, {aid}] of writes.entries()) {
    const c = projected.messages[2*i+1].content[0];
    assert.equal(c.id, projected.messages[2*i+2].toolCallId);
    assert.equal(c.arguments.path, h.sm.getEntry(aid).message.content[0].arguments.path);
    assert.match(c.arguments.content, new RegExp(`"entryId":"${aid}","block":0`));
    const copy = await h.invoke('recall_context', {sources:[{entryId:aid,block:0}], limit:8000});
    assert.ok(copy.content[0].text.includes(large));
  }
  assert.ok((await h.invoke('recall_context', {name:'writes',query:'',limit:8000})).content[0].text.includes(large));
});

test('folded, protected and interrupted steps separate runs, without hiding historical requests', async () => {
  const h = host();
  const a = h.work('read');
  const b = h.work('read');
  const first = await h.status({});
  await h.run('fold_context', {plan:first.plan, targets:[a.rid], name:'one', core:'ok'});
  h.sm.appendCustomMessageEntry('subagent-notification','done',true);
  const c = h.work('read');
  h.user();
  const d = h.work('read');
  const s = await h.status({});
  assert.deepEqual(s.groups.map(g=>g.assistantId), [d.aid]);
  assert.deepEqual(s.segments.map(x=>x.first), [b.aid, c.aid, d.aid]);
  const attempt = targets => h.invoke('fold_context', {plan:s.plan, targets, name:'no', core:'ok'});
  for (const ids of [[b.rid], ['s1','s2'], ['s2','s3'], ['s3','s3'], ['s3',d.rid]]) assert.equal((await attempt(ids)).isError, true);
  await h.run('fold_context', {plan:s.plan, targets:['s1'], name:'two', core:'ok'});
  assert.match(h.view(b.rid).content[0].text, /synopsis\/two/);
  assert.equal(h.view(c.rid).content[0].text, large);
  assert.equal(h.view(d.rid).content[0].text, large);
  const old = await h.status();
  h.user();
  assert.match((await h.invoke('fold_context',{plan:old.plan,targets:['s1'],name:'stale',core:'no'})).content[0].text,/stale/);
  h.sm.appendCompaction('opaque', d.aid, 10000, {strategy:'openai-responses-compaction-v2',compactedWindow:[{}]});
  const tail = h.work('read');
  assert.deepEqual((await h.status()).segments.map(s=>s.first), [tail.aid]);
});

test('mixed parallel batch preserves sibling evidence and other plugin edits; pure batches retain prose and order', async () => {
  for (const mixed of [true, false]) {
    const h = host();
    const a = call('a','write',{path:'a',content:large}), b = call('b','read',{path:'b'});
    const prose = text('keep prose');
    const aid = h.sm.appendMessage(h.assistant([prose,a,b]));
    const bid = h.sm.appendMessage(result(b,large));
    const rid = h.sm.appendMessage(result(a));
    if (mixed) await h.run('manage_context',{ops:[{action:'pin',targets:[rid],scope:'task',taskId:'A'}]});
    const status = await h.status();
    assert.equal(status.segments[0].argumentSavings > 0, !mixed);
    await h.fold(status,'mix');
    const [kept, first, last] = h.view(aid).content;
    assert.deepEqual(kept,prose);
    assert.deepEqual(last,b);
    assert.equal(first.arguments.content === large, mixed);
    assert.equal(h.view(rid).content[0].text === 'OK', mixed);
    assert.match(h.view(bid).content[0].text, /Folded context: synopsis\/mix/);
    assert.deepEqual(listSynopses(h.sm.getBranch())[0].files.modifiedFiles, mixed ? [] : ['a']);
  }
});

test('a scheduled or unknown write protects its receipt and all sibling arguments', async () => {
  for (const extra of [{details:{status:'scheduled'}}, {structuredContent:{status:'waiting-for-writer'}}, {status:'scheduled'}]) {
    const h = host();
    const a = call('a','write',{path:'a',content:large}), b = call('b','write',{path:'b',content:large});
    const aid = h.sm.appendMessage(h.assistant([a,b]));
    h.sm.appendMessage(result(a,`Successfully wrote to a\n\n--- Auto-read (hashline anchors) ---\n${large}`));
    const bid = h.sm.appendMessage(result(b,'check job 123 before retrying',extra));
    const s = await h.status({});
    assert.equal(s.segments[0].argumentSavings,0);
    assert.equal(s.groups[0].protected[0].id,bid);
    await h.fold(s,'mixed');
    assert.deepEqual(h.view(aid).content, [a,b]);
    assert.equal(h.view(bid).content[0].text,'check job 123 before retrying');
  }
});

test('undefined optional metadata on a sibling call survives a v2 JSON round-trip', async () => {
  const h = host();
  const a = call('a','write',{path:'a',content:large});
  const b = {...call('b','write',{path:'b',content:large}),thoughtSignature:undefined};
  h.sm.appendMessage(h.assistant([a,b]));
  for (const c of [a,b]) h.sm.appendMessage(result(c,`Successfully wrote to ${c.arguments.path}`));
  await h.fold(await h.status(),'roundtrip');
  const branch = JSON.parse(JSON.stringify(h.sm.getBranch()));
  assert.equal(operationState(branch,buildSessionProjection(branch)).recent[0].status,'applied');
});

test('Codex replays ordinary and grammar calls together after archive and reload without tool declarations', async () => {
  const { createJiti } = await import(hostModuleURL('core/extensions/jiti-loader.js'));
  const load = createJiti(import.meta.url, {fsCache:false, tryNative:false, alias:{
    '@earendil-works/pi-ai': fileURLToPath(hostModuleURL('../../pi-ai/dist/index.js')),
  }});
  const {convertResponsesMessages, CODEX_TOOL_CALL_PROVIDERS} = await load.import(
    fileURLToPath(new URL('../../pi-codex-native/src/responses/shared.ts',import.meta.url)));
  const model = {provider:'openai-codex',api:'openai-codex-responses',id:'codex-test',input:['text']};
  const h = host();
  const input = `*** Begin Patch\r\n*** Add File: 目录/新文件.txt\r\n+${large}\r\n*** End Patch`;
  const a = call('a|fc_a','write',{path:'a',content:large}), b = call('b|ctc_b','apply_patch',{input});
  const aid = h.sm.appendMessage({...h.assistant([a,b]), provider:model.provider, api:model.api, model:model.id});
  const row = 'A C:\\repo\\目录\\新文件.txt';
  h.sm.appendMessage(result(a,'Successfully wrote to a'));
  h.sm.appendMessage(result(b,`Success. Updated the following files:\r\n${row}`,{details:{completed:[row]}}));
  await h.fold(await h.status(),'grammar');
  const {messages} = buildSessionProjection(JSON.parse(JSON.stringify(h.sm.getBranch())));
  const wire = convertResponsesMessages(model,{messages:messages.slice(0,4)},CODEX_TOOL_CALL_PROVIDERS);
  assert.deepEqual(wire.slice(1).map(i=>[i.type,i.call_id]), [
    ['function_call','a'],['custom_tool_call','b'],['function_call_output','a'],['custom_tool_call_output','b'],
  ]);
  assert.match(wire[2].input, new RegExp(`\"entryId\":\"${aid}\",\"block\":1`));
  assert.doesNotMatch(JSON.stringify(wire), /x{100}/);
  assert.equal(h.sm.getEntry(aid).message.content[1].arguments.input, input);
});

test('2,048 steps: bounded segment page, no overlap, and a small final projection', async t => {
  const h = host();
  for (let i = 0; i < 2048; i++) h.work('read', 1024);
  const before = h.tokens();
  for (let i = 0; i < 4; i++) {
    const s = await h.status({view:'segments',limit:16});
    assert.equal(s.totalSegments, 64 - i * 16);
    assert.equal(s.segments.reduce((n,x)=>n+x.steps,0),512);
    assert.ok(JSON.stringify(s).length < 6000);
    await h.fold(s,'batch-'+i);
  }
  const folds = listSynopses(h.sm.getBranch());
  assert.equal(folds.length,4);
  assert.equal(new Set(folds.flatMap(f=>f.targetIds)).size,2048);
  assert.ok(h.tokens() < before/3);
  t.diagnostic(`2,048 steps: ${before} -> ${h.tokens()} tokens`);
});

test('same-boundary protections, prior plugin edits, and mismatched or partial journals fail closed', async () => {
  for (const mode of ['pin', 'edit', 'replay']) {
    const h = host(), {aid,rid} = h.work('write');
    const s = await h.status();
    const {drafts} = await h.fold(s,'archive', e => {
      if (mode === 'pin') e.entries.push({type:'custom',customType:'context-manager.retention',data:{version:1,opId:'p',items:[{id:aid,action:'pin',owner:'user',scope:'branch'}]}});
      if (mode === 'edit') e.entries.push({type:'context_edit',targetId:aid,replacement:{content:[text('external')]}});
    });
    if (mode !== 'replay') {
      assert.equal(listSynopses(h.sm.getBranch()).length,0);
      assert.deepEqual(h.view(rid), h.sm.getEntry(rid).message);
      continue;
    }
    const branch = h.sm.getBranch();
    for (let k=1; k<=4; k++) {
      const prefix = branch.slice(0,branch.length-drafts.length+k), projected = buildSessionProjection(prefix);
      const state = operationState(prefix,projected);
      assert.equal(state.recent[0].status, k===4 ? 'applied' : 'partial');
      assert.ok(state.blocked.has(aid) && state.blocked.has(rid));
      assert.equal(projected.messages[1].content[0].id,projected.messages[2].toolCallId);
    }
    const corrupt = structuredClone(branch);
    corrupt.find(e=>e.type==='context_edit' && e.targetId===aid).replacement.content[0].arguments.path='wrong';
    assert.equal(operationState(corrupt,buildSessionProjection(corrupt)).recent[0].status,'rejected');
  }
});

test('30 phases of 10 reads retire exhausted plans and bound history pages', async t => {
  const h = host();
  for (let i=0; i<30; i++) {
    for (let j=0; j<10; j++) h.work('read');
    const s = await h.status({limit:50});
    assert.ok(s.synopses.length<=4);
    assert.equal(s.completedFolds,i);
    await h.fold(s,'phase-'+(i+1));
  }
  const statuses = h.project().messages.filter(m=>m.role==='toolResult' && m.toolName==='context_status');
  assert.equal(statuses.filter(m=>m.content[0].text.startsWith('{')).length,0);
  assert.ok(projectedTokens(statuses)<4000);
  assert.ok(h.tokens()<32000);
  t.diagnostic(`30 phases: ${h.tokens()} tokens, status results ${projectedTokens(statuses)}`);
  const history = await h.status({view:'history',offset:24,limit:3});
  assert.equal(history.totalSynopses,30);
  assert.deepEqual(history.synopses.map(s=>s.name),['phase-6','phase-5','phase-4']);
  assert.equal(history.nextOffset,27);
  const summary = await h.status({view:'summary'});
  assert.equal(summary.segments,undefined);
  assert.equal(summary.totalSegments,0);
  assert.equal(summary.completedFolds,30);
});

test('ordinary paging preserves the prefix; stale pages retire together at the next fold', async () => {
  const h = host();
  for (let i=0; i<40; i++) h.work('read',120);
  const before = h.tokens();
  const first = await h.run('context_status',{limit:1});
  const raw = h.view(first.rid);
  const second = await h.run('context_status',{offset:1,limit:1});
  assert.deepEqual(h.view(first.rid),raw);
  assert.equal(second.drafts.length,0);
  const s = await h.status({limit:50});
  await h.fold(s,'short');
  assert.match(h.view(first.rid).content[0].text,/obsolete/);
  assert.ok(h.tokens()<before);
});

test('query-only loops batch stale status retirement without discarding the latest page', async () => {
  const h = host();
  for (let i=0; i<40; i++) h.work('read',120);
  const first = await h.run('context_status',{limit:50});
  let latest;
  for (let i=0; i<6; i++) latest = await h.run('context_status',{limit:50});
  assert.match(h.view(first.rid).content[0].text,/obsolete/);
  assert.equal(JSON.parse(h.view(latest.rid).content[0].text).totalGroups,40);
});

test('status retirement respects aborted replacement, external edits and pin/once leases', async () => {
  const h = host();
  const {rid} = await h.run('context_status');
  const raw = h.view(rid);
  await h.run('context_status',{},e=>e.outcome='aborted');
  assert.deepEqual(h.view(rid),raw);
  await h.run('manage_context',{ops:[{action:'once',targets:[rid]}]});
  const edited = await h.run('context_status');
  h.sm.appendContextEdit(edited.rid,{content:[text('plugin material')]});
  h.work('read');
  await h.fold(await h.status(),'cleanup');
  assert.deepEqual(h.view(rid),raw);
  assert.equal(h.view(edited.rid).content[0].text,'plugin material');
});
