import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAutoCodingBatchRunner} from '../src/server/auto-coding-batch-runner.mjs';
import {createAutoCodingCheckpointStore} from '../src/server/auto-coding-checkpoint.mjs';
import {createAutoCodingWorkbench} from '../src/server/auto-coding-workbench.mjs';
import {checkReportPart,mergeReportParts,planAutoCodingReportParts} from '../src/server/auto-coding-report-parts.mjs';
import {autoCodingMethodRules} from '../src/server/auto-coding-methods.mjs';
import {createDomain} from '../src/server/domain.mjs';
import {createResearchManager} from '../src/server/research.mjs';

const ui = {channel:'ui',actor:'合成研究者'};
const agent = {channel:'agent',actor:'合成码本提案'};
const summary = {overview:'检查合成引文。',methodDescription:'按虚构引文复核。'};

test('large reports partition every accepted citation and refuse cross-batch evidence',()=>{
  const sourceIds = Array.from({length:5},()=>randomUUID());
  const yesCodeId = randomUUID(), noCodeId = randomUUID();
  const dimensions = [{id:'channel',label:'渠道',yesCodeId,noCodeId}];
  const evidence = sourceIds.flatMap(documentId=>Array.from({length:100},(_,i)=>({
    id:randomUUID(),documentId,quote:'合'.repeat(160),codeId:i%2?yesCodeId:noCodeId,
  })));
  for (const method of ['content-analysis','framework','thematic-reflexive']) {
    const framework = method==='framework';
    const payload = {protocol:{method,sourceIds,question:'渠道？',analysisUnit:'原话',approach:'inductive'},
      evidence,codes:[{id:yesCodeId,name:'肯定'},{id:noCodeId,name:'否定'}],rules:autoCodingMethodRules(method),
      ...(framework?{dimensions}:{})};
    assert.equal(planAutoCodingReportParts({...payload,evidence:evidence.slice(0,1)}),null);
    const parts = planAutoCodingReportParts(payload);
    assert.ok(parts.length>1);
    assert.deepEqual(parts.flatMap(part=>part.evidence),evidence);
    assert.ok(parts.every(part=>Buffer.byteLength(JSON.stringify({
      action:'report',taskId:'x'.repeat(36),requestId:'x'.repeat(64),payload:part,
    }))<=16*1024));
    if (!framework) {
      const field = method==='content-analysis'?'findings':'themes';
      const make = id=>({...summary,[field]:[{title:'例',interpretation:'待复核',limitations:'仅本批',supportIds:[id],
        counterIds:[],reviewRequired:false}]});
      assert.throws(()=>checkReportPart(make(evidence.at(-1).id),parts[0]),{code:'INVALID_AUTO_CODING_REPORT_DRAFT'});
      const candidates=parts.map(part=>checkReportPart(make(part.evidence[0].id),part));
      candidates[0][field].push({...candidates[0][field][0],title:'本批第二个候选',supportIds:[parts[0].evidence[1].id]});
      const merged=mergeReportParts(candidates.map((part,index)=>checkReportPart(part,parts[index])),payload)[field];
      assert.deepEqual(merged.map(item=>item.supportIds.length),[parts.length,1]);
    } else {
      assert.ok(parts.every(part=>part.protocol.sourceIds.length===1&&part.evidence.every(e=>e.documentId===part.protocol.sourceIds[0])));
      const candidates = parts.map(part=>checkReportPart({...summary,cells:[{
        documentId:part.protocol.sourceIds[0],dimensionId:'channel',status:'yes',
        evidenceIds:[part.evidence.find(item=>item.codeId===yesCodeId).id],
      }]},part));
      assert.deepEqual(mergeReportParts(candidates,payload).cells,[],'local contrary evidence rules out a single-direction cell');
    }
  }
});

async function linkedFixture(t,method='content-analysis') {
  const dataDir=await mkdtemp(join(tmpdir(),'cytisus-report-parts-'));
  const domain=createDomain({dataDir});
  t.after(async()=>{domain.close();await rm(dataDir,{recursive:true,force:true});});
  const workflow={runMutation:(...args)=>domain.dispatch(...args)};
  const research=createResearchManager({domain,workflow});
  const text='合'.repeat(19_999);
  const {result:doc}=await domain.dispatch('import_document',{name:'合成资料.txt',text},ui);
  const {result:review}=await domain.dispatch('submit_codebook_review',{title:'合成码本',items:[
    {key:'yes',name:'肯定',description:'同案肯定。'},{key:'no',name:'否定',description:'同案否定。'},
  ]},agent);
  await domain.dispatch('resolve_codebook_review',{id:review.id,keep:[{key:'yes'},{key:'no'}]},ui);
  const question='合成资料？', analysisUnit='虚构片段';
  const run=await research.create({title:'报告分批测试',protocol:{method,question,analysisUnit,approach:'inductive',sourceIds:[doc.id]}},ui);
  const taskId=randomUUID(), researchRunId=run.id;
  const open=wrap=>{
    const checkpoints=createAutoCodingCheckpointStore(dataDir);
    return createAutoCodingBatchRunner({domain,workflow,research,checkpoints:wrap?wrap(checkpoints):checkpoints});
  };
  const runner=open();
  let progress;
  do {
    progress=await runner.runNext({taskId,researchRunId,parameters:{sources:[{id:doc.id,text}],method,question,analysisUnit,confirmedReviewId:review.id},
      generate:async({windows})=>windows.map(({windowId,text})=>({windowId,
        ...(text.length<800?{candidates:[],noCandidateReason:'该段太短。'}:{
          candidates:Array.from({length:Math.floor(text.length/800)},(_,i)=>({
            codeKey:i%2?'K2':'K1',quote:text.slice(i*800,(i+1)*800),cue:'合',start:i*800,basis:'合成依据。'})),
        }),
      }))});
  } while (progress.status==='more');
  await domain.dispatch('accept_suggestions',{ids:progress.suggestionIds},ui);
  const codes=domain.getState().codes;
  const dimensions = [{id:'channel',label:'渠道',yesCodeId:codes[0].id,noCodeId:codes[1].id}];
  return {open,research,taskId,researchRunId,dimensions,domain,workflow};
}

test('a budget rejection resumes only unfinished batches and a final save is recoverable without another model call',async t=>{
  const {open,research,taskId,researchRunId,dimensions}=await linkedFixture(t,'framework');
  const ids=[], chunks=[];
  const outcome=({evidence})=>({...summary,cells:[{documentId:evidence[0].documentId,status:'yes',dimensionId:'channel',
    evidenceIds:evidence.filter(item=>item.codeId===dimensions[0].yesCodeId).slice(0,2).map(item=>item.id)}]});
  const parameters={taskId,researchRunId,split:true};
  const initial=open();
  await assert.rejects(initial.generateLinkedReport({...parameters,dimensions,generate:async (payload,{taskId:sendTask,requestId})=>{
    assert.equal(sendTask,taskId);
    ids.push(requestId);
    chunks.push(payload.evidence[0].id);
    if (ids.length===2) throw Object.assign(new Error('额度不足'),{code:'AUTO_CODING_RESERVATION_DENIED'});
    return outcome(payload);
  }}),{code:'AUTO_CODING_RESERVATION_DENIED'});
  const waiting=await initial.readStatus(taskId);
  assert.equal(waiting.reportStatus,'rejected');
  assert.equal(waiting.reportProgress.completed,1);
  assert.ok(waiting.reportProgress.total>1);
  const partial=open(checkpoints=>({...checkpoints,advance:(pid,tid,step)=>{
    if(step.action==='finish-report-parts') throw new Error('模拟保存草稿后退出');
    return checkpoints.advance(pid,tid,step);
  }}));
  await assert.rejects(partial.generateLinkedReport({...parameters,generate:async(payload,{requestId})=>{
    assert.notEqual(payload.evidence[0].id,chunks[0]);
    if (ids.length===2) assert.equal(payload.evidence[0].id,chunks[1]);
    ids.push(requestId);
    return outcome(payload);
  }}),/模拟保存草稿后退出/);
  assert.equal(new Set(ids).size,ids.length);
  const draft=research.read(researchRunId);
  assert.equal(draft.stage,'synthesizing');
  assert.equal(draft.report.methodReview.cells[0].status,'insufficient');
  assert.equal(draft.report.unresolved.find(item=>item.id==='framework-mixed-0').evidence.length,2);
  const restarted=open();
  const recovered=await restarted.generateLinkedReport({...parameters,generate:async()=>assert.fail('不可重复发送')});
  assert.equal(recovered.revision,draft.revision);
  assert.equal((await restarted.readStatus(taskId)).reportStatus,'saved');
});

test('a part with unknown delivery survives restart and blocks all further sends',async t=>{
  const {open,taskId,researchRunId}=await linkedFixture(t);
  let requestId;
  const parameters={taskId,researchRunId,split:true};
  await assert.rejects(open().generateLinkedReport({...parameters,generate:async(_,context)=>{
    requestId=context.requestId;
    throw new Error('断开连接');
  }}),/断开连接/);
  const restarted=open();
  assert.equal((await restarted.readStatus(taskId)).reportStatus,'reconcile');
  const receipts=await restarted.readReceipts(taskId,researchRunId,async context=>{
    assert.equal(context.requestId,requestId);
    return {status:'unknown',amount:1};
  });
  assert.deepEqual(receipts,[{kind:'report',status:'unknown',amount:1}]);
  await assert.rejects(restarted.generateLinkedReport({...parameters,generate:async()=>assert.fail('未知费用不可重发')}),
    {code:'AUTO_CODING_REPORT_RECONCILIATION_REQUIRED'});
});

test('editing the draft during a request prevents dispatching the next batch against the old basis',async t=>{
  const {open,research,taskId,researchRunId,domain,workflow}=await linkedFixture(t);
  const runner=open();
  let sends=0;
  const workbench=createAutoCodingWorkbench({domain,workflow,research,autoCoding:runner,model:{
    withSession:callback=>callback({generateReport:async()=>{
    sends++;
    const current=research.read(researchRunId);
    await research.update({id:researchRunId,report:{...current.report,overview:'研究者编辑保留。'}},ui);
    return {...summary,findings:[]};
    }}),
  }});
  const request={researchRunId,expectedRevision:domain.getState().project.revision};
  await assert.rejects(workbench.execute('report',taskId,request),{code:'AUTO_CODING_CONSENT_REQUIRED'});
  assert.equal(sends,0);
  await assert.rejects(workbench.execute('report',taskId,{...request,cloudConsent:'v110-hosted-batch'}),
    {code:'STALE_AUTO_CODING_REPORT_DRAFT'});
  assert.equal(sends,1);
  assert.equal(research.read(researchRunId).report.overview,'研究者编辑保留。');
  assert.equal((await runner.readStatus(taskId)).reportProgress.completed,1);
});
