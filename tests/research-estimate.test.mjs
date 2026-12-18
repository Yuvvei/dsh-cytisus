import test from 'node:test';
import assert from 'node:assert/strict';
import {estimateCodebook,estimateCoding,estimateReport} from '../src/server/research-estimate.mjs';
import {estimatedCost,estimateSummary} from '../src/ui/usage-estimate.mjs';
import {outputBudget} from '../src/shared/dsh-policy.mjs';
import {readResearchCorpus} from '../src/server/research-corpus.mjs';

test('fixed request sizes and billing assumptions stay independent',()=>{
  for(const phase of ['reading','comparison','pilot','coding'])assert.equal(outputBudget(phase),64000);
  for(const phase of ['synthesis','report'])assert.equal(outputBudget(phase),128000);
  assert.equal(outputBudget('coding',true),32000);
  const v={phase:'report',calls:1,inputTokens:500000,outputTokens:250000,ceiling:128000};
  assert.equal(estimatedCost(v,{input:2,output:8}),3);
  for(const input of ['',undefined,'  ',-1,'NaN','Infinity'])assert.equal(estimatedCost(v,{input,output:'1'}),null);
  assert.equal(estimatedCost(v,{input:'0',output:0}),0);
  assert.match(estimateSummary(v,{}),/费用未知/);
  assert.equal(estimateReport([]).calls,0);
});

test('estimates exclude completed reading, code windows, bibliography and material contents',()=>{
  const docs=Array.from({length:32},(_,id)=>({id:String(id),text:'虚构资料'}));
  assert.deepEqual(estimateCodebook(docs,null,true).steps,{reading:32,comparison:4,synthesis:1,pilot:1});
  assert.equal(estimateCodebook(docs,{corpus:{}},true).calls,2);
  const run={protocol:{assistant:'literature',studyMode:'global'}};
  const doc={id:'a',text:'保留正文。\n参考文献\n'+'虚构书目'.repeat(6000)};
  const v=estimateCoding([doc],run);
  assert.equal(v.calls,1);
  assert.equal(v.windows,3);
  assert.doesNotMatch(JSON.stringify(v),/正文|书目/);
  const windows=docs.map(({id},index)=>({documentId:id,start:0,end:4,state:index?'done':'pending'}));
  const status={windows,reviewWindows:[],emptyWindows:[]};
  assert.equal(estimateCoding(docs,run,{status}).calls,1);
  assert.equal(estimateCoding(docs,{...run,sourceBatches:[{}]},{status}).calls,2);
});

test('material reading can subdivide twice without losing the end evidence',async()=>{
  const quote='末尾反例。';
  const doc={id:'a',name:'模拟',text:'开头😀。'+'背景。'.repeat(3000)+quote};
  const records={};
  const corpus=await readResearchCorpus([doc],async payload=>{
    if(payload.text?.length>4000)throw Object.assign(Error(),{code:'AI_OUTPUT_LIMIT'});
    return {summary:'模拟',quotes:payload.text?.includes(quote)?[quote]:[]};
  },undefined,undefined,{records,resilient:true,structured:true});
  assert.ok(records.a.plan.some(w=>w.depth===2));
  assert.equal(corpus.samples[0].start,doc.text.indexOf(quote));
  assert.equal(estimateCodebook([doc],{records},true).calls,2);
});
