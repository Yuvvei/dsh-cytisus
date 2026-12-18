import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDomain} from '../src/server/domain.mjs';
import {planAutoCodingBatches,generateAutoCodingBatch} from '../src/server/auto-coding-batches.mjs';
import {AUTO_CODING_METHODS} from '../src/server/auto-coding-methods.mjs';
import {createResearchManager} from '../src/server/research.mjs';
import {exportResearchToolkit} from '../src/server/toolkit.mjs';
import {createAutoCodingZip} from '../src/server/auto-coding-zip.mjs';
import {ZipReader,Uint8ArrayReader} from '@zip.js/zip.js';
import {autoCodingInterviews} from './fixtures/auto-coding-interviews.mjs';

const ui = {channel:'ui',actor:'合成验收'};
const worker = {channel:'agent',actor:'合成自动任务'};

async function workspace(t,fixtures) {
  const dataDir = await mkdtemp(join(tmpdir(),'cytisus-v110-batches-'));
  const domain = createDomain({dataDir});
  t.after(async()=>{domain.close();await rm(dataDir,{recursive:true,force:true});});
  const sources = [];
  for (const fixture of fixtures) {
    const {result} = await domain.dispatch('import_document',fixture,ui);
    sources.push({id:result.id,text:fixture.text});
  }
  const {result:review} = await domain.dispatch('submit_codebook_review',{
    title:'支持经历',items:[{key:'help',name:'获得帮助',description:'只记录受访者亲述的支持或求助经历。'}],
  },worker);
  const parameters = {sources,confirmedReviewId:review.id,question:'居民如何获得帮助？',analysisUnit:'访谈中的完整意义单元'};
  assert.throws(()=>planAutoCodingBatches({...parameters,state:domain.getState()}),{code:'AUTO_CODING_CODEBOOK_CONFIRMATION'});
  await domain.dispatch('resolve_codebook_review',{id:review.id,keep:[{key:'help'}]},ui);
  return {dataDir,domain,parameters:{...parameters,state:domain.getState()}};
}

test('full-size batching retains every window, sends one codebook per request and stays below the byte cap',async t=>{
  const fixtures = Array.from({length:5},(_,i)=>({name:`敏感内部文件名${i}.txt`,text:'合'.repeat(19_998)+'😀'}));
  const {parameters} = await workspace(t,fixtures);
  const single = planAutoCodingBatches({...parameters,maxWindows:1});
  const grouped = planAutoCodingBatches(parameters);
  const sumBytes = batches=>batches.reduce((sum,batch)=>sum+batch.bytes,0);
  assert.deepEqual(grouped.flatMap(batch=>batch.entries),single.flatMap(batch=>batch.entries));
  assert.equal(single.length,45);
  assert.equal(grouped.length,12);
  assert.ok(sumBytes(grouped)<sumBytes(single));
  assert.ok(grouped.every(batch=>batch.bytes<=48*1024 && batch.payload.codes.length===1));
  assert.ok(!JSON.stringify(grouped.map(batch=>batch.payload)).includes('敏感内部文件名'));
  for (const method of ['framework','thematic-reflexive']) {
    const hosted = planAutoCodingBatches({...parameters,method,maxWindows:2});
    assert.deepEqual(hosted.flatMap(batch=>batch.entries.map(({key})=>key)),grouped.flatMap(batch=>batch.entries.map(({key})=>key)));
    assert.ok(hosted.every(batch=>batch.bytes<=48*1024 && batch.entries.length<=2));
    t.diagnostic(JSON.stringify({method,windows:45,hostedRequests:hosted.length,maxPayloadBytes:Math.max(...hosted.map(batch=>batch.bytes))}));
  }
  const first = await generateAutoCodingBatch(grouped[0],async payload=>payload.windows.slice(0,2).map(({windowId})=>({
    windowId,candidates:[],noCandidateReason:'合成填充无相关意义单元。',
  })));
  assert.deepEqual(first.map(entry=>entry.status),['review','review','retry','retry']);
  const completedWindowIds = first.filter(entry=>entry.status==='review').map(entry=>entry.windowId);
  assert.equal(planAutoCodingBatches({...parameters,completedWindowIds}).flatMap(batch=>batch.entries).length,43);
  assert.equal(planAutoCodingBatches({...parameters,completedWindowIds,question:'另一研究问题'}).flatMap(batch=>batch.entries).length,45);
  assert.equal(planAutoCodingBatches({...parameters,completedWindowIds,sources:parameters.sources.slice(0,4)}).flatMap(batch=>batch.entries).length,36);
  const corrupted = [{...parameters.sources[0],text:'已修改'},...parameters.sources.slice(1)];
  assert.throws(()=>planAutoCodingBatches({...parameters,sources:corrupted}),{code:'DOCUMENT_CHANGED'});
  assert.throws(()=>planAutoCodingBatches({...parameters,maxBytes:100}),{code:'AUTO_CODING_BATCH_TOO_LARGE'});
  t.diagnostic(JSON.stringify({windows:45,singleRequests:single.length,groupedRequests:grouped.length,
    singleBytes:sumBytes(single),groupedBytes:sumBytes(grouped)}));
});

test('batch output rejects ambiguous citations and preserves exact offsets when supplied',async t=>{
  const {parameters} = await workspace(t,[autoCodingInterviews[2]]);
  const [batch] = planAutoCodingBatches(parameters);
  const [entry] = batch.entries;
  const quote = '等了很久。';
  const candidate = {codeKey:'K1',quote,cue:'等了很久',basis:'这段话是关于等待时间的陈述。'};
  const response = item=>async()=>[{windowId:entry.key,candidates:[item,item]}];
  const [ambiguous] = await generateAutoCodingBatch(batch,response(candidate));
  assert.equal(ambiguous.status,'review');
  assert.deepEqual(ambiguous.candidates,[]);
  assert.match(ambiguous.noCandidateReason,/引文无法准确定位/);
  const offset = entry.text.indexOf(quote);
  const [result] = await generateAutoCodingBatch(batch,response({...candidate,start:offset}));
  assert.equal(result.status,'review');
  assert.equal(result.candidates.length,1);
  assert.equal(result.candidates[0].start,entry.start+offset);
  const [anchored] = await generateAutoCodingBatch(batch,response({...candidate,quote:'受访者：'+quote}));
  assert.equal(anchored.status,'review');
  assert.equal(anchored.candidates[0].start,entry.start);
  const [missingEvidence] = await generateAutoCodingBatch(batch,response({...candidate,start:offset,cue:'不存在'}));
  assert.match(missingEvidence.noCandidateReason,/缺少有效的原文证据/);
  const [wrongScene] = await generateAutoCodingBatch(batch,response({...candidate,start:offset,sceneId:'outside'}));
  assert.match(wrongScene.noCandidateReason,/证据超出语段或指定场景/);
  assert.equal((await generateAutoCodingBatch(batch,response({})))[0].status,'retry');
  const [partial] = await generateAutoCodingBatch(batch,async()=>[{windowId:entry.key,candidates:[
    {...candidate,start:offset},{...candidate,start:offset,cue:'不存在'},
  ]}]);
  assert.equal(partial.candidates.length,1);
  assert.equal(partial.validationIssues,1);
  await assert.rejects(generateAutoCodingBatch(batch,async()=>[
    {windowId:'outside',candidates:[]},
  ]),{code:'AUTO_CODING_BATCH_RESPONSE'});
});

test('all three methods can share batching, two human approvals and the reader ZIP handoff',async t=>{
  for (const method of AUTO_CODING_METHODS) await t.test(method,async scenario=>{
    const {dataDir,domain,parameters} = await workspace(scenario,autoCodingInterviews.slice(0,2));
    const research = createResearchManager({domain,workflow:{runMutation:(...args)=>domain.dispatch(...args)}});
    const protocol = {question:parameters.question,analysisUnit:parameters.analysisUnit,method,
      approach:'inductive',sourceIds:parameters.sources.map(source=>source.id)};
    const run = await research.create({title:'合成流程',protocol},ui);
    const [batch] = planAutoCodingBatches({...parameters,method});
    const quote = '我不是不愿求助，是不知道找谁。后来有人主动帮我。';
    const results = await generateAutoCodingBatch(batch,async payload=>payload.windows.map(({windowId,text})=>text.includes(quote)
      ? {windowId,candidates:[{codeKey:'K1',quote,cue:'有人主动帮我',basis:'后半句说有人主动提供帮助，保留前文的信息缺口。'}]}
      : {windowId,candidates:[],noCandidateReason:'这个窗口当前没有建议，留给人工核对。'}));
    const [candidate] = results.flatMap(result=>result.candidates);
    const {documentId,codeId,start,end,sha256} = candidate;
    const proposed = await domain.dispatch('propose_coding',{documentId,codeId,start,end,quote,
      rationale:`「${candidate.cue}」：${candidate.basis}`},worker);
    assert.equal(domain.getState().codings.length,0);
    await domain.dispatch('accept_suggestions',{ids:[proposed.result.id]},ui);
    assert.equal(domain.getState().codings.length,1);
    const reading = batch.entries.map(entry=>({documentId:entry.documentId,sha256:entry.sha256,
      ranges:[[entry.start,entry.end]],note:'合成验证'}));
    const report = {overview:'合成发现',methodDescription:method,findings:[{
      id:'help',title:'信息缺口和获助经历并存',interpretation:candidate.basis,
      codeIds:[codeId],evidence:[{documentId,start,end,quote,sha256}],
    }]};
    const saved = await research.update({id:run.id,stage:'ready',reading,report},ui);
    const captured = research.capture(run.id,saved.revision);
    assert.equal(captured.run.report.findings[0].evidence[0].quote,quote);
    const toolkit = await exportResearchToolkit({dataDir,...captured,packageScope:'reader'});
    const artifacts = await Promise.all(toolkit.files.map(async file=>({
      name:file.name,bytes:await readFile(file.path),snapshotSha256:toolkit.snapshotSha256,
    })));
    const archive = await createAutoCodingZip(artifacts);
    const reader = new ZipReader(new Uint8ArrayReader(archive));
    try {
      assert.deepEqual((await reader.getEntries()).map(entry=>entry.filename).sort(),
        ['报告引文索引.csv','研究分析报告.docx'].sort());
    } finally {await reader.close();}
  });
});

test('literature batches keep resume IDs, send only the body and reject back-matter quotes',async t=>{
  const body='研究发现，交叉互证提高了分析可信度。';
  const appendix='附录里的误导段落。';
  const {parameters}=await workspace(t,[{name:'合成论文.txt',text:body+'\n附录 A：补充资料\n'+appendix.repeat(25)}]);
  const options={...parameters,window:{size:40,overlap:5},maxWindows:1};
  const all=planAutoCodingBatches(options),trimmed=planAutoCodingBatches({...options,literature:true});
  assert.deepEqual(trimmed.flatMap(batch=>batch.entries.map(item=>item.id)),all.flatMap(batch=>batch.entries.map(item=>item.id)));
  assert.equal(trimmed[0].payload.windows[0].text,body+'\n');
  const [result]=await generateAutoCodingBatch(trimmed[0],async({windows})=>[{
    windowId:windows[0].windowId,candidates:[{codeKey:'K1',quote:body,cue:'交叉互证',basis:'正文结果'},
      {codeKey:'K1',quote:appendix,cue:'误导段落',basis:'附录'}],
  }]);
  assert.deepEqual(result.candidates.map(({quote,start,end})=>({quote,start,end})),[{quote:body,start:0,end:body.length}]);
  assert.equal(result.validationIssues,1);
  const excluded=trimmed.find(batch=>!batch.payload.windows.length);
  const [skipped]=await generateAutoCodingBatch(excluded,()=>assert.fail('excluded window was sent to the AI'));
  assert.match(skipped.noCandidateReason,/参考文献或附录/);
});
