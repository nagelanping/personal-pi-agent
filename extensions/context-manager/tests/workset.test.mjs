import assert from 'node:assert/strict';
import test from 'node:test';
import { hostModuleURL } from './pi-test-host.mjs';
import { registerFold, listSynopses } from '../fold.ts';
import { registerRecall } from '../recall.ts';
const { buildSessionProjection } = await import(hostModuleURL('core/session-manager.js'));
const text = text => ({type:'text', text});
const call = (id, name, args) => ({type:'toolCall', id, name, arguments:args});
const result = (c, content, isError=false) => ({role:'toolResult',toolName:c.name,toolCallId:c.id,isError,content});
const data = Array.from({length:500},(_,i)=>`src/components/module-${i}.ts`).join('\n');
const {convertToLlm}=await import(hostModuleURL('core/messages.js'));
const {stream}=await import(hostModuleURL('../../pi-ai/dist/api/openai-responses.js'));

async function responses(projected,ids) {
  const model={id:'gpt-4.1',api:'openai-responses',provider:'openai',input:['text'],baseUrl:'http://127.0.0.1:1/v1'};
  let body;
  const stopped=await stream(model,{messages:convertToLlm(projected)},{
    apiKey:'sk-offline',
    onPayload(payload){
      body=JSON.stringify(payload);
      throw new Error('offline payload captured');
    },
  }).result();
  assert.match(stopped.errorMessage,/offline payload captured/);
  const {input}=JSON.parse(body);
  assert.equal(input[0].role,'user');
  assert.equal(input[0].content[0].text,'keep request');
  assert.ok(input.some(item=>item.role==='assistant' && item.content[0].text==='keep prose'));
  const calls=new Set(), outputs=new Map();
  for(const item of input){
    const id=item.call_id;
    if(item.type==='function_call'){
      assert.ok(!calls.has(id));
      calls.add(id);
    }else if(item.type==='function_call_output'){
      assert.ok(calls.has(id) && !outputs.has(id));
      outputs.set(id,item.output);
    }
  }
  assert.deepEqual([...calls],ids);
  assert.equal(outputs.size,ids.length);
  for(const m of projected.filter(m=>m.role==='toolResult')){
    assert.equal(outputs.get(m.toolCallId),m.content.map(c=>c.text).join('\n'));
  }
  return {body,bytes:Buffer.byteLength(body),outputs};
}

function host(autoPreview = true, delivered) {
  const branch = [], tools = new Map(), hooks = new Map();
  let commits = 0;
  const pi = { registerTool:t=>tools.set(t.name,t), registerCommand(){}, on:(name,f)=>hooks.set(name,f) };
  registerFold(pi, { autoPreview, delivered, onCommitted(){ commits++; } });
  registerRecall(pi);
  const project = () => buildSessionProjection(branch);
  const ctx = {sessionManager:{getBranch:()=>branch,buildSessionProjection:project,getSessionId:()=> 's'},ui:{notify(){}},getContextUsage:()=>null};
  function add(entry) {
    const id = 'e'+branch.length;
    branch.push({...entry,id,parentId:branch.at(-1)?.id??null,timestamp:new Date(0).toISOString()});
    return id;
  }
  const msg = message=>add({type:'message',message});
  const invoke = (name,args,id='tool') => tools.get(name).execute(id,args,undefined,undefined,ctx);
  const status = async ()=>JSON.parse((await invoke('context_status',{})).content[0].text);
  function event(calls, toolResults) {
    const message = {role:'assistant',stopReason:'toolUse',content:[text('keep prose'),...calls]};
    const messageEntryId = msg(message), toolResultEntryIds=toolResults.map(msg);
    return {message,messageEntryId,toolResults,toolResultEntryIds,entries:[],outcome:'completed',context:{contextEntries:project().entries}};
  }
  const end = e=>hooks.get('turn_end')(e,ctx)?.entries??[];
  msg({role:'user',content:'keep request'});
  async function manage(ops) {
    const c=call(`manage-${branch.length}`,'manage_context',{ops});
    const response=await invoke(c.name,c.arguments,c.id);
    assert.equal(response.details?.queued, true, response.content[0].text);
    end(event([c],[{...result(c,response.content),details:response.details}])).forEach(add);
  }
  return {ctx,branch,add,msg,project,invoke,status,event,end,manage,commits:()=>commits};
}

test('M2.1: branch and task claims survive restart and gate old ranges and groups',async()=>{
  const h=host(false);
  const c=call('read','read',{path:'src'});
  const id=h.event([c],[result(c,[text(data)])]).toolResultEntryIds[0];
  const task={targets:[id],scope:'task',taskId:'A'};
  await h.manage([{action:'pin',...task},{action:'pin',targets:[id],scope:'branch'}]);
  await h.manage([{action:'unpin',...task}]);
  const status=await h.status();
  assert.equal(status.protections.filter(p=>p.id===id).length,1);
  assert.ok(!status.groups.some(g=>g.targets.includes(id) && !g.protected.some(p=>p.id===id)));
  h.msg({role:'assistant',stopReason:'stop',content:[text('done')]});
  for(let i=0;i<3;i++)h.msg({role:'user',content:'next'});
  const resumed=host(false);
  resumed.branch.splice(0,1,...JSON.parse(JSON.stringify(h.branch)));
  assert.equal((await resumed.status()).totalCandidates,0);
  await resumed.manage([{action:'unpin',targets:[id],scope:'branch'}]);
  assert.equal((await resumed.status()).totalCandidates,1);
});

test('T6: aborted delivery does not consume a copy; a concurrent pin wins over expiry',async()=>{
  for(const pin of [false,true]){
    const sent=new Set(), h=host(false,()=>sent);
    const c=call('r','recall_context',{sources:['e0'],view:'image'});
    const image={type:'image',data:'YQ==',mimeType:'image/png'};
    const produced=h.event([c],[{...result(c,[image]),details:{retention:'once'}}]);
    const id=produced.toolResultEntryIds[0];
    sent.add(id);
    assert.deepEqual(h.end(produced),[]);
    const retry=h.event([],[]);
    assert.deepEqual(h.end({...retry,outcome:'aborted'}),[]);
    if(pin) await h.manage([{action:'pin',targets:[id]}]);
    else h.end(h.event([],[])).forEach(h.add);
    const saved=h.project().entries.find(e=>e.sourceEntry.id===id).messages[0];
    assert.equal(saved.content[0].type,pin?'image':'text');
    assert.equal(h.branch.find(e=>e.id===id).message.content[0].data,image.data);
    assert.equal((await h.status()).protections.some(c=>c.id===id),pin);
  }
});

test('T3: inbound preview is opt-in, expandable, idempotent and composable',async()=>{
  const c=call('find1','find',{pattern:'*.ts'});
  for(const enabled of [false,true]) {
    const h=host(enabled), e=h.event([c],[result(c,[text(data)])]);
    assert.deepEqual(h.end({...e,outcome:'aborted'}),[]);
    const drafts=h.end(e);
    if(!enabled){assert.deepEqual(drafts,[]);continue;}
    assert.equal(drafts[0]?.customType,'context-manager.workset');
    drafts.forEach(h.add);
    const id=e.toolResultEntryIds[0];
    const preview=h.project().messages.at(-1).content[0].text;
    assert.ok(preview.includes(id) && preview.length<data.length/2);
    assert.deepEqual(h.end(e),[]);
    assert.ok((await h.invoke('recall_context',{sources:[id],limit:8000})).content[0].text.includes(data.slice(0,5000)));
    assert.equal((await h.status()).operations[0].status,'applied');
    assert.ok((await h.status()).groups.some(g=>g.targets.includes(id)));
    assert.equal(h.commits(),1);
  }
});

async function queue(h,extra={}) {
  const a=call('a','read',{path:'a'}), b=call('b','read',{path:'b'}), c=call('c','read',{path:'c'});
  const e=h.event([a,b,c],[result(c,[text('diagnostic')],true),result(b,[text('except')]),result(a,[text(data)])]);
  const {plan,groups}=await h.status();
  const args={plan,targets:[groups[0].id],except:[e.toolResultEntryIds[1]],name:'search',core:'found sources',body:'notes',...extra};
  const f=call('f','fold_context',args);
  const queued=await h.invoke('fold_context',args,f.id);
  assert.ok(queued.details?.opId,queued.content[0].text);
  const turn=h.event([f],[{...result(f,queued.content),details:queued.details}]);
  return {turn,id:e.toolResultEntryIds[2],args};
}
test('T7: one visible lesson remains after folding and drop cannot erase errors',async()=>{
  const h=host(false);
  const lesson='Use special mode only for fragments; keep defaults otherwise.';
  const {turn,id}=await queue(h,{lesson});
  h.end(turn).forEach(h.add);
  const record=listSynopses(h.branch)[0];
  assert.ok(record.lesson.includes(id));
  assert.equal(JSON.stringify(h.project().messages).split(lesson).length,2);
  const diagnostic=h.branch.find(e=>e.message?.isError);
  await h.manage([{action:'drop',targets:[diagnostic.id]}]);
  assert.ok(JSON.stringify(h.project().messages).includes('diagnostic'));
  const c=call('noise','read',{path:'x'});
  const noise=h.event([c],[result(c,[text(data)])]).toolResultEntryIds[0];
  await h.manage([{action:'drop',targets:[noise]}]);
  assert.match(h.project().entries.find(e=>e.sourceEntry.id===noise).messages[0].content[0].text,/dropped/);
});
test('T8: suspend A only, keep shared evidence and review revisions before re-pinning',async()=>{
  const h=host(false);
  const calls=['A','shared','B'].map(id=>call(id,'read',{path:id}));
  const [a,shared,b]=h.event(calls,[data,'shared constraints','other task'].map((s,i)=>result(calls[i],[text(s)]))).toolResultEntryIds;
  const pin={action:'pin',scope:'task',taskId:'A',targets:[a,shared]};
  await h.manage([pin,{action:'pin',targets:[shared]},{...pin,taskId:'B',targets:[b]}]);
  const {plan,groups}=await h.status();
  const args={plan,targets:[groups[0].id],suspend:'A',name:'handoff',core:'Check settings before continuing.',body:'Pending migration. Do not repeat.'};
  const f=call('suspend','fold_context',args);
  const queued=await h.invoke(f.name,args,f.id);
  assert.ok(queued.details?.opId,queued.content[0].text);
  h.end(h.event([f],[{...result(f,queued.content),details:queued.details}])).forEach(h.add);
  const record=listSynopses(h.branch)[0];
  assert.deepEqual(record.targetIds,[a]);
  assert.deepEqual(record.retained,[shared]);
  assert.equal(record.suspend,'A');
  h.msg({role:'user',content:'B changed settings. Correction: use port 8081.'});
  const visible=JSON.stringify(h.project().messages);
  assert.ok(!visible.includes('module-300.ts') && visible.includes('shared constraints') && visible.includes('other task'));
  const notes=(await h.invoke('recall_context',{name:'handoff'})).content[0].text;
  assert.match(notes,/8081/);
  assert.match(notes,/read the current configuration/);
  assert.ok(!(await h.status()).protections.some(p=>p.id===a));
  const current=call('current','read',{path:'settings'});
  h.event([current],[result(current,[text('port: 8081')])]);
  const recall=call('recover','recall_context',{sources:[{entryId:a,block:0,start:1,end:80}],retention:'keep'});
  const copy=await h.invoke(recall.name,recall.arguments,recall.id);
  const [copyId]=h.event([recall],[{...result(recall,copy.content),details:copy.details}]).toolResultEntryIds;
  await h.manage([{...pin,targets:[copyId]}]);
  assert.ok((await h.status()).protections.some(p=>p.id===copyId && p.taskId==='A'));
});
test('T4: result-level fold keeps paired calls, exceptions and user text',async t=>{
  const h=host(), {turn,id}=await queue(h);
  const ids=['a','b','c','f'];
  const raw=await responses(h.project().messages,ids);
  assert.equal(raw.outputs.get('a'),data);
  const drafts=h.end(turn);
  drafts.forEach(h.add);
  assert.deepEqual(listSynopses(h.branch)[0]?.targetIds,[id]);
  assert.deepEqual(listSynopses(h.branch)[0].files.readFiles,['a']);
  const messages=h.project().messages;
  assert.equal(messages[0].content,'keep request');
  assert.equal(messages[1].content[0].text,'keep prose');
  assert.equal(messages[1].content.length,4);
  assert.deepEqual(messages.slice(2,5).map(m=>m.toolCallId),['c','b','a']);
  assert.equal(messages[2].content[0].text,'diagnostic');
  assert.equal(messages[3].content[0].text,'except');
  assert.match(messages[4].content[0].text,/found sources/);
  assert.match(messages[4].content[0].text,/not original output/);
  assert.match(messages.at(-1).content[0].text,/Not selected: e3, e2/);
  const folded=await responses(messages,ids);
  assert.ok(!folded.body.includes('src/components/module-'));
  assert.ok(folded.bytes<raw.bytes);
  t.diagnostic(`OpenAI Responses JSON bytes: raw=${raw.bytes}, folded=${folded.bytes}`);
  assert.match((await h.invoke('recall_context',{name:'search'})).content[0].text,/notes/);
  assert.equal((await h.status()).operations[0].status,'applied');
});

test('T3: one hundred searches and a successful log stay paired after preview and fold',async t=>{
  const h=host();
  const calls=Array.from({length:100},(_,i)=>call(`c${i}`,'find',{pattern:`module-${i}*`}));
  const results=calls.map(c=>result(c,[text(data)]));
  const log=call('log','grep',{pattern:'PASS',limit:500});
  const logText='=== build.log ===\n'+Array.from({length:500},(_,i)=>`${i+1}:│ abcde│PASS`).join('\n');
  results.push({...result(log,[text(logText)]),details:{metrics:{matches:500,files:1,truncated:false}}});
  const e=h.event([...calls,log],results);
  const ids=[...calls,log].map(c=>c.id);
  const raw=await responses(h.project().messages,ids);
  assert.equal(raw.outputs.get('log'),logText);
  assert.equal(raw.outputs.get('c0'),data);
  const drafts=h.end(e);
  assert.equal(drafts.length,102);
  drafts.forEach(h.add);
  const projected=h.project().messages;
  const preview=await responses(projected,ids);
  assert.ok(!/module-300\.ts|300:│ abcde│PASS/.test(preview.body));
  for(const id of ids) assert.match(preview.outputs.get(id),/预览/);
  const request=convertToLlm(projected);
  assert.equal(request.length,103);
  assert.ok(!JSON.stringify(request).includes('module-300.ts'));
  assert.deepEqual(request.slice(2).map(m=>m.toolCallId),[...calls,log].map(c=>c.id));
  const {plan,groups}=await h.status();
  const args={plan,targets:[groups[0].id],name:'paths',core:'checked paths'};
  const f=call('f','fold_context',args);
  const queued=await h.invoke('fold_context',args,f.id);
  assert.ok(queued.details?.opId,queued.content[0].text);
  h.end(h.event([f],[{...result(f,queued.content),details:queued.details}])).forEach(h.add);
  assert.equal(listSynopses(h.branch)[0]?.targetIds.length,101);
  assert.match(h.project().messages[2].content[0].text,/checked paths/);
  assert.equal((await h.status()).operations[0].status,'applied');
  const folded=await responses(h.project().messages,[...ids,f.id]);
  assert.ok(!/src\/components\/module-|abcde│PASS/.test(folded.body));
  t.diagnostic(`OpenAI Responses JSON bytes: raw=${raw.bytes}, preview=${preview.bytes}, folded=${folded.bytes}`);
  assert.ok(folded.bytes<preview.bytes && preview.bytes<raw.bytes);
  const recalled=await h.invoke('recall_context',{sources:[e.toolResultEntryIds.at(-1)],view:'original',limit:8000});
  assert.ok(recalled.content[0].text.includes(logText.slice(0,7000)));
});

test('T5: restart after a partially persisted preview never retries its targets',async()=>{
  const h=host();
  const calls=['a','b'].map(id=>call(id,'find',{pattern:'*.ts'}));
  const e=h.event(calls,calls.map(c=>result(c,[text(data)])));
  const drafts=h.end(e);
  drafts.slice(0,2).forEach(h.add);
  const resumed=host();
  resumed.branch.splice(0,1,...JSON.parse(JSON.stringify(h.branch)));
  const status=await resumed.status();
  assert.equal(status.operations[0].status,'partial');
  assert.equal(status.groups.length,0);
  assert.deepEqual(resumed.end({...e,context:{contextEntries:resumed.project().entries}}),[]);
});

test('T5: external edits, mismatched results and stale plans fail closed',async()=>{
  for(const conflict of ['external','mismatch','fork','new user']) {
    const h=host(),{turn,id,args}=await queue(h);
    if(conflict==='external')turn.entries.push({type:'context_edit',targetId:id,replacement:null});
    if(conflict==='mismatch')turn.toolResults[0].details={opId:'different'};
    if(conflict==='fork')h.branch.splice(-3,1);
    if(conflict==='new user')h.msg({role:'user',content:'new request'});
    assert.deepEqual(h.end(turn),[],conflict);
    await h.status();
    assert.match((await h.invoke('fold_context',args)).content[0].text,/Error/);
  }
});

test('T5: persisted notes without result edits do not count as completed folds',async()=>{
  const h=host(false), {turn,id}=await queue(h);
  h.end(turn).slice(0,2).forEach(h.add);
  const status=await h.status();
  assert.equal(status.operations[0].status,'partial');
  assert.equal(status.completedFolds,0);
  assert.equal(status.synopses[0].status,'partial');
  assert.equal(h.project().entries.find(e=>e.sourceEntry.id===id).messages[0].content[0].text,data);
});

test('T1: uncertain write stays separate from agent notes in the projected result',async()=>{
  const h=host(false), c=call('w','apply_patch',{input:'*** Add File: pending.ts'});
  h.event([c],[result(c,[text(data)])]);
  const {plan,groups}=await h.status();
  const f=call('f','fold_context',{plan,targets:[groups[0].id],name:'patch',core:'Attempted patch.'});
  const queued=await h.invoke(f.name,f.arguments,f.id);
  h.end(h.event([f],[{...result(f,queued.content),details:queued.details}])).forEach(h.add);
  const projection=h.project().messages[2].content[0].text;
  assert.match(projection,/Unverified .*pending\.ts/);
  assert.doesNotMatch(projection,/Modified:/);
});

test('group items expose tool and target cues, and secondary folded stubs keep compact source index', async () => {
  const h = host(false);
  const c1 = call('r1', 'read', { path: 'src/alpha.ts' });
  const c2 = call('r2', 'grep', { pattern: 'needle' });
  const c3 = call('r3', 'read', { path: 'src/err.ts' });
  const turn = h.event([c1, c2, c3], [
    result(c1, [text(data)]),
    result(c2, [text(data)]),
    result(c3, [text('boom')], true),
  ]);
  const { plan, groups } = await h.status();
  assert.equal(groups.length, 1);
  assert.deepEqual(
    groups[0].items.map(({ id, tool, target, protected: reason }) => ({ id, tool, target, protected: reason })),
    [
      { id: turn.toolResultEntryIds[0], tool: 'read', target: 'src/alpha.ts', protected: undefined },
      { id: turn.toolResultEntryIds[1], tool: 'grep', target: 'needle', protected: undefined },
      { id: turn.toolResultEntryIds[2], tool: 'read', target: 'src/err.ts', protected: 'error' },
    ],
  );
  const f = call('f', 'fold_context', { plan, targets: [groups[0].id], name: 'multi', core: 'checked alpha and grep' });
  const queued = await h.invoke(f.name, f.arguments, f.id);
  h.end(h.event([f], [{ ...result(f, queued.content), details: queued.details }])).forEach(h.add);
  const second = h.project().entries.find((e) => e.sourceEntry.id === turn.toolResultEntryIds[1]).messages[0].content[0].text;
  assert.equal(
    second,
    `[Folded ${turn.toolResultEntryIds[1]}; synopsis/multi]`,
  );
});

test('group target prefers semantic keys, separates suspendableTokens, and paginates groups', async () => {
  const h = host(false);
  const c1 = call('w1', 'write', { content: 'X'.repeat(5000), path: 'src/target.ts' });
  const c2 = call('r2', 'read', { path: 'src/pinned.ts' });
  const turn = h.event([c1, c2], [result(c1, [text(data)]), result(c2, [text(data)])]);
  await h.manage([{ action: 'pin', scope: 'task', taskId: 'T1', targets: [turn.toolResultEntryIds[1]] }]);
  const status = await h.status();
  assert.equal(status.groups.length, 1);
  assert.equal(status.groups[0].items[0].target, 'src/target.ts');
  assert.ok(status.groups[0].tokens > 0);
  assert.ok(status.groups[0].suspendableTokens > 0);
  assert.equal(status.groups[0].tokens, status.groups[0].items[0].tokens);
  assert.equal(status.totalGroupTokens, status.groups[0].tokens);
  assert.equal(status.groups[0].suspendableTokens, status.groups[0].items[1].tokens);

  // Add another group and paginate with limit=1 (turns=0) to verify nextOffset & truncated.
  const c3 = call('r3', 'read', { path: 'src/second.ts' });
  h.event([c3], [result(c3, [text(data)])]);
  const paged = JSON.parse((await h.invoke('context_status', { offset: 0, limit: 1 })).content[0].text);
  assert.equal(paged.totalGroups, 2);
  assert.equal(paged.groups.length, 1);
  assert.equal(paged.nextOffset, 1);
  assert.equal(paged.truncated, true);
});

test('T6: abort before completed boundary prevents a queued once cancellation', async () => {
  const h = host(false);
  const c = call('copy', 'recall_context', {});
  const copy = {...result(c, [text('original')]), details: {retention: 'once'}};
  const [id] = h.event([c], [copy]).toolResultEntryIds;
  h.ctx.signal = AbortSignal.abort();
  await h.manage([{action: 'cancel_once', targets: [id]}]);
  assert.ok((await h.status()).protections.some(p => p.id === id && p.action === 'once'));
});
