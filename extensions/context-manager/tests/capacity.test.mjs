import assert from 'node:assert/strict';
import test from 'node:test';
import { hostModuleURL } from './pi-test-host.mjs';
import { registerFold } from '../fold.ts';
import { registerRecall } from '../recall.ts';
import { claims } from '../retention.ts';
const { buildSessionProjection } = await import(hostModuleURL('core/session-manager.js'));
const text = text => ({type:'text', text});
const targets = ['spec','a','b'];
const large = {id:'large',contextWindow:16000,maxTokens:512};
const small = {id:'small',contextWindow:3000,maxTokens:512};
function host() {
  const hooks = {}, tools = {}, notices = [], branch = [];
  function add(id,message) { branch.push({id,type:'message',parentId:branch.at(-1)?.id??null,message}); }
  add('spec',{role:'user',content:'requirements'.repeat(600)});
  add('batch',{role:'assistant',stopReason:'toolUse',content:['a','b'].map(id=>({type:'toolCall',name:'read',id,arguments:{path:id}}))});
  for(const id of ['b','a']) add(id,{role:'toolResult',toolName:'read',toolCallId:id,isError:false,content:[text(id.repeat(7000))]});
  const pi = {on:(n,f)=>hooks[n]=f,registerTool:t=>tools[t.name]=t,registerCommand(){}};
  registerFold(pi,{onCommitted:assert.fail});
  registerRecall(pi);
  const project=()=>buildSessionProjection(branch);
  const ctx={sessionManager:{getBranch:()=>branch,buildSessionProjection:project},model:large,hasUI:true,ui:{notify:s=>notices.push(s)},compact:assert.fail,getContextUsage:()=>null};
  const invoke=(name,args,id='m')=>tools[name].execute(id,args,undefined,undefined,ctx);
  const pin=()=>invoke('manage_context',{ops:[{action:'pin',targets}]});
  return {hooks,branch,ctx,pi,project,add,invoke,pin,notices};
}
test('T11: compare three protected originals together; one warning on shrink, no edits or retries',async()=>{
  const {branch,ctx,hooks,project,add,pin,notices,invoke}=host();
  const response=await pin();
  assert.ok(response.details?.queued);
  const message={role:'assistant',content:[{type:'toolCall',id:'m',name:'manage_context',arguments:{}}]};
  const result={...response,role:'toolResult',toolName:'manage_context',toolCallId:'m',isError:false};
  add('manage',message); add('result',result);
  const event={message,messageEntryId:'manage',toolResultEntryIds:['result'],toolResults:[result],outcome:'completed',entries:[],context:{contextEntries:project().entries}};
  const drafts=hooks.turn_end(event,ctx);
  branch.push(...drafts.entries.map(d=>({...d,id:'state',parentId:'result'})));
  assert.deepEqual(claims(branch).map(c=>c.id),targets);
  const before=structuredClone(project().messages);
  for(const id of targets) assert.ok(before.some(m=>m.content===branch.find(e=>e.id===id).message.content || m.content[0]?.text===id.repeat(7000)));
  for(const model of [large,small,small]) await hooks.model_select({model},ctx);
  assert.equal(notices.length,1);
  assert.match(notices[0],/gap.*tokens/i);
  for(const word of [...targets,'narrow','unpin','split','larger']) assert.ok(notices[0].includes(word));
  assert.deepEqual(project().messages,before);
  assert.deepEqual(claims(branch).map(c=>c.id),targets);
  ctx.model=small;
  const status=JSON.parse((await invoke('context_status',{})).content[0].text);
  assert.ok(status.capacity.gap>0);
});
test('T11: over-budget pin is not queued; recall charges the actual page',async()=>{
  const {ctx,pin,invoke}=host();
  ctx.model=small;
  assert.equal((await pin()).isError,true);
  ctx.model={...large,contextWindow:7000};
  assert.equal((await invoke('recall_context',{sources:['a'],limit:8000})).isError,true);
  assert.ok((await invoke('recall_context',{sources:['a'],limit:100})).details.page);
});
test('T11: preflight includes protected evidence outside the local cut', async () => {
  const {branch, ctx, hooks, invoke, notices, project} = host();
  branch.push({
    type:'custom', id:'pins', parentId:'a', customType:'context-manager.retention',
    data:{version:1, opId:'p', items:targets.map(id=>({action:'pin', id, owner:'agent', scope:'branch'}))},
  }, {
    type:'compaction', id:'cut', parentId:'pins', firstKeptEntryId:'cut',
    summary:'checkpoint', tokensBefore:6000,
  });
  assert.ok(!JSON.stringify(project().messages).includes('requirements'));
  await hooks.model_select({model:small}, ctx);
  assert.match(notices[0], /gap.*spec/);
  ctx.model=small;
  const status=JSON.parse((await invoke('context_status',{})).content[0].text);
  assert.ok(status.capacity.gap>0);
  assert.equal((await invoke('recall_context',{sources:['a'],limit:100})).isError,true);
  ctx.model=large;
  assert.ok((await invoke('recall_context',{sources:['a'],limit:100})).details.page);
});
test('T11: projected system and tools counted once, extra recovery images and margin budgeted',async()=>{
  const {checkCapacity}=await import('../capacity.ts');
  const {ctx,pi}=host();
  const prompt='x'.repeat(4000),tool={name:'read',description:prompt,parameters:{}};
  const messages=[{role:'system',content:'',sections:{main:prompt},toolsAdded:[tool]}];
  const first=checkCapacity(pi,ctx,{messages});
  ctx.getSystemPrompt=()=>prompt; pi.getActiveTools=()=>['read']; pi.getAllTools=()=>[tool];
  ctx.getContextUsage=()=>({tokens:15000});
  assert.deepEqual(checkCapacity(pi,ctx,{messages}),first);
  assert.ok(first.input>=2000 && first.input<2200 && first.margin>0 && first.output===512);
  const extra=[{type:'image',mimeType:'image/png',data:'AAAA'}];
  ctx.model=small;
  const cap=checkCapacity(pi,ctx,{messages:[],extra,ids:['missing']});
  assert.ok(cap.input>=3200 && cap.gap>0 && cap.message.includes('missing'));
});

test('T11: replaced sections and removed tools do not consume the current loadout', async () => {
  const {checkCapacity} = await import('../capacity.ts');
  const {ctx, pi} = host();
  ctx.model = small;
  const old = 'obsolete'.repeat(2000);
  const tool = {name: 'old', description: old, parameters: {}};
  const messages = [
    {role:'system', content:'', sections:{main:old, obsolete:old}, toolsAdded:[tool]},
    {role:'system', content:'', sections:{main:'current', obsolete:null}, toolsRemoved:[tool]},
  ];
  const cap = checkCapacity(pi, ctx, {messages});
  assert.ok(cap.input > 0 && cap.input < 100 && cap.fits);
});

test('T11: sibling recall pages share the window until the next assistant batch', async () => {
  const {ctx, add, invoke} = host();
  ctx.model = {...large, contextWindow:8000};
  const start = id => add(id, {role:'assistant', content:['x','y'].map(id => ({
    type:'toolCall', name:'recall_context', id, arguments:{},
  }))});
  const page = id => invoke('recall_context', {sources:['a'], limit:3200}, id);
  start('first');
  assert.ok((await page('x')).details.page);
  assert.equal((await page('y')).isError, true);
  start('second');
  assert.ok((await page('y')).details.page);
});

test('T11: exact fit accepts, one more input token refuses; unknown window is not a zero budget', async () => {
  const {checkCapacity} = await import('../capacity.ts');
  const {ctx, pi} = host();
  ctx.model = {...small, contextWindow:1200, maxTokens:100};
  const check = pendingTokens => checkCapacity(pi, ctx, {messages:[], pendingTokens});
  assert.equal(check(1000).fits, true);
  assert.equal(check(1001).gap, 2);
  ctx.model = undefined;
  assert.equal(check(1001).window, null);
  assert.equal(check(1001).fits, true);
  // Empty sections/toolsAdded/missing content on a system message must fall back to prompt and tool declarations.
  const baseline = checkCapacity(pi, ctx, { messages: [] }).input;
  const emptySys = checkCapacity(pi, ctx, {
    messages: [{ role: 'system', sections: {}, toolsAdded: [], toolsRemoved: [] }],
  }).input;
  assert.ok(emptySys >= baseline, 'empty system patches must not zero out prompt or tool declarations');
});
