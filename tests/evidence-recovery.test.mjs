import test from 'node:test';
import assert from 'node:assert/strict';
import {locateEvidence} from '../src/server/evidence-locator.mjs';
import {codeWithRecovery} from '../src/server/coding-recovery.mjs';
import {normalizeWindows} from '../src/server/research-assistants/runner.mjs';
import {createWorkbenchFiles} from '../src/server/workbench-files.mjs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('location restores exact UTF-16 source including PDF layout, never guesses duplicate or edited text',()=>{
  const raw='😀原文：隐私\r\n权和知  情权。';
  assert.deepEqual(locateEvidence(raw,'隐私权和知情权',99),{start:5,quote:raw.slice(5,-1)});
  assert.equal(locateEvidence('同句。同句。','同句',1),null);
  assert.equal(locateEvidence('同句。同句。','同句',3).start,3);
  for(const [text,q] of [['不\n\n应','不应'],['同意\n乙：拒绝','同意乙：拒绝'],['英文 a b','英文 ab'],['不能继承','可以继承']])
    assert.equal(locateEvidence(text,q),null);
});
test('only unambiguous wrappers and exact duplicates can normalize',()=>{
  const row={windowId:'one',candidates:[]};
  for(const reply of [row,[row,row],{windows:[row]},{results:[row]}])assert.deepEqual(normalizeWindows(reply),[row]);
  for(const reply of [[],[row,{...row,extra:true}],{results:[row],windows:[]},{}].slice(1))assert.throws(()=>normalizeWindows(reply));
});
test('one repair for rejected suggestions only, original valid candidates survive malformed repair',async()=>{
  const text='私信需保护。另有知\n情权。';
  const batch={entries:[{key:'w',id:'one',text,start:10}],payload:{scope:'material',codes:[{key:'K1'},{key:'K2'}],windows:[{windowId:'w',text}]},keyToCodeId:new Map([['K1','a'],['K2','b']])};
  const item=(quote,codeKey)=>({codeKey,quote,cue:quote,basis:'理由'});
  for(const valid of [true,false]){
    let calls=0;
    const [result]=await codeWithRecovery(batch,async payload=>{
      calls++;
      if(!payload.repair)return [{windowId:'w',candidates:[item('私信需保护','K1'),item('不存在','K2')]}];
      assert.deepEqual(payload.codes,[{key:'K2'}]);
      assert.equal(payload.repair.length,1);
      return [{windowId:'w',candidates:[{...item('知情权',valid?'K2':'K1'),repairId:'1'}]}];
    },{signal:new AbortController().signal,notify(){}});
    assert.equal(calls,2);
    assert.equal(result.candidates.length,valid?2:1);
    assert.equal(result.candidates[0].quote,'私信需保护');
    if(valid)assert.equal(result.candidates[1].quote,'知\n情权');
  }
});
test('chat history follows local project directory and rejects overwrites from stale panels',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'cytisus-chats-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=createWorkbenchFiles(dir);
  const chats={projectId:'a',items:[{id:'1',role:'literature',runId:'r',title:'合成记录',messages:[{type:'user',text:'你好'}]}],active:'1'};
  const request={chats,version:null};
  await store.save('a',request);
  assert.deepEqual((await createWorkbenchFiles(dir).load('a')).chats,chats);
  assert.equal((await store.load('b')).chats,null);
  await assert.rejects(store.save('a',request),{code:'CHAT_HISTORY_CONFLICT'});
  await assert.rejects(store.save('b',request),{code:'CHAT_HISTORY_CONFLICT'});
});

test('window boundaries preserve adjacent negation and PDF formatting in cues',async()=>{
  const text='应当交付私信。个人知\n情权应受保护。';
  const batch={entries:[{key:'w',id:'one',text,start:1,before:'不'}],payload:{scope:'material',codes:[{key:'K'}],windows:[{windowId:'w',text}]},keyToCodeId:new Map([['K','a']])};
  const [result]=await codeWithRecovery(batch,async p=>p.repair?[]:[{windowId:'w',candidates:[
    {codeKey:'K',quote:'应当交付私信',cue:'交付',basis:'已漏否定'},
    {codeKey:'K',quote:'个人知\n情权应受保护',cue:'知情权',basis:'正面陈述'}
  ]}],{signal:new AbortController().signal,notify(){}});
  assert.equal(result.candidates.length,1);
  assert.equal(result.candidates[0].cue,'知\n情权');
  assert.equal(result.rejectionCounts.boundary,1);
});

test('a broken repair connection cannot mark a document with no verified evidence as finished',async()=>{
  const text='受访者确认同意。';
  const batch={entries:[{key:'w',id:'one',text,start:0}],payload:{scope:'material',codes:[{key:'K'}],
    windows:[{windowId:'w',text}]},keyToCodeId:new Map([['K','a']])};
  for(const code of ['AI_BRIDGE_DISCONNECTED','AI_BRIDGE_AUTH','AI_MODEL_AUTH','AI_MODEL_QUOTA','AI_UNAVAILABLE']){
    let calls=0;
    await assert.rejects(codeWithRecovery(batch,async payload=>{
      calls++;
      if(payload.repair)throw Object.assign(Error(),{code});
      return [{windowId:'w',candidates:[{codeKey:'K',quote:'不存在',cue:'存在',basis:'理由'}]}];
    },{signal:new AbortController().signal,notify(){}}),{code});
    assert.equal(calls,2);
  }
});

test('rejects unstorable rationale before any suggestion writes and keeps valid siblings',async()=>{
  const {generateAutoCodingBatch}=await import('../src/server/auto-coding-batches.mjs');
  const text='第一段。第二段。第三段。';
  const batch={entries:[{key:'w',id:'one',text,start:0}],payload:{windows:[{windowId:'w',text}]},
    keyToCodeId:new Map([['K','a']])};
  const item=(quote,basis)=>({codeKey:'K',quote,cue:quote,basis});
  const [row]=await generateAutoCodingBatch(batch,async()=>[{windowId:'w',candidates:[
    item('第一段','说明'),item('第二段','x'.repeat(9995)),item('第三段','含\0控制符')]}]);
  assert.deepEqual(row.candidates.map(c=>c.quote),['第一段']);
  assert.equal(row.rejectionCounts.evidence,2);
});

test('oversized suggestion sets are rejected before the checkpoint can lock a partly written batch',async()=>{
  const {generateAutoCodingBatch}=await import('../src/server/auto-coding-batches.mjs');
  const candidates=Array.from({length:301},(_,i)=>({codeKey:'K',quote:'#'+i+'。',cue:'#',basis:'合成'}));
  const text=candidates.map(c=>c.quote).join('');
  const batch={entries:[{key:'w',id:'one',text,start:0}],payload:{windows:[{windowId:'w',text}]},
    keyToCodeId:new Map([['K','a']])};
  const generate=items=>generateAutoCodingBatch(batch,async()=>[{windowId:'w',candidates:items}]);
  await assert.rejects(generate(candidates),{code:'AI_OUTPUT_LIMIT'});
  assert.equal((await generate([...candidates.slice(0,300),candidates[0]]))[0].candidates.length,300);
});
