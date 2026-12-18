import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {createAutoCodingWorkbench} from '../src/server/auto-coding-workbench.mjs';
import {preflightMaterials} from '../src/server/auto-coding-scope.mjs';

const document=()=>({id:randomUUID(),name:'synthetic',text:'A'.repeat(10001)});
function fixture(documents,inspectMaterial,recover=false) {
  const id=randomUUID(),reviewId=randomUUID();
  const run={id,isolatedCodebook:true,protocol:{
    method:'content-analysis',assistant:'qualitative',sourceIds:documents.map(doc=>doc.id),
  }};
  if(recover)run.autoCodingTaskId=randomUUID();
  const state={project:{id:randomUUID(),revision:1},documents,
    codebookReview:{id:reviewId,status:'approved',researchBasis:{runId:id}}};
  const work=createAutoCodingWorkbench({
    domain:{getState:()=>state,getDocument:key=>documents.find(doc=>doc.id===key)},
    research:{read:()=>run},
    autoCoding:{readStatus:async()=>null,runNext:()=>assert.fail('unexpected batch')},
    model:{generateBatch(){},inspectMaterial},
  });
  const launch=signal=>work.execute(recover?'recover':'start',run.autoCodingTaskId,{
    researchRunId:id,expectedRevision:1,...(recover?{}:{reviewId,autoContinue:true}),
  },signal);
  return {work,launch};
}

test('start reserves the research run during pre-read, close cancels and drains it',async()=>{
  const gate=Promise.withResolvers(),started=Promise.withResolvers();
  let inspections=0,closed=false;
  const {work,launch}=fixture([document()],async(_,options)=>{
    inspections++;
    started.resolve(options.signal);
    await gate.promise;
    return {summary:'synthetic'};
  });
  const first=assert.rejects(launch(),{code:'AI_CANCELLED'});
  const signal=await started.promise;
  await assert.rejects(launch(),{code:'AUTO_CODING_TASK_RUNNING'});
  assert.equal(inspections,1);
  const stop=work.close().then(()=>{closed=true;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(signal.aborted,true);
  assert.equal(closed,false);
  gate.resolve();
  await Promise.all([first,stop]);
  await assert.rejects(launch(),{code:'AUTO_CODING_TASK_RUNNING'});
});

test('pre-read failure and client cancellation release the reservation',async()=>{
  const controller=new AbortController();
  let calls=0;
  const {launch,work}=fixture([document()],async(_,options)=>{
    calls++;
    if(calls===1) throw new Error('temporary');
    controller.abort();
    options.signal.throwIfAborted();
  });
  await assert.rejects(launch(),/temporary/);
  await assert.rejects(launch(controller.signal),{name:'AbortError'});
  assert.equal(calls,2);
  await work.close();
});

test('DSH accepts 501 windows on start and recovery without changing the source limit',async t=>{
  const previous=process.env.CYTISUS_DSH_AI_URL;
  process.env.CYTISUS_DSH_AI_URL='synthetic';
  t.after(()=>{
    if(previous===undefined)delete process.env.CYTISUS_DSH_AI_URL;
    else process.env.CYTISUS_DSH_AI_URL=previous;
  });
  const documents=Array.from({length:250},document);
  assert.equal(preflightMaterials(documents),500);
  documents.push({...document(),text:'A'});
  assert.equal(preflightMaterials(documents),501);
  assert.throws(()=>preflightMaterials([...documents,...documents]),{code:'AUTO_CODING_SOURCE_COUNT'});
  for(const recover of [false,true]){
    const {launch,work}=fixture(documents,()=>{throw Error('pre-read reached');},recover);
    await assert.rejects(launch(),/pre-read reached/);
    await work.close();
  }
});

test('unconfirmed batches show progress and keep resubmission disabled',async()=>{
  const {resumeView}=await import('../src/ui/resume-status.mjs');
  const view=resumeView({stage:'reconcile',canResume:true,unresolvedBatchCount:1,
    windows:[{state:'done'},{state:'reconciling'},{state:'pending'}]});
  assert.equal(view.canResume,false);
  assert.equal(view.action.disabled,true);
  assert.match(view.detail,/已完成 1 个窗口/);
  assert.match(view.detail,/重复计费/);
});
