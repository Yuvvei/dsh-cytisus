import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createDomain} from '../src/server/domain.mjs';
import {createResearchManager} from '../src/server/research.mjs';
import {createWorkflow} from '../src/server/workflow.mjs';
import {createAutoCodingBatchRunner} from '../src/server/auto-coding-batch-runner.mjs';
import {createAutoCodingCheckpointStore} from '../src/server/auto-coding-checkpoint.mjs';
import {codebookProtocolHash} from '../src/server/codebook-review.mjs';
import {createAutoCodingWorkbench} from '../src/server/auto-coding-workbench.mjs';
import {createAutoCodebookWorkflow} from '../src/server/auto-codebook-workflow.mjs';
import {createAIResearchReport} from '../src/server/ai-research-report.mjs';
import {createResearchAssistantChat} from '../src/server/research-assistants/chat.mjs';

test('workbench commands dispatch only explicit, linked actions through the test adapter',async t=>{
  const dataDir = await mkdtemp(join(tmpdir(),'cytisus-auto-workbench-'));
  const domain = createDomain({dataDir});
  t.after(async()=>{domain.close();await rm(dataDir,{recursive:true,force:true});});
  const workflow = await createWorkflow({dataDir,domain});
  const research = createResearchManager({domain,workflow});
  const autoCoding = createAutoCodingBatchRunner({domain,workflow,research,checkpoints:createAutoCodingCheckpointStore(dataDir)});
  const ui = {channel:'ui',actor:'虚构研究者'};
  const sourceIds = [];
  const quote = '找到了电话。';
  for (const name of ['甲','乙']) {
    const {result} = await domain.dispatch('import_document',{name:name+'.txt',text:name+quote},ui);
    sourceIds.push(result.id);
  }
  const run = await research.create({title:'虚构框架分析',protocol:{sourceIds,method:'framework',approach:'deductive',theoryFramework:'比较不同个案的支持与限制。',
    question:'能找到电话吗？',analysisUnit:'一句话'}},ui);
  const {result:review} = await domain.dispatch('submit_codebook_review',{title:'渠道',items:[
    {key:'yes',name:'找到渠道',description:'找到了联系电话。'},{key:'no',name:'缺少渠道',description:'没有找到联系电话。'},
  ]},{...ui,autoCodebookBasis:{runId:run.id,draftId:randomUUID(),protocolHash:codebookProtocolHash(run.protocol),
    sources:sourceIds.map(id=>({id,sha256:domain.getDocument(id).sha256}))},autoCodebookSource:'existing'});
  await domain.dispatch('resolve_codebook_review',{id:review.id,keep:[{key:'yes'},{key:'no'}]},ui);
  const input = ()=>({researchRunId:run.id,expectedRevision:domain.getState().project.revision});
  const start = ()=>({...input(),reviewId:review.id});
  const disabled = createAutoCodingWorkbench({domain,research,autoCoding});
  assert.deepEqual(disabled.capabilities,{batch:false,report:false});
  await assert.rejects(disabled.execute('start',undefined,start()),{code:'AUTO_CODING_PROVIDER_UNAVAILABLE'});

  let batches=0, reports=0;
  const model = {
    generateBatch:async ({windows,segmentation})=>{
      batches++;
      const [first] = windows;
      return [{windowId:first.windowId,...(segmentation?{segmented:true}:{}),candidates:[{codeKey:'K1',quote,cue:'电话',basis:'已找到联系方式。'},{rejected:'question'}]}];
    },
    generateReport:async ({protocol,dimensions,evidence})=>{
      reports++;
      assert.equal(protocol.method,'framework');
      assert.equal(dimensions.length,1);
      assert.equal(evidence.length,2);
      return {overview:'合成汇总',methodDescription:'按维度比较',cells:evidence.map(ref=>({
        documentId:ref.documentId,dimensionId:dimensions[0].id,status:'yes',evidenceIds:[ref.id],
      }))};
    },
  };
  const workbench = createAutoCodingWorkbench({domain,research,autoCoding,workflow,model});
  await assert.rejects(workbench.execute('start',undefined,{...start(),expectedRevision:0}),{code:'REVISION_CONFLICT'});
  assert.equal(batches,0);
  const oldGateway=createAutoCodingWorkbench({domain,research,autoCoding,workflow,model:{
    withSession:run=>run({...model,capabilities:async()=>({})}),
  }});
  await assert.rejects(oldGateway.execute('start',undefined,{
    ...start(),autoContinue:true,cloudConsent:'v110-hosted-batch',
  }),{code:'AUTO_CODING_GATEWAY_NOT_UPGRADED'});
  assert.equal(batches,0);
  assert.equal(research.read(run.id).autoCodingTaskId,undefined);
  const paused = await workbench.execute('start',undefined,start());
  assert.equal(paused.stage,'paused');
  assert.equal(paused.canRedo,false);
  await assert.rejects(workbench.execute('redo',run.id,{...input(),requestId:randomUUID()}),{code:'AUTO_CODING_REDO_UNAVAILABLE'});
  await assert.rejects(workbench.execute('resume',randomUUID(),input()),{code:'AUTO_CODING_TASK_NOT_FOUND'});
  const pending = await workbench.execute('resume',run.id,input());
  assert.equal(pending.stage,'awaiting-review');
  assert.equal(pending.validationIssues,2);
  assert.deepEqual(pending.reviewWindows.map(({documentId,counts,start,sha256})=>({documentId,counts,start,hasVersion:!!sha256})),
    sourceIds.map(documentId=>({documentId,counts:{question:1},start:0,hasVersion:true})));
  await assert.rejects(workbench.execute('report',run.id,input()),{code:'AUTO_CODING_REPORT_NOT_READY'});
  const [yes,no] = ['找到渠道','缺少渠道'].map(name=>domain.getState().codes.find(code=>code.name===name).id);
  const dimension = {id:'access',label:'渠道',yesCodeId:yes,noCodeId:no};
  await assert.rejects(workbench.execute('report',run.id,{...input(),dimensions:[dimension]}),{code:'AUTO_CODING_REPORT_NOT_READY'});
  const reviewInput = {...input(),requestId:randomUUID(),ids:pending.pendingSuggestionIds,decision:'accept'};
  await assert.rejects(workbench.execute('review',run.id,{...reviewInput,ids:[randomUUID()]}),
    {code:'AUTO_CODING_REVIEW_SCOPE'});
  await assert.rejects(workbench.execute('review',run.id,{...reviewInput,ids:Array.from({length:301},()=>randomUUID())}),
    {code:'INVALID_AUTO_CODING_ACTION'});
  const reviewed = await workbench.execute('review',run.id,reviewInput);
  assert.equal(reviewed.stage,'windows-complete');
  assert.equal(reviewed.counts.accepted,2);
  const replay = await workbench.execute('review',run.id,reviewInput);
  assert.equal(replay.revision,reviewed.revision);
  await assert.rejects(workbench.execute('report',run.id,{...input(),dimensions:[{...dimension,yesCodeId:randomUUID()}]}),
    {code:'INVALID_AUTO_CODING_REPORT_DRAFT'});
  assert.equal(reports,0);
  const saved = await workbench.execute('report',run.id,{...input(),dimensions:[dimension]});
  assert.equal(saved.reportStatus,'saved');
  assert.equal(research.read(run.id).stage,'synthesizing');
  assert.deepEqual(research.read(run.id).report.methodReview.cells.map(cell=>cell.status),['yes','yes']);
  assert.equal(batches,2);
  assert.equal(reports,1);
  const original=research.read(run.id);
  const oldCodings=domain.getState().codings;
  const other=await research.create({title:'另一研究任务',protocol:original.protocol},ui);
  await assert.rejects(workbench.execute('start',undefined,{...start(),researchRunId:other.id}),
    {code:'AUTO_CODING_CODEBOOK_SCOPE'});
  const redo={...input(),requestId:randomUUID()};
  assert.equal((await workbench.status(run.id,run.id)).canRedo,false);
  await assert.rejects(workbench.execute('redo',run.id,redo),{code:'AUTO_CODING_REDO_UNAVAILABLE'});
  assert.equal(batches,2);
  assert.equal(research.read(other.id).autoCodingTaskId,undefined);
  assert.deepEqual(research.read(run.id).report,original.report);
  assert.deepEqual(domain.getState().codings,oldCodings);
  await workbench.close();

});

test('workbench starts AI on a reviewed scope and keeps drafts, coding approval and report steps explicit',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'cytisus-user-led-workbench-'));
  const domain=createDomain({dataDir});
  const workflow=await createWorkflow({dataDir,domain});
  const research=createResearchManager({domain,workflow});
  const autoCoding=createAutoCodingBatchRunner({domain,workflow,research,checkpoints:createAutoCodingCheckpointStore(dataDir)});
  const quote='我找到了电话。';
  const model={
    async generateCodebook({samples,targetDepth},{assistant}){
      assert.equal(assistant,'literature');
      assert.equal(targetDepth,2);
      assert.equal(samples.length,6);
      return {items:[{key:'contact',parentKey:null,name:'接通',definition:'成功联系',inclusion:'找到电话',exclusion:'未联系',examples:[{sampleId:samples[0].id,quote,kind:'typical'}]}],gaps:[]};
    },
    async generateBatch({windows}){
      return windows.map(({windowId})=>({windowId,candidates:[{codeKey:'K1',quote,cue:'电话',basis:'报告了联系方式。'}]}));
    },
    async generateAIReport({evidence}){
      assert.equal(evidence.length,6);
      return {overview:'合成报告',findings:[{title:'找到联系方式',interpretation:'所选资料提到了电话。',supportIds:[evidence[0].id]}]};
    },
  };
  const codebook=createAutoCodebookWorkflow({dataDir,domain,research,workflow,model});
  const workbench=createAutoCodingWorkbench({domain,research,autoCoding,workflow,model});
  const report=createAIResearchReport({dataDir,domain,research,autoCoding,model});
  t.after(async()=>{await workbench.close();await report.close();domain.close();await rm(dataDir,{recursive:true,force:true});});
  const ui={channel:'ui',actor:'合成研究者'};
  const sourceIds=[];
  for(let i=0;i<6;i++){
    const {result}=await domain.dispatch('import_document',{name:'合成资料 '+i,text:quote},ui);
    sourceIds.push(result.id);
  }
  const run=await research.create({title:'合成综述',isolatedCodebook:true,protocol:{assistant:'literature',sourceIds,
    method:'content-analysis',approach:'inductive',question:'如何联系？',analysisUnit:'一句话'}},ui);
  const version=()=>({expectedRevision:domain.getState().project.revision});
  const next=(action,fields)=>codebook.execute(run.id,{...version(),action,requestId:randomUUID(),...fields});
  const sample=await codebook.preview(run.id,{...version(),targetDepth:2});
  const full=await codebook.preview(run.id,{...version(),targetDepth:2,adaptiveDepth:true});
  assert.equal(sample.sources.length,6);
  assert.deepEqual(full.sources.map(source=>source.documentId),sourceIds);
  const generate={adaptiveDepth:true,targetDepth:2,cloudConsent:'v110-hosted-batch'};
  await assert.rejects(next('generate',{...generate,previewId:sample.id}),{code:'STALE_AUTO_CODING_PLAN'});
  const draft=await next('generate',{...generate,previewId:full.id});
  assert.equal(draft.stage,'draft');
  assert.deepEqual(domain.getState(run.id).codes,[]);
  const pending=await next('submit',{draftRevision:draft.draft.revision});
  assert.equal(pending.stage,'pending');
  const approved=await next('resolve',{reviewId:pending.reviewId,keep:[{key:'contact'}]});
  assert.equal(approved.stage,'approved');
  const input=()=>({researchRunId:run.id,...version()});
  let coding=await workbench.execute('start',undefined,{...input(),reviewId:approved.reviewId,autoContinue:true});
  const taskId=coding.taskId;
  for(let attempt=0;coding.stage==='running'&&attempt<100;attempt++){
    await new Promise(resolve=>setTimeout(resolve,10));
    coding=await workbench.status(taskId,run.id);
  }
  assert.equal(coding.stage,'awaiting-review',coding.pauseReason);
  assert.equal(domain.getState(run.id).codings.length,0);
  const chat=createResearchAssistantChat({domain,research,readCodebookStatus:codebook.status,readCodingStatus:workbench.status,
    model:{explainWorkflow:async()=>({message:'请在「待确认 → 具体编码」核对并处理建议。'})},requireResearchAvailable(){}});
  const beforeChat=domain.getState(run.id);
  for(const assistant of ['qualitative','literature']){
    const ask=message=>chat({message,assistant,activeResearchRunId:run.id});
    assert.match((await ask('把这条作为建议')).message,/在右侧/);
    assert.match((await ask('帮我把全部编码采纳了')).message,/核对并处理建议/);
    assert.match((await ask('暂停编码')).message,/使用暂停或继续按钮/);
  }
  const afterChat=domain.getState(run.id);
  assert.equal(afterChat.project.revision,beforeChat.project.revision);
  assert.deepEqual(afterChat.codings,beforeChat.codings);
  assert.deepEqual(afterChat.suggestions,beforeChat.suggestions);
  const reviewed=await workbench.execute('review-all',taskId,{...input(),requestId:randomUUID()});
  assert.equal(reviewed.stage,'windows-complete');
  assert.equal(domain.getState(run.id).codings.length,6);
  const generated=await report.generate(run.id,{...version(),requestId:randomUUID(),cloudConsent:'v110-hosted-batch'});
  assert.equal(generated.draft.report.findings[0].evidence[0].quote,quote);
  assert.notEqual(research.read(run.id).stage,'ready');

  const approval=await workflow.request({title:'来自 DSH 主对话的原有申请',...version(),
    requestId:randomUUID(),operations:[{action:'rename_project',payload:{name:'已确认的新名称'}}]});
  const id=approval.approval.id;
  await workflow.approve(id,version().expectedRevision);
  await workflow.execute(id);
  assert.equal(domain.getState().project.name,'已确认的新名称');
});
