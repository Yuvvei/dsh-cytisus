import test from 'node:test';
import assert from 'node:assert/strict';
import {createDshModel} from '../src/server/dsh-model.mjs';
import {parseModelJSON} from '../src/server/research-assistants/model-json.mjs';
import {codingPayload} from '../src/server/research-assistants/coding-wire.mjs';

test('extracts a unique JSON root without changing punctuation or accepting fragments',()=>{
  const doc={summary:'中文 "原句" [,] }',quotes:['甲\n乙']};
  const raw=JSON.stringify(doc);
  for(const text of [raw,'[1] 说明\n'+raw+'\n[2]','\x60\x60\x60json\n'+raw+'\n\x60\x60\x60',raw.replace('\\n','\n').slice(0,-1)+',}'])
    assert.deepEqual(parseModelJSON(text,'bad'),doc);
  for(const text of [raw+raw,'['+raw,'{"outer":'+raw,'{"quotes":[,]}','[,]','{,}','[1] 无结果'])
    assert.throws(()=>parseModelJSON(text,'bad'),{diagnostic:'invalid-json'});
});

function fixture(replies){
  const calls=[];
  const model=createDshModel({ai:{async complete(request){
    calls.push(request);
    const text=replies.shift();
    if(text instanceof Error)throw text;
    return {text,finishReason:'stop'};
  }}});
  const read=()=>model.inspectMaterial({mode:'read',text:'完整原始材料'.repeat(80)},{assistant:'literature',codebookReading:true});
  return {calls,read,model};
}

test('syntax repair sends the broken answer only and rejects a rewritten reading',async()=>{
  const bad='{"summary":"文中有"引号"。","quotes":[]}';
  const correct=JSON.stringify({summary:'文中有"引号"。',quotes:[]});
  const f=fixture([bad,correct]);
  assert.equal((await f.read()).summary,'文中有"引号"。');
  assert.equal(f.calls.length,2);
  assert.equal(JSON.parse(f.calls[1].prompt).invalid,bad);
  assert.ok(!f.calls[1].prompt.includes('完整原始材料'));
  const g=fixture([bad,'{"summary":"捏造","quotes":[]}',correct]);
  assert.equal((await g.read()).summary,'文中有"引号"。');
  assert.equal(g.calls.length,3);
  assert.equal(g.calls[2].prompt,g.calls[0].prompt);
});

test('invalid material retries are bounded and provider errors never trigger format repair',async()=>{
  const f=fixture(['无结果','无结果']);
  await assert.rejects(f.read(),{diagnostic:'invalid-json'});
  assert.equal(f.calls.length,2);
  const g=fixture([Object.assign(Error(),{code:'AI_MODEL_AUTH'})]);
  await assert.rejects(g.read(),{code:'AI_MODEL_AUTH'});
  assert.equal(g.calls.length,1);
});

test('short coding schema preserves every criterion and has a stable prefix across windows',async t=>{
  const codes=Array.from({length:50},(_,i)=>({key:'K'+i,name:'主题'+i,definition:'类别定义，纳入：亲身经历，排除：转述',parent:i?'主题0':null}));
  const wire=codingPayload({codes,windows:[]},'literature');
  assert.deepEqual(wire.codes.map(row=>Object.fromEntries(wire.codeColumns.map((k,i)=>[k,row[i]]))),codes);
  const bytes=x=>Buffer.byteLength(JSON.stringify(x));
  t.diagnostic('50 codes: '+bytes({codes,windows:[]})+' -> '+bytes(wire)+' bytes');
  assert.ok(bytes(wire)<bytes({codes,windows:[]}));
  const answer={windowId:'w',candidates:[{k:'K0',q:'原句',c:'原',r:'依据',sceneId:'s',start:4}]};
  const f=fixture([JSON.stringify(answer),JSON.stringify(answer)]);
  for(const text of ['甲','乙']){
    const rows=await f.model.generateBatch({windows:[{windowId:'w',text}],codes},{assistant:'literature'});
    assert.deepEqual(rows[0].candidates,[{codeKey:'K0',quote:'原句',cue:'原',basis:'依据',sceneId:'s',start:4}]);
  }
  assert.equal(f.calls[0].prompt.replace('甲','乙'),f.calls[1].prompt);
});

test('independent notes reuse identical inputs only, retain missed counterexamples without re-sending quotations',async()=>{
  const {generateResearchBatch}=await import('../src/server/incremental-coding.mjs');
  const protocol={assistant:'literature',studyMode:'incremental',approach:'inductive',question:'条件？',analysisUnit:'段落'};
  const quote='该意见不能代表所有受访者。';
  const payload={responseRules:[],windows:[{windowId:'w',text:quote}]};
  let count=0;
  const notes=new Map();
  const readingCache={load:key=>notes.get(key),save:note=>notes.set(note.key,note)};
  const adapter={
    inspectMaterial:async()=>{count++;return {summary:'异议',counterQuotes:[quote],quotes:[quote]};},
    generateBatch:async request=>{
      assert.equal(JSON.stringify(request).split(quote).length,2);
      return [{windowId:'w',candidates:[]}];
    }
  };
  const run=()=>generateResearchBatch(adapter,{protocol},payload,{readingCache});
  for(let i=0;i<2;i++)assert.equal((await run())[0].discussion[0].quote,quote);
  assert.equal(count,1);
  protocol.question='研究对象？';
  await run();
  payload.windows[0].text+='甲。';
  await run();
  assert.equal(count,3);
});

test('a cancelled reading does not start repair or a second reading',async()=>{
  let calls=0;
  const controller=new AbortController();
  const model=createDshModel({ai:{async complete(){
    calls++;controller.abort();return {text:'不可解析'};
  }}});
  await assert.rejects(model.inspectMaterial({mode:'read'},{signal:controller.signal}),{name:'AbortError'});
  assert.equal(calls,1);
});
