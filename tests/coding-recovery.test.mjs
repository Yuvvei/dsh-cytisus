import test from 'node:test';
import assert from 'node:assert/strict';
import {codeWithRecovery} from '../src/server/coding-recovery.mjs';

const quote='保留末段的反例。', text='开头😀。'+'中段。'.repeat(2100)+quote;
const batch={entries:[{id:'id',key:'w',text,start:100,end:100+text.length,documentId:'a'}],
  keyToCodeId:new Map([['k','code']]),payload:{scope:'material',windows:[{windowId:'w',text}]}};
test('context errors shrink only the failed window, validating absolute UTF-16 anchors',async()=>{
  const control={signal:new AbortController().signal,notify(){}};
  const [row]=await codeWithRecovery(batch,async({windows:[part]})=>{
    if(part.text===text)throw Object.assign(Error(),{code:'AI_CONTEXT_LIMIT',upstreamStatus:400});
    return [{windowId:'w',candidates:part.text.includes(quote)?[{quote,codeKey:'k',cue:'末段',basis:'示例'}]:[],noCandidateReason:'背景'}];
  },control);
  assert.equal(row.candidates.length,1);
  assert.equal(row.candidates[0].start,100+text.indexOf(quote));
});
test('authentication, quota and cancellation never settle a failed material as completed',async()=>{
  for(const code of ['AI_MODEL_AUTH','AI_MODEL_QUOTA','AI_RATE_LIMIT','AI_CANCELLED']){
    const controller=new AbortController();
    let calls=0;
    await assert.rejects(codeWithRecovery(batch,async()=>{
      calls++;
      if(code==='AI_CANCELLED')controller.abort(Object.assign(Error(),{code}));
      throw Object.assign(Error(),{code:controller.signal.aborted?'AI_TIMEOUT':code});
    },{signal:controller.signal,notify(){}}),{code});
    assert.equal(calls,1);
  }
});

test('sidebar takes over after leaving review and stops on pause or workspace change',async t=>{
  const {followCodingProgress}=await import('../src/ui/coding-progress.mjs');
  t.mock.timers.enable({apis:['setTimeout']});
  const host=new EventTarget(),messages=[];
  host.parent={postMessage:m=>messages.push(m)};
  const status={taskId:'one',stage:'running',materialPercent:1};
  let calls=0;
  const stop=followCodingProgress('p',async()=>{
    if(!calls++)throw Error('disconnected');
    return {result:{...status,stage:'paused'}};
  },host);
  const report=()=>host.dispatchEvent(new CustomEvent('cytisus:task-status',{detail:{projectId:'p',runId:'run',status}}));
  report();
  t.mock.timers.tick(1200);
  report();
  t.mock.timers.tick(1200);
  assert.equal(calls,0);
  t.mock.timers.tick(1200);
  await Promise.resolve();
  assert.equal(messages.at(-1).stage,'offline');
  t.mock.timers.tick(5000);
  await Promise.resolve();
  assert.equal(messages.at(-1).stage,'paused');
  report();
  stop();
  t.mock.timers.tick(5000);
  assert.equal(calls,2);
});

test('an invalid code in one split does not hide later verified evidence',async()=>{
  const [row]=await codeWithRecovery(batch,async({windows:[part]})=>{
    if(part.text===text)throw Object.assign(Error(),{code:'AI_TIMEOUT'});
    const found=part.text.includes(quote);
    return [{windowId:'w',candidates:[found?{quote,codeKey:'k',cue:'末段',basis:'末段'}:
      {quote:'开头',codeKey:'other',cue:'开头',basis:'错误编码'}]}];
  },{signal:new AbortController().signal,notify(){}});
  assert.equal(row.candidates.length,1);
  assert.equal(row.candidates[0].quote,quote);
  assert.ok(row.rejectionCounts.code);
  assert.equal(row.noCandidateReason,undefined);
});

test('a malformed reply retries once and is explicitly marked for later recovery',async()=>{
  let calls=0;
  const [row]=await codeWithRecovery(batch,async()=>{calls++;return [];},
    {signal:new AbortController().signal,notify(){}});
  assert.equal(calls,2);
  assert.equal(row.noCandidateType,'model-failure');
  assert.match(row.noCandidateReason,/格式无效/);
});

test('a second output cut subdivides that piece, with the original UTF-16 evidence offset',async()=>{
  const [row]=await codeWithRecovery(batch,async({windows:[part]})=>{
    if(part.text.length>3000)throw Object.assign(Error(),{code:'AI_OUTPUT_LIMIT'});
    return [{windowId:'w',candidates:part.text.includes(quote)?[{quote,codeKey:'k',cue:'末段',basis:'示例'}]:[],noCandidateReason:'背景'}];
  },{signal:new AbortController().signal,notify(){}});
  assert.equal(row.candidates.length,1);
  assert.equal(row.candidates[0].start,100+text.indexOf(quote));
});
