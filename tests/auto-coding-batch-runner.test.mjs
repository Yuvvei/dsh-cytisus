import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAutoCodingBatchRunner} from '../src/server/auto-coding-batch-runner.mjs';
import {createAutoCodingCheckpointStore} from '../src/server/auto-coding-checkpoint.mjs';
import {MATERIAL_CODING} from '../src/server/auto-coding-scope.mjs';
import {createDomain} from '../src/server/domain.mjs';
import {createWorkflow} from '../src/server/workflow.mjs';
import {createResearchManager} from '../src/server/research.mjs';
import {resumeAction,resumeView} from '../src/ui/resume-status.mjs';

const ui = {channel:'ui',actor:'合成研究者'};
const worker = {channel:'agent',actor:'合成码本提案'};

test('a material with only invalid candidates is recorded and its remaining windows are skipped after reopen',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'cytisus-auto-skipped-'));
  const domain=createDomain({dataDir});
  t.after(async()=>{domain.close();await rm(dataDir,{recursive:true,force:true});});
  const workflow=await createWorkflow({dataDir,domain});
  const research=createResearchManager({domain,workflow});
  const openRunner=()=>createAutoCodingBatchRunner({domain,workflow,research,
    checkpoints:createAutoCodingCheckpointStore(dataDir)});
  const sources=[];
  for (const [name,text] of [['长材料','受访者：等了很久。\n'.repeat(2000)],['下一份材料','找到了电话。']]) {
    const {result}=await domain.dispatch('import_document',{name,text},ui);
    sources.push({id:result.id,text});
  }
  const {result:review}=await domain.dispatch('submit_codebook_review',{title:'联系方式',items:[
    {key:'phone',name:'电话',description:'找到联系电话。'},
  ]},worker);
  await domain.dispatch('resolve_codebook_review',{id:review.id,keep:[{key:'phone'}]},ui);
  const protocol={method:'content-analysis',approach:'inductive',question:'如何联系？',analysisUnit:'一句话',sourceIds:sources.map(item=>item.id)};
  const run=await research.create({title:'合成跳过材料',protocol},ui);
  const taskId=randomUUID();
  const linked={taskId,researchRunId:run.id};
  const first=await openRunner().runNext({...linked,parameters:{...protocol,sources,confirmedReviewId:review.id,window:MATERIAL_CODING},
    generate:async({windows:[window]})=>{
      assert.match(window.text,/等了很久/);
      return [{windowId:window.windowId,candidates:[{codeKey:'K999',quote:'等了很久。',cue:'很久',basis:'合成结果。'}]}];
    }});
  assert.ok(first.skippedWindowIds.length>0);
  assert.equal(first.pendingWindowIds.length,1);
  assert.deepEqual(first.suggestionIds,[]);
  const reopened=openRunner();
  const second=await reopened.resumeLinkedBatch({...linked,generate:async({windows})=>{
    assert.deepEqual(windows.map(window=>window.text),['找到了电话。']);
    return [{windowId:windows[0].windowId,candidates:[{codeKey:'K1',quote:'找到了电话。',cue:'电话',basis:'找到联系方式。'}]}];
  }});
  assert.equal(second.status,'complete');
  assert.equal(second.suggestionIds.length,1);
  const status=await reopened.readStatus(taskId);
  assert.equal(status.stage,'awaiting-review');
  assert.equal(status.emptyWindows.length,1);
  assert.equal(status.emptyWindows[0].documentId,sources[0].id);
  assert.equal(status.emptyWindows[0].start,0);
  assert.ok(status.emptyWindows[0].sha256);
  assert.match(status.emptyWindows[0].noCandidateReason,/已跳过.*未批准的编码/);
});

test('a known incomplete batch does not stall other windows and retries individually after reopen',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'cytisus-auto-deferred-'));
  const domain=createDomain({dataDir});
  t.after(async()=>{domain.close();await rm(dataDir,{recursive:true,force:true});});
  const workflow=await createWorkflow({dataDir,domain});
  const research=createResearchManager({domain,workflow});
  const openRunner=()=>createAutoCodingBatchRunner({domain,workflow,research,
    checkpoints:createAutoCodingCheckpointStore(dataDir)});
  const sources=[];
  for(const text of ['甲的段落。','乙的段落。','丙的段落。','丁的段落。']){
    const {result}=await domain.dispatch('import_document',{name:text+'.txt',text},ui);
    sources.push({id:result.id,text});
  }
  const {result:review}=await domain.dispatch('submit_codebook_review',{title:'样本',items:[
    {key:'test',name:'样本',description:'仅用于测试。'},
  ]},worker);
  await domain.dispatch('resolve_codebook_review',{id:review.id,keep:[{key:'test'}]},ui);
  const taskId=randomUUID();
  const parameters={sources,confirmedReviewId:review.id,question:'样本？',analysisUnit:'一句话',maxWindows:2};
  const run=await research.create({title:'延后补跑测试',protocol:{method:'content-analysis',approach:'inductive',
    question:parameters.question,analysisUnit:parameters.analysisUnit,sourceIds:sources.map(item=>item.id)}},ui);
  const receives=(expected,complete)=>async({windows})=>{
    assert.deepEqual(windows.map(item=>item.text),expected);
    return complete?windows.map(({windowId})=>({windowId,candidates:[],noCandidateReason:'虚构资料无匹配。'})):[];
  };
  const first=await openRunner().runNext({taskId,researchRunId:run.id,parameters,
    generate:receives(['甲的段落。','乙的段落。'],false)});
  assert.equal(first.completedWindowIds.length,0);
  const resume=(expected,complete)=>openRunner().resumeLinkedBatch({taskId,researchRunId:run.id,maxWindows:2,
    generate:receives(expected,complete)});
  assert.equal((await resume(['丙的段落。','丁的段落。'],true)).completedWindowIds.length,2);
  assert.equal((await resume(['甲的段落。'],false)).completedWindowIds.length,2);
  assert.equal((await resume(['乙的段落。'],true)).completedWindowIds.length,3);
  assert.equal((await resume(['甲的段落。'],true)).status,'complete');
});

test('internal batch execution persists drafts and resumes only windows with a known missing receipt',async t=>{
  const dataDir = await mkdtemp(join(tmpdir(),'cytisus-auto-batch-runner-'));
  let domain = createDomain({dataDir});
  t.after(async()=>{domain.close();await rm(dataDir,{recursive:true,force:true});});
  let research;
  const openRunner = async()=>{
    const workflow = await createWorkflow({dataDir,domain});
    research = createResearchManager({domain,workflow});
    return createAutoCodingBatchRunner({domain,workflow,checkpoints:createAutoCodingCheckpointStore(dataDir),research});
  };
  const sources = [];
  for (const name of ['合成甲','合成乙']) {
    const text = name+'找到了电话。';
    const {result} = await domain.dispatch('import_document',{name:name+'.txt',text},ui);
    sources.push({id:result.id,text});
  }
  const {result:review} = await domain.dispatch('submit_codebook_review',{title:'渠道',items:[
    {key:'help',name:'找到渠道',description:'找到联系电话。'},
  ]},worker);
  await domain.dispatch('resolve_codebook_review',{id:review.id,keep:[{key:'help'}]},ui);
  const taskId = randomUUID();
  const parameters = {sources,confirmedReviewId:review.id,question:'如何找到电话？',analysisUnit:'一句话'};
  const quote = '找到了电话。';
  const resultFor = ({windowId})=>({windowId,candidates:[{codeKey:'K1',quote,cue:'电话',basis:'找到联系方式。'}]});
  let runner = await openRunner();
  const report = await research.create({title:'合成报告',protocol:{method:'content-analysis',approach:'inductive',
    question:parameters.question,analysisUnit:parameters.analysisUnit,sourceIds:sources.map(item=>item.id)}},ui);
  const researchRunId = report.id;
  const linked = {taskId,researchRunId,parameters};
  const noReport = {taskId,researchRunId,generate:async()=>assert.fail('未完成的任务不能发出报告请求')};
  const first = await runner.runNext({...linked,generate:async payload=>[resultFor(payload.windows[0])]});
  assert.equal(first.status,'more');
  assert.equal(first.completedWindowIds.length,1);
  assert.equal(first.pendingWindowIds.length,1);
  assert.equal(first.suggestionIds.length,1);
  assert.equal(domain.getState().codings.length,0);
  const paused = await runner.readStatus(taskId);
  assert.equal(paused.stage,'paused');
  assert.equal(paused.canResume,true);
  assert.deepEqual(paused.coverage,{total:2,completed:1,pending:1,running:0,reconciling:0});
  assert.deepEqual(paused.windows.map(window=>window.state),['done','pending']);
  const pausedView = resumeView(paused);
  assert.equal(pausedView.action.label,'继续处理 1 个未完成窗口');
  assert.equal(resumeAction(pausedView,false).disabled,true);
  assert.equal((await runner.readStatus(taskId,{researchRunId})).taskId,taskId);
  assert.equal(await runner.readStatus(taskId,{researchRunId:randomUUID()}),null);
  assert.equal(research.read(researchRunId).autoCodingTaskId,taskId);
  await assert.rejects(runner.generateLinkedReport(noReport),{code:'AUTO_CODING_REPORT_NOT_READY'});
  domain.close();
  domain = createDomain({dataDir});
  runner = await openRunner();
  assert.equal(research.read(researchRunId).autoCodingTaskId,taskId);
  await research.update({id:researchRunId,stage:'coding'},ui);
  assert.equal(research.read(researchRunId).autoCodingTaskId,taskId);
  await assert.rejects(runner.resumeLinkedBatch({taskId,researchRunId,generate:async()=>{
    throw Object.assign(new Error('已结算但格式不合格'),{code:'AUTO_CODING_SETTLED_INVALID_RESPONSE'});
  }}),{code:'AUTO_CODING_SETTLED_INVALID_RESPONSE'});
  assert.deepEqual((await runner.readProgress(taskId)).completedWindowIds,first.completedWindowIds);
  assert.equal((await runner.readStatus(taskId)).canResume,true);
  const final = await runner.resumeLinkedBatch({taskId,researchRunId,generate:async (payload,{requestId})=>{
    assert.match(requestId,/^[a-f0-9]{64}$/);
    assert.deepEqual(payload.windows.map(item=>item.text),[sources[1].text]);
    return payload.windows.map(resultFor);
  }});
  assert.equal(final.status,'complete');
  assert.equal(final.suggestionIds.length,2);
  assert.equal(domain.getState().suggestions.length,2);
  assert.equal(domain.getState().codings.length,0);
  assert.equal((await runner.readStatus(taskId)).stage,'awaiting-review');
  await assert.rejects(runner.generateLinkedReport(noReport),{code:'AUTO_CODING_REPORT_NOT_READY'});
  const [approved,rejected] = final.suggestionIds;
  await domain.dispatch('accept_suggestions',{ids:[approved]},ui);
  await domain.dispatch('reject_suggestion',{id:rejected},ui);
  const reviewed = await runner.readStatus(taskId);
  assert.equal(reviewed.stage,'windows-complete');
  assert.deepEqual(reviewed.counts,{pending:0,accepted:1,rejected:1,missing:0});
  let rejectedRequestId;
  await assert.rejects(runner.generateLinkedReport({taskId,researchRunId,generate:async(_,context)=>{
    rejectedRequestId=context.requestId;
    return {};
  }}),{code:'INVALID_AUTO_CODING_REPORT_DRAFT'});
  assert.equal((await runner.readStatus(taskId)).reportStatus,'rejected');
  let oversizedRequestId;
  await assert.rejects(runner.generateLinkedReport({taskId,researchRunId,generate:async(_,{requestId})=>{
    oversizedRequestId=requestId;
    return {overview:'合成大报告。',methodDescription:'按已采纳证据处理。',findings:Array.from({length:50},(_,index)=>({
      title:`合成发现 ${index+1}`,interpretation:'合'.repeat(6_000),limitations:'仅限合成资料。',
      supportIds:[approved],counterIds:[],reviewRequired:false,
    }))};
  }}),{code:'RESEARCH_RUN_TOO_LARGE'});
  assert.notEqual(oversizedRequestId,rejectedRequestId);
  assert.equal((await runner.readStatus(taskId)).reportStatus,'rejected');
  assert.equal(research.read(researchRunId).report.findings.length,0);
  const draft = await runner.generateLinkedReport({taskId,researchRunId,split:true,generate:async (payload,{requestId})=>{
    assert.match(requestId,/^[a-f0-9]{64}$/);
    assert.notEqual(requestId,rejectedRequestId);
    assert.notEqual(requestId,oversizedRequestId);
    assert.deepEqual(payload.evidence.map(item=>item.id),[approved]);
    assert.equal(payload.codes.find(code=>code.id===payload.evidence[0].codeId).name,'找到渠道');
    assert.equal(payload.evidence[0].quote,quote);
    assert.ok(!JSON.stringify(payload).includes(sources[1].text));
    return {overview:'合成报告。',methodDescription:'按已采纳证据处理。',findings:[{
      title:'找到电话',interpretation:'甲找到了联系方式。',limitations:'未交代拨打结果。',supportIds:[approved],
      counterIds:[],reviewRequired:false,
    }]};
  }});
  assert.equal(draft.stage,'synthesizing');
  assert.equal(draft.memoStatus,'draft');
  assert.equal(draft.completion.reviewedDocuments,2);
  assert.equal(draft.report.findings[0].evidence[0].quote,quote);
  const memo = domain.getState().memos.find(item=>item.id===researchRunId);
  const body = JSON.parse(memo.body);
  delete body.autoCodingTaskId;
  await assert.rejects(domain.dispatch('update_memo',{id:researchRunId,body:JSON.stringify(body)},worker),
    {code:'AUTO_CODING_RESEARCH_ALREADY_LINKED'});
  await assert.rejects(research.update({id:researchRunId,stage:'ready'},worker),{code:'HUMAN_CONFIRMATION_REQUIRED'});
  assert.throws(()=>research.capture(researchRunId,draft.revision),{code:'STALE_RESEARCH_RUN'});
  const ready = await research.update({id:researchRunId,stage:'ready'},ui);
  assert.equal(ready.memoStatus,'approved');
  assert.doesNotThrow(()=>research.capture(researchRunId,ready.revision));
  assert.equal((await runner.readStatus(taskId)).reportStatus,'saved');
  assert.equal((await runner.runNext({...linked,generate:async()=>assert.fail('完成窗口不能重发')})).status,'complete');

  const uncertainReport = await research.create({title:'合成报告中断',protocol:report.protocol},ui);
  const uncertainReportTask = randomUUID();
  await assert.rejects(runner.runNext({taskId:uncertainReportTask,researchRunId:uncertainReport.id,parameters,
    generate:async()=>({invalid:'already returned'})}),{code:'AUTO_CODING_SETTLED_INVALID_RESPONSE'});
  assert.equal((await runner.readStatus(uncertainReportTask)).stage,'paused');
  const decision=({windowId})=>({windowId,candidates:[],noCandidateReason:'与研究相关，现有码本没有适用分类。',noCandidateType:'codebook-gap'});
  await runner.runNext({taskId:uncertainReportTask,researchRunId:uncertainReport.id,parameters,
    generate:async payload=>payload.windows.map(decision)});
  await runner.runNext({taskId:uncertainReportTask,researchRunId:uncertainReport.id,parameters,
    generate:async payload=>payload.windows.map(decision)});
  await assert.rejects(runner.generateLinkedReport({taskId:uncertainReportTask,researchRunId:uncertainReport.id,
    generate:async()=>{throw new Error('生成连接中断');}}),/生成连接中断/);
  domain.close();
  domain = createDomain({dataDir});
  runner = await openRunner();
  const reportStatus=await runner.readStatus(uncertainReportTask);
  assert.equal(reportStatus.reportStatus,'reconcile');
  assert.equal(reportStatus.emptyWindows.length,2);
  assert.ok(reportStatus.emptyWindows.every(window=>window.noCandidateType==='codebook-gap'&&window.noCandidateReason.includes('没有适用分类')));
  await assert.rejects(runner.generateLinkedReport({taskId:uncertainReportTask,researchRunId:uncertainReport.id,
    generate:async()=>assert.fail('未经核对的报告不能重发')}),{code:'AUTO_CODING_REPORT_RECONCILIATION_REQUIRED'});

  const interrupted = randomUUID();
  let uncertainBatchId;
  const entered = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const inflight = runner.runNext({taskId:interrupted,parameters,generate:async()=>{
    entered.resolve();
    return reply.promise;
  }});
  const expectedFailure = assert.rejects(inflight,
    error=>{
      uncertainBatchId = error.batchId;
      return error.code==='AUTO_CODING_BATCH_RECONCILIATION_REQUIRED';
    });
  await entered.promise;
  try {
    const running = await runner.readStatus(interrupted);
    assert.equal(running.stage,'running');
    assert.equal(running.coverage.running,2);
    assert.deepEqual(running.windows.map(window=>window.state),['running','running']);
    assert.equal(running.canResume,false);
  } finally {
    reply.reject(new Error('连接中断'));
    await expectedFailure;
  }
  domain.close();
  domain = createDomain({dataDir});
  runner = await openRunner();
  const afterRestart = await runner.runNext({taskId:interrupted,parameters,generate:async()=>assert.fail('无回执不能重发')});
  assert.equal(afterRestart.status,'reconcile');
  assert.deepEqual(afterRestart.unresolvedBatchIds,[uncertainBatchId]);
  const progress = await runner.readProgress(interrupted);
  assert.equal(progress.unresolvedWindowIds.length,2);
  assert.deepEqual(progress.pendingWindowIds,[]);
  const reconcile = await runner.readStatus(interrupted);
  assert.equal(reconcile.stage,'reconcile');
  assert.equal(reconcile.coverage.reconciling,2);
  assert.equal(reconcile.canResume,false);
  assert.equal(resumeView(reconcile).badge,'待对账');
  assert.equal(resumeAction(resumeView(reconcile),true).disabled,true);
  const outside = (await domain.dispatch('import_document',{name:'无关资料.txt',text:'无关。'},ui)).result;
  assert.ok(outside.id);
  assert.equal((await runner.readStatus(taskId)).stage,'windows-complete');
  const edited = domain.getDocument(sources[0].id);
  await domain.dispatch('edit_document_text',{documentId:edited.id,expectedSha256:edited.sha256,
    edits:[{start:0,end:0,text:'新段落。'}],confirmImpact:true},ui);
  const stale = await runner.readStatus(taskId);
  assert.equal(stale.stage,'stale');
  assert.equal(stale.staleReason,'sources-changed');
  assert.equal(stale.canResume,false);
  assert.match(resumeView(stale).detail,/原文已修改/);
});

test('501 material windows share one codebook and resume across page 500 without duplicate calls',async t=>{
  const previous=process.env.CYTISUS_DSH_AI_URL;
  process.env.CYTISUS_DSH_AI_URL='synthetic';
  const dataDir=await mkdtemp(join(tmpdir(),'cytisus-501-'));
  const domain=createDomain({dataDir});
  t.after(async()=>{
    if(previous===undefined)delete process.env.CYTISUS_DSH_AI_URL;
    else process.env.CYTISUS_DSH_AI_URL=previous;
    domain.close();await rm(dataDir,{recursive:true,force:true});
  });
  const workflow=await createWorkflow({dataDir,domain});
  const research=createResearchManager({domain,workflow});
  const openRunner=()=>createAutoCodingBatchRunner({domain,workflow,research,checkpoints:createAutoCodingCheckpointStore(dataDir)});
  const sources=[];
  for(let i=0;i<11;i++){
    const text=i===10?'最后一篇。':String(i)+'a'.repeat(455000);
    const {result}=await domain.dispatch('import_document',{name:'模拟'+i+'.txt',text},ui);
    sources.push({id:result.id,text});
  }
  const {result:review}=await domain.dispatch('submit_codebook_review',{title:'测试',items:[
    {key:'end',name:'末段',description:'最后一篇。'}]},worker);
  await domain.dispatch('resolve_codebook_review',{id:review.id,keep:[{key:'end'}]},ui);
  const protocol={method:'content-analysis',approach:'inductive',question:'末段在哪里？',analysisUnit:'句',sourceIds:sources.map(s=>s.id)};
  const run=await research.create({title:'跨批测试',protocol},ui);
  const linked={taskId:randomUUID(),researchRunId:run.id};
  let runner=openRunner();
  const initial=await runner.runNext({...linked,prepareOnly:true,parameters:{...protocol,sources,confirmedReviewId:review.id,window:MATERIAL_CODING}});
  assert.equal(initial.pendingWindowIds.length,501);
  const calls=new Set();
  const control={planCache:{},signal:new AbortController().signal,notify(){}};
  const generate=async({windows:[w]})=>{
    assert.ok(!calls.has(w.windowId));calls.add(w.windowId);
    return [{windowId:w.windowId,candidates:w.text==='最后一篇。'?[{codeKey:'K1',quote:w.text,cue:'最后',basis:'末段'}]:[],noCandidateReason:'背景'}];
  };
  for(let i=0;i<500;i++)await runner.resumeLinkedBatch({...linked,control,generate});
  runner=openRunner();
  const status=await runner.readStatus(linked.taskId);
  assert.equal(status.coverage.pending,1);
  const done=await runner.resumeLinkedBatch({...linked,control:{...control,planCache:{}},generate});
  assert.equal(done.status,'complete');
  assert.equal(done.suggestionIds.length,1);
  assert.equal(calls.size,501);
  assert.equal(done.completedWindowIds.length,501);
});
