import test from 'node:test';
import assert from 'node:assert/strict';
import {readResearchCorpus} from '../src/server/research-corpus.mjs';
import {pilotCodebook,pilotWindows} from '../src/server/research-pilot.mjs';

const docs=Array.from({length:30},(_,i)=>({id:String(i),name:'资料'+i,sha256:'hash'+i,
  text:i===29?'我不同意转交。':'赞成转交'+i+'。'}));
const draft={items:[{key:'yes',name:'同意',examples:[{documentId:'0'}]},{key:'no',name:'反对'}]};
const read=async({mode,text,readings})=>mode==='compare'?
  {summary:'比较'+readings.length+'篇',quotes:[]}:
  {summary:'讨论转交',topics:['转交'],quotes:[text],counterQuotes:text.includes('不')?[text]:[]};

test('group comparisons resume and a late negative case survives reversed order and pilot sampling',async()=>{
  let records,called=0;
  await assert.rejects(readResearchCorpus(docs,async payload=>{
    if(payload.mode==='compare'&&++called===2)throw Error('pause');
    return read(payload);
  },null,null,{structured:true,onCheckpoint:data=>{records=structuredClone(data);}}),/pause/);
  const corpus=await readResearchCorpus(docs,async payload=>{
    assert.equal(payload.mode,'compare');
    called++;
    return read(payload);
  },null,null,{structured:true,records});
  assert.equal(called,5);
  assert.equal(new Set(corpus.comparisons.flatMap(c=>c.sources)).size,30);
  const reverse=docs.toReversed();
  const backward=await readResearchCorpus(reverse,read,null,null,{structured:true});
  for(const [materials,context] of [[docs,corpus],[reverse,backward]]){
    const windows=pilotWindows(materials,context,draft);
    assert.equal(windows.length,6);
    assert.equal(windows[0].text,'我不同意转交。');
  }
});
test('pilot refuses fabricated or clipped evidence and records unresolved gaps without formal writes',async()=>{
  const corpus=await readResearchCorpus(docs,read,null,null,{structured:true});
  const result=await pilotCodebook(docs,corpus,draft,{},async({windows})=>windows.map(({windowId,text},i)=>({
    windowId,candidates:[{codeKey:'yes',basis:'合成',cue:'转交',quote:i===0?'同意转交。':i===1?'伪造转交。':text}],
    discussion:[{quote:text,reason:'范围不明'}]
  })));
  assert.equal(result.count,4);
  assert.match(result.issues.join(' '),/范围不明/);
  assert.match(result.issues.join(' '),/反对/);
  assert.equal(draft.items[0].examples.length,1);
});

test('large definitions remain whole under the double-encoded host budget',async()=>{
  const {pilotRequests}=await import('../src/server/research-pilot.mjs');
  const codes=Array.from({length:50},(_,i)=>({key:'k'+i,definition:'中"文'.repeat(1400)}));
  const requests=pilotRequests({mode:'pilot',windows:[{text:'中'.repeat(4000)}]},codes);
  assert.ok(requests.length>1);
  assert.deepEqual(requests.flatMap(r=>r.codes),codes);
  assert.ok(requests.every(r=>Buffer.byteLength(JSON.stringify(JSON.stringify(r)))<=192*1024));
});
test('the final section can correct the initial position of a long interview',async()=>{
  const text='起初同意。'+'说明。'.repeat(15000)+'最后不同意。';
  const corpus=await readResearchCorpus([{id:'late',name:'后期',text}],async payload=>{
    if(payload.mode==='compare'){
      assert.equal(payload.scope,'case');
      assert.equal(payload.readings.at(-1).minority,'最后不同意。');
      return {summary:'同意后改变主意',quotes:[]};
    }
    const late=payload.text?.includes('最后不同意。');
    return {summary:late?'拒绝':'同意',minority:late?'最后不同意。':'',quotes:[],counterQuotes:late?['最后不同意。']:[]};
  },null,null,{structured:true});
  assert.equal(corpus.materialNotes[0].minority,'最后不同意。');
  assert.equal(corpus.samples[0].kind,'boundary');
  assert.equal(corpus.materialNotes[0].summary,'同意后改变主意');
});
