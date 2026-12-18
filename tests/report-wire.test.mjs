import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAIResearchReport} from '../src/server/ai-research-report.mjs';
import {createAIMonitor} from '../src/server/ai-monitor.mjs';
import {createResearchAssistantModel} from '../src/server/research-assistants/runner.mjs';
import {parseReportReply} from '../src/server/research-assistants/report-wire.mjs';

const lines=(support='E1',counter='无')=>[
  '概述：保留有分歧的意见','发现：转交条件','解释：受访者说"同意"。','局限：仅限本组',
  '支撑：'+support,'反例：'+counter,'未决：后续需核对。','报告结束',
].join('\n');
const report=id=>JSON.stringify({overview:'合成分析',findings:[{title:'条件',interpretation:'同意',supportIds:[id]}]});

test('report parser keeps literal quotes and punctuation and only quotes bare IDs in reference arrays',()=>{
  const raw='{"overview"："居民说"我同意"。保留，和：及[E5]"，"findings":[{"title":"示例","interpretation":"A与"B"不同","supportIds":[E1，E3],"counterIds":[E2]}],}';
  const result=parseReportReply(raw);
  assert.equal(result.overview,'居民说"我同意"。保留，和：及[E5]');
  assert.equal(result.findings[0].interpretation,'A与"B"不同');
  assert.deepEqual(result.findings[0].supportIds,['E1','E3']);
  assert.deepEqual(result.findings[0].counterIds,['E2']);
  for(const bad of [raw+raw,raw.slice(0,-1),'['+raw,'{"outer":'+raw,raw.replace('E1，E3','E1-E3'),raw.replace('E1，E3','E1,,E3')]){
    assert.throws(()=>parseReportReply(bad),{status:422,diagnostic:'invalid-json'});
  }
});

test('line fallback rejects fragments, extra answers, ambiguous references and missing fields',()=>{
  const valid=lines('E1、E2 E3','E4');
  assert.deepEqual(parseReportReply(valid,{lines:true}).findings[0].supportIds,['E1','E2','E3']);
  assert.deepEqual(parseReportReply('```text\n'+valid+'\n```',{lines:true}),parseReportReply(valid,{lines:true}));
  assert.deepEqual(parseReportReply(JSON.stringify(report('E1'))),JSON.parse(report('E1')));
  assert.throws(()=>parseReportReply(valid));
  for(const bad of [valid+valid,valid.slice(0,-2),lines('E1至E3'),lines('E1,,E2'),lines('无'),
    valid.replace('局限：仅限本组',''),valid.replace('未决：','其他：'),valid+'\n附加资料']){
    assert.throws(()=>parseReportReply(bad,{lines:true}),{diagnostic:'report-lines-invalid'});
  }
  assert.deepEqual(parseReportReply('概述：暂无证据\n无发现\n未决：无\n报告结束',{lines:true}),
    {overview:'暂无证据',findings:[],unresolved:[]});
  assert.deepEqual(parseReportReply(report('E1'),{lines:true}),JSON.parse(report('E1')));
});

async function fixture(t,reply,count=1,length=count===1?10:6000){
  const dataDir=await mkdtemp(join(tmpdir(),'report-wire-'));
  const monitor=await createAIMonitor(dataDir);
  t.after(async()=>{await monitor.flush();await rm(dataDir,{recursive:true,force:true});});
  const code={id:randomUUID(),name:'条件'};
  const documents=Array.from({length:count},(_,i)=>{
    const text='原文标记'+i+'文'.repeat(length);
    return {id:randomUUID(),name:'资料'+i,text,sha256:createHash('sha256').update(text).digest('hex')};
  });
  const state={project:{id:randomUUID(),revision:1},documents,codes:[code],
    codings:documents.map(({id,text})=>({documentId:id,codeId:code.id,start:0,end:text.length,text}))};
  const run={id:randomUUID(),completion:{reviewedDocuments:count},reading:[],report:{overview:'人工内容'},
    protocol:{assistant:'qualitative',sourceIds:documents.map(d=>d.id),method:'content-analysis',
      question:'转交条件？',approach:'inductive',analysisUnit:'段落'}};
  const calls=[];
  const model=createResearchAssistantModel({monitor,ai:{async complete(request){
    const payload=JSON.parse(request.prompt);
    calls.push({payload,system:request.system});
    return {finishReason:'stop',...await reply(payload,calls.length)};
  }}});
  const open=()=>createAIResearchReport({dataDir,monitor,model,
    domain:{getState:()=>state,getDocument:id=>documents.find(d=>d.id===id)},research:{read:()=>run}});
  const generate=(resume=false)=>open().generate(run.id,{expectedRevision:1,requestId:randomUUID(),cloudConsent:'v110-hosted-batch'},undefined,resume);
  return {generate,calls,run,monitor,dataDir,documents,estimate:resume=>open().estimate(run.id,'',resume),status:()=>open().get(run.id)};
}

test('local normalization repairs long stop replies without another model call or leaking the response',async t=>{
  for(const size of [8254,9115]){
    const raw=JSON.stringify({overview:'原文标记',findings:Array.from({length:8},(_,i)=>({
      title:'条目'+i,interpretation:'合成说明'.repeat(60),supportIds:['E1']}))}).replace('原文标记','原文标记"同意"');
    const padding=size-Buffer.byteLength(raw);
    const text=raw.replace('合成说明','合成说明'+'文'.repeat(Math.floor(padding/3))+'a'.repeat(padding%3));
    const f=await fixture(t,()=>({text}));
    assert.equal((await f.generate()).draft.report.findings.length,8);
    assert.equal(f.calls.length,1);
    const row=f.monitor.snapshot().items.find(r=>r.phase==='model.report');
    assert.equal(row.outputBytes,size);
    assert.equal(row.check,'report-json-normalized');
    await f.monitor.flush();
    assert.doesNotMatch(await readFile(join(f.dataDir,'ai-receipts.json'),'utf8'),/原文标记|合成说明/);
  }
});

test('two unusable replies preserve the prior part and a reopened resume switches formats on the failed part only',async t=>{
  let recover=false;
  const f=await fixture(t,p=>{
    const id=(p.evidence??p.catalogue)[0].id;
    if(id==='E2'&&p.phase==='part'){
      if(recover&&p.repairFormat==='lines')return {text:lines(id)};
      return {text:'未完成的模型原文标记 {"overview":"不完整"'};
    }
    return {text:report(id)};
  },3);
  await assert.rejects(f.generate(),{code:'INVALID_AI_REPORT_RESULT',status:422,diagnostic:'report-lines-invalid'});
  assert.equal((await f.status()).paused,true);
  assert.equal(f.calls.length,3);
  assert.match(f.calls.at(-1).system,/报告结束/);
  assert.doesNotMatch(f.calls.at(-1).system,/只返回合法 JSON/);
  assert.ok(!JSON.stringify(f.calls.at(-1)).includes('未完成的模型原文标记'));
  recover=true;
  const result=await f.generate(true);
  assert.equal(result.paused,false);
  assert.equal(f.run.report.overview,'人工内容');
  assert.deepEqual(f.calls.map(c=>c.payload.evidence?.[0].id??'final'),['E1','E2','E2','E2','E2','E3','final']);
  assert.ok(f.calls.at(-1).payload.summaries.some(group=>group.findings[0].interpretation==='受访者说"同意"。'));
  assert.ok(f.monitor.snapshot().items.some(r=>r.check==='report-lines'&&r.repair));
});

test('final synthesis retries only the merged catalogue and resolves supporting and counter quotes verbatim',async t=>{
  const f=await fixture(t,p=>{
    if(p.evidence)return {text:report(p.evidence[0].id)};
    return {text:p.repairFormat==='lines'?lines('E1 E3','E2'):'缺少报告结构'};
  },3);
  const {draft}=await f.generate();
  assert.deepEqual(f.calls.map(c=>c.payload.phase),['part','part','part','final','final']);
  assert.deepEqual(f.calls[4].payload.catalogue,f.calls[3].payload.catalogue);
  assert.equal(f.calls[4].payload.evidence,undefined);
  const finding=draft.report.findings[0];
  const quotes=f.documents.map(doc=>doc.text);
  assert.deepEqual(finding.evidence.map(e=>e.quote),[quotes[0],quotes[2]]);
  assert.equal(finding.counterEvidence[0].quote,quotes[1]);
});

test('fallback rejects invented or overlapping evidence and preserves the saved draft',async t=>{
  for(const [text,diagnostic] of [[lines('E99'),'evidence-unknown'],[lines('E1','E1'),'evidence-overlap']]){
    const f=await fixture(t,(p,i)=>({text:i===1?report('E1'):p.repair?text:'not-json'}));
    const saved=await f.generate();
    await assert.rejects(f.generate(),{diagnostic});
    assert.equal((await f.status()).draft.id,saved.draft.id);
    assert.equal(f.calls.length,3);
  }
});

test('length finish cannot save a plausible partial report, and provider errors do not trigger format retries',async t=>{
  const f=await fixture(t,(p,i)=>i===1?{text:report('E1'),finishReason:'length'}:{text:lines()});
  const done=await f.generate();
  assert.equal(done.draft.report.findings[0].title,'转交条件');
  assert.equal(f.calls.length,2);
  const g=await fixture(t,()=>{throw Object.assign(Error(),{code:'AI_MODEL_AUTH'});});
  await assert.rejects(g.generate(),{code:'AI_MODEL_AUTH'});
  assert.equal(g.calls.length,1);
});

test('truncated report splits only its evidence, resumes after the saved half and keeps exact anchors',async t=>{
  const f=await fixture(t,(payload,i)=>{
    if(i===1)return {text:report('E1'),finishReason:'length'};
    if(i===3)throw Object.assign(Error(),{code:'AI_MODEL_AUTH'});
    return {text:report(payload.evidence?.[0].id??'E2')};
  },2,15);
  assert.equal((await f.estimate(false)).calls,1);
  assert.equal(f.calls.length,0);
  await assert.rejects(f.generate(),{code:'AI_MODEL_AUTH'});
  assert.equal((await f.estimate(true)).calls,2);
  const result=await f.generate(true);
  assert.deepEqual(f.calls.map(c=>c.payload.evidence?.map(e=>e.id).join()??'final'),['E1,E2','E1','E2','E2','final']);
  assert.equal(result.draft.report.findings[0].evidence[0].quote,f.documents[1].text);
});
