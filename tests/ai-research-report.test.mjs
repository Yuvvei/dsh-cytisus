import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ZipReader,TextWriter,Uint8ArrayReader} from '@zip.js/zip.js';
import {startServer} from '../src/server/server.mjs';

test('independent AI drafts export for all workbench methods without changing manual reports',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'cytisus-ai-report-'));
  const methods=['content-analysis','framework','thematic-reflexive'];
  const received=[];
  let invalidCitation=null;
  const app=await startServer({dataDir,offlineTrial:true,autoCodingTestModel:{
    generateAIReport:async payload=>{
      received.push(payload);
      if (payload.phase==='part'&&payload.evidence?.length>1) {
        const [support,counter]=payload.evidence;
        return {overview:'此批有不同意见。',unresolved:['晚出现的分歧有待复核。'],
          findings:['常见情况','过渡情况','少数案例'].map((title,index)=>({
            title,interpretation:'合成证据。',supportIds:[support.id],counterIds:index===2?[counter.id]:[],
          }))};
      }
      return {overview:'不同居民报告了不同结果。',unresolved:['需补充其他个案。'],findings:[{
        title:'有明确结果',interpretation:'受访者直接说明结果。',limitations:'限于合成案例。',
        strength:'有限支撑',supportIds:[invalidCitation?.(payload)??(payload.evidence?.[0]??payload.catalogue[0]).id],counterIds:[],
      }]};
    },
  }});
  t.after(async()=>{await app.close();await rm(dataDir,{recursive:true,force:true});});
  const ui={channel:'ui',actor:'合成验收'};
  const call=(path,body,token=app.runtime.uiToken)=>fetch(new URL(path,app.url),{
    method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    ...(body?{body:JSON.stringify(body)}:{}),
  });
  const revision=()=>app.domain.getState().project.revision;
  const text='受访者：换号后我打通了电话。';
  const {result:doc}=await app.domain.dispatch('import_document',{name:'虚构资料.txt',text},ui);
  const {result:code}=await app.domain.dispatch('create_code',{name:'接通'},ui);
  await app.domain.dispatch('apply_coding',{documentId:doc.id,codeId:code.id,start:0,end:text.length,quote:text},ui);
  for (const [index,method] of methods.entries()) {
    const run=await app.research.create({title:'AI 草稿合成验收',protocol:{sourceIds:[doc.id],
      method,question:'如何联系？',analysisUnit:'整句',approach:'inductive'}},ui);
    if (index===0) await app.research.update({id:run.id,report:{overview:'已手填的内容。'}},ui);
    const before=app.research.read(run.id);
    const path='/api/research-runs/'+run.id+'/ai-report';
    const body={expectedRevision:revision(),requestId:randomUUID(),reference:index===0?'甚至尚未保存的人工解释。':''};
    assert.equal((await call(path,body,app.runtime.agentToken)).status,403);
    const response=await call(path,body);
    const generated=await response.json();
    assert.equal(response.status,200,JSON.stringify(generated));
    assert.equal(received.at(-1).protocol.method,method);
    assert.equal(received.at(-1).reference,body.reference);
    const {draft}=generated.result;
    assert.equal(draft.report.findings[0].evidence[0].quote,text);
    assert.match(draft.report.methodDescription,/1 条已登记编码证据/u);
    assert.deepEqual(app.research.read(run.id),before);
    const replay=await (await call(path,body)).json();
    assert.equal(replay.result.draft.id,draft.id);
    for (const format of ['docx','zip']) {
      const exported=await call(path+'/export',{draftId:draft.id,expectedRevision:revision(),format});
      assert.equal(exported.status,200,(exported.headers.get('content-type')??'').includes('json')?await exported.text():undefined);
      const reader=new ZipReader(new Uint8ArrayReader(new Uint8Array(await exported.arrayBuffer())));
      try {
        const entries=await reader.getEntries();
        if (format==='docx') {
          const xml=await entries.find(entry=>entry.filename==='word/document.xml').getData(new TextWriter());
          assert.match(xml,/AI 研究报告草稿 · 待核阅/u);
        } else {
          assert.deepEqual(entries.map(entry=>entry.filename).sort(),['报告引文索引.csv','研究分析报告.docx'].sort());
          assert.match(await entries.find(entry=>entry.filename.endsWith('.csv')).getData(new TextWriter()),/打通了电话/u);
        }
      } finally {await reader.close();}
    }
  }
  assert.equal(received.length,3);

  const longDocs=[];
  for (let n=0;n<5;n++) {
    const quote='受访者：'+('需要保留的长引文。'.repeat(380))+n;
    const {result:source}=await app.domain.dispatch('import_document',{name:'长合成资料'+n+'.txt',text:quote},ui);
    await app.domain.dispatch('apply_coding',{documentId:source.id,codeId:code.id,start:0,end:quote.length,quote},ui);
    longDocs.push(source.id);
  }
  const large=await app.research.create({title:'AI 分批合成验收',protocol:{sourceIds:longDocs,method:'content-analysis',
    question:'如何联系？',analysisUnit:'整轮叙述',approach:'inductive'}},ui);
  const largePath='/api/research-runs/'+large.id+'/ai-report';
  const response=await call(largePath,{expectedRevision:revision(),requestId:randomUUID(),reference:''});
  const generated=await response.json();
  assert.equal(response.status,200,JSON.stringify(generated));
  const phases=received.slice(3).map(payload=>payload.phase);
  assert.ok(phases.length>=3&&phases.at(-1)==='final'&&phases.slice(0,-1).every(phase=>phase==='part'));
  assert.equal(generated.result.draft.evidenceCount,5);
  const synthesis=received.at(-1);
  const minority=synthesis.summaries[0].findings[2];
  assert.equal(minority.title,'少数案例');
  assert.ok(synthesis.catalogue.some(item=>item.id===minority.counterIds[0]));
  const audit=generated.result.draft.report.unresolved.find(item=>item.reason.includes('晚出现的分歧'));
  assert.equal(audit.evidence[0].quote,app.domain.getDocument(longDocs[1]).text);
  const existing=app.domain.getDocument(longDocs[0]);
  await app.domain.dispatch('edit_document_text',{documentId:existing.id,expectedSha256:existing.sha256,confirmImpact:true,
    edits:[{start:existing.text.length,end:existing.text.length,text:'补充。'}]},ui);
  assert.equal((await (await call(largePath)).json()).result.stale,true);
  assert.equal((await call(largePath+'/export',{draftId:generated.result.draft.id,expectedRevision:revision(),format:'docx'})).status,409);

  const retryRun=await app.research.create({title:'AI 引文校验重试',protocol:{sourceIds:[doc.id],
    method:'content-analysis',question:'如何联系？',analysisUnit:'整句',approach:'inductive'}},ui);
  const retryPath='/api/research-runs/'+retryRun.id+'/ai-report';
  const count=received.length;
  invalidCitation=payload=>payload.repair?'[e1]':'E9999';
  const corrected=await call(retryPath,{expectedRevision:revision(),requestId:randomUUID()});
  assert.equal(corrected.status,200);
  const {result:{draft:repaired}}=await corrected.json();
  assert.equal(repaired.report.findings[0].evidence[0].quote,text);
  assert.equal(received.length,count+2);
  assert.match(received.at(-1).repair,/证据目录之外/);

  invalidCitation=()=> 'E9999';
  const refused=await call(retryPath,{expectedRevision:revision(),requestId:randomUUID()});
  assert.equal(refused.status,422);
  assert.equal((await refused.json()).error.code,'INVALID_AI_REPORT_RESULT');
  assert.equal(received.length,count+4);
  assert.equal((await (await call(retryPath)).json()).result.draft.id,repaired.id);
});
