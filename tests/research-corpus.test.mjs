import test from 'node:test';
import assert from 'node:assert/strict';
import {readResearchCorpus} from '../src/server/research-corpus.mjs';

test('short materials are passed in full and long material is profiled before reading every section',async ()=>{
  const short='受访者：预约之后等候变短。';
  const small=[{id:'a',name:'甲',text:short.repeat(1600)},{id:'b',name:'乙',text:'安排取消后恢复排队。'}];
  const fixture=await readResearchCorpus(small,()=>assert.fail('正文能放入一个请求时无需预先摘要'));
  assert.deepEqual(fixture.samples.map(item=>item.text),small.map(item=>item.text));

  const long='起初通过预约入场。\n'+('后来窗口关闭，工作人员重新安排等候顺序。\n').repeat(1610)+'最后已恢复预约。';
  const calls=[],progress=[];
  const corpus=await readResearchCorpus([{id:'c',name:'长访谈',text:long}],async payload=>{
    calls.push(payload);
    return {summary:payload.mode==='overview'?'按预约、关闭、恢复的顺序':'核查现场变化',
      quotes:payload.text?.includes('最后已恢复预约。')?['最后已恢复预约。']:[]};
  },event=>progress.push(event));
  assert.ok(progress.length>1&&progress.every(({completed,total})=>completed===0&&total===1));
  assert.equal(calls[0].mode,'overview');
  assert.ok(calls.slice(1).every(item=>item.mode==='read'&&item.overview));
  assert.equal(calls[1].sectionStart,0);
  assert.ok(calls[1].text.length>18_000&&calls[1].text.length<=28_000);
  for(let index=2;index<calls.length;index++){
    assert.ok(calls[index].sectionStart<=calls[index-1].sectionStart+calls[index-1].text.length);
  }
  assert.ok(calls.at(-1).text.endsWith('最后已恢复预约。'));
  assert.ok(corpus.contexts.c.includes('恢复'));
  assert.equal(corpus.samples[0].text,'最后已恢复预约。');
});

test('pausing a long read stops before opening another section or material',async ()=>{
  const pause=new AbortController();
  const documents=[{id:'a',name:'长访谈',text:'原文。'.repeat(15000)},{id:'b',name:'下一份',text:'下一份正文'}];
  const visited=[];
  await assert.rejects(readResearchCorpus(documents,async ({mode,material})=>{
    visited.push([material,mode]);
    if(mode==='read')pause.abort();
    return {summary:'访谈概要',quotes:[]};
  },undefined,pause.signal),{name:'AbortError'});
  assert.deepEqual(visited,[['长访谈','overview'],['长访谈','read']]);
});

test('late counterexamples keep their context and clipped negations are not offered as samples',async()=>{
  const documents=Array.from({length:36},(_,i)=>({id:'doc'+i,name:'材料'+i,
    text:'说明。'.repeat(4000)+'第'+i+'份。'+(i===35?'我不同意转交。':'我同意转交。')}));
  const {samples,materialNotes}=await readResearchCorpus(documents,async({text})=>({
    summary:'样本观点',quotes:['同意转交。'],counterQuotes:text.includes('不同意')?['我不同意转交。']:[],
  }));
  assert.equal(materialNotes.length,36);
  assert.ok(materialNotes.every(n=>n.sampleIds.length===1));
  const last=samples.find(s=>s.documentId==='doc35');
  assert.equal(last.text,'我不同意转交。');
  assert.equal(last.kind,'boundary');
  assert.ok(last.context.before.endsWith('第35份。'));
});

test('two transient failures shrink just the failing window, pause and resume preserve UTF-16 anchors',async()=>{
  const quote='后续却有不同意见。';
  const text='😀研究材料。'.repeat(1300)+quote;
  const docs=[{id:'a',name:'合成资料',text}];
  const controller=new AbortController();
  let saved,calls=0;
  const options={structured:true,resilient:true,records:{},onCheckpoint(records){
    saved=structuredClone(records);
    if(saved.a.sections.length===1)controller.abort();
  }};
  await assert.rejects(readResearchCorpus(docs,async payload=>{
    if(++calls<=2)throw Object.assign(Error(),{code:calls===1?'AI_TIMEOUT':'AI_MODEL_TEMPORARY'});
    assert.ok(payload.text.length<text.length);
    return {summary:'前段',quotes:[]};
  },null,controller.signal,options),{name:'AbortError'});
  assert.equal(calls,3);
  assert.equal(saved.a.sections.length,1);
  const corpus=await readResearchCorpus(docs,async payload=>{
    if(payload.mode==='compare')return {summary:'有反例',quotes:[]};
    assert.ok(payload.sectionStart>0);
    assert.equal(payload.text,text.slice(payload.sectionStart,payload.sectionStart+payload.text.length));
    return {summary:'后段',quotes:payload.text.includes(quote)?[quote]:[]};
  },null,null,{structured:true,resilient:true,records:saved});
  assert.equal(corpus.samples[0].start,text.indexOf(quote));
  assert.equal(saved.a.sections.at(-1).end,text.length);
  for(const [i,section] of saved.a.sections.entries())if(i)assert.ok(section.start<=saved.a.sections[i-1].end);
});

test('reading reports waiting, stops the timer, never retries authentication or user cancellation',async t=>{
  t.mock.timers.enable({apis:['setInterval','Date']});
  const labels=[],docs=[{id:'a',text:'短资料'}],options={structured:true,resilient:true};
  let calls=0;
  await assert.rejects(readResearchCorpus(docs,async()=>{
    calls++;
    t.mock.timers.tick(10000);
    throw Object.assign(Error(),{code:'AI_MODEL_AUTH'});
  },p=>labels.push(p.label),null,options),{code:'AI_MODEL_AUTH'});
  assert.match(labels.at(-1),/已等待 0分10秒/);
  const count=labels.length;
  t.mock.timers.tick(20000);
  assert.equal(labels.length,count);
  const controller=new AbortController();
  await assert.rejects(readResearchCorpus(docs,async()=>{
    calls++;
    throw Object.assign(Error(),{code:'AI_TIMEOUT'});
  },p=>{if(p.label.includes('重试'))controller.abort();},controller.signal,options),{name:'AbortError'});
  assert.equal(calls,2);
});

test('input limit triggers smaller readings and reuses the verified overview for formal coding',async()=>{
  const text='研究材料。'.repeat(2200)+'保留引文。';
  let full=0;
  const result=await readResearchCorpus([{id:'d',name:'合成资料',text}],async payload=>{
    if(payload.text===text){full++;throw Object.assign(Error(),{code:'AI_CONTEXT_LIMIT',upstreamStatus:400});}
    return {summary:'材料概述',quotes:payload.text?.includes('保留引文。')?['保留引文。']:[]};
  },null,null,{resilient:true,structured:true});
  assert.equal(full,1);
  assert.match(result.contexts.d,/材料概述/);
  assert.equal(result.samples.at(-1).start,text.indexOf('保留引文。'));
});
