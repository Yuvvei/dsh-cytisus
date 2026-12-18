import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import test from 'node:test';
import {apply} from '../index.js';
import {startServer} from '../src/server/server.mjs';

const quote=text=>text.match(/样本\d+同意转交账号。/u)?.[0];
function modelReply(p){
  if(['read','overview','compare'].includes(p.mode)){
    return {summary:'转交须经同意。',quotes:[quote(p.text??'')].filter(Boolean)};
  }
  if(p.samples){
    const source=p.samples.find(row=>quote(row.text));
    return {items:[{key:'consent',parentKey:null,name:'转交意愿',definition:'明确同意转交。',
      inclusion:'明示同意',exclusion:'未表态',examples:[{sampleId:source.id,quote:quote(source.text),kind:'typical'}]}],gaps:[]};
  }
  return p.windows.map(({windowId,text})=>{
    const evidence=quote(text);
    return {windowId,segmented:true,candidates:evidence?
      [{codeKey:p.codes[0].key,quote:evidence,cue:'同意',basis:'明确同意转交。'}]:[],noCandidateReason:'仅有背景说明。'};
  });
}
const parse=prompt=>JSON.parse(prompt.split('\n\n---\n\n').at(-1));

test('a rejected web bridge resumes over the plugin child, pauses safely and finishes all materials',{timeout:30000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'cytisus-dsh-recovery-'));
  let old,plugin,dispose;
  const env={CYTISUS_DSH_DATA_DIR:dir,CYTISUS_DSH_DESKTOP_DIR:join(dir,'Desktop'),
    CYTISUS_DSH_AI_URL:'http://127.0.0.1:1/plugins/cytisus/ai/complete',CYTISUS_DSH_AI_TOKEN:'t'.repeat(64)};
  const prior=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  Object.assign(process.env,env);
  t.after(async()=>{
    dispose?.();
    await plugin?.stop();
    await old?.close();
    for(const [k,v] of Object.entries(prior)){
      if(v===undefined)delete process.env[k];else process.env[k]=v;
    }
    await rm(dir,{recursive:true,force:true});
  });
  let rejected=0;
  old=await startServer({dataDir:dir,aiTransport:async(_,options)=>{
    const p=parse(JSON.parse(options.body).prompt);
    if(p.material==='材料2.txt'){
      rejected++;
      return new Response('internal-body',{status:401});
    }
    return Response.json({text:JSON.stringify(modelReply(p))});
  }});
  let entry={url:old.url,token:old.runtime.uiToken};
  const send=async(path,body)=>{
    const response=await fetch(new URL(path,entry.url),{method:body?'POST':'GET',
      headers:{authorization:'Bearer '+entry.token,'content-type':'application/json','x-cytisus-dsh-session':'study'},
      ...(body?{body:JSON.stringify(body)}:{})});
    return response.json();
  };
  const call=async(path,body)=>{
    const value=await send(path,body);
    assert.ok(value.ok,path+' '+JSON.stringify(value.error));
    return value.result;
  };
  const action=async body=>({requestId:randomUUID(),expectedRevision:(await call('/api/state')).project.revision,...body});
  const sourceIds=[];
  for(let i=1;i<=2;i++){
    const payload={name:'材料'+i+'.txt',text:'样本'+i+'同意转交账号。\n'+'这里记录收集过程。'.repeat(i===1?30:1490)};
    sourceIds.push((await call('/api/action',{action:'import_document',payload})).id);
  }
  const run=await call('/api/research-runs',{title:'合成测试',isolatedCodebook:true,
    protocol:{assistant:'qualitative',studyMode:'incremental',method:'content-analysis',approach:'inductive',
      question:'哪些人允许账号转交？',analysisUnit:'完整观点',sourceIds}});
  const base='/api/research-runs/'+run.id,book=base+'/auto-codebook';
  const options={adaptiveDepth:true,targetDepth:1};
  const preview=await call(book+'/preview',{...options,expectedRevision:(await call('/api/state')).project.revision});
  const generate={...options,action:'generate',previewId:preview.id,cloudConsent:'v110-hosted-batch'};
  const failed=await send(book,await action(generate));
  assert.equal(failed.error.code,'AI_BRIDGE_AUTH');
  assert.equal(rejected,1);
  assert.equal((await call(book)).readingPartial,true);
  const receipts=(await call('/api/ai-receipts')).items;
  assert.equal(receipts.filter(r=>r.bridgeStatus===401).length,2);
  assert.doesNotMatch(JSON.stringify(receipts),/internal-body|样本|材料2|study/);
  await old.close();
  old=null;

  const reads=[],sessions=[],selection={provider:'test',model:'mock'};
  let configured=true,interrupted=false;
  const inFlight=Promise.withResolvers(),cancelled=Promise.withResolvers();
  const completedWindows=[];
  plugin=apply({
    effect:fn=>{dispose=fn();},logger:{info(){},warn(){}},
    webServer:{getOrigin:()=> 'http://127.0.0.1:1',register:()=>()=>{}},
    sessionController:{resolveAgent:async id=>{
      sessions.push(id);
      if(!configured)throw Error('untrusted session details');
      return {agent:{model:{current:()=>selection}}};
    }},
    llm:{listProviders:()=>[{id:'test'}],async *stream({messages,signal}){
      const p=parse(messages[0].content[0].text);
      if(p.mode==='read'&&!p.purpose)reads.push(p.material);
      if(p.windows&&p.mode!=='pilot') {
        if(completedWindows.length===1&&!interrupted){
          interrupted=true;
          inFlight.resolve();
          signal.addEventListener('abort',()=>cancelled.resolve(),{once:true});
          await cancelled.promise;
          return;
        }
        completedWindows.push(p.windows[0].windowId);
      }
      yield {type:'text-delta',text:JSON.stringify(modelReply(p))};
      yield {type:'finish',reason:'stop'};
    }},
  });
  entry=await plugin.start();
  const snapshot=await call('/api/ai-receipts');
  assert.equal(snapshot.bridge,'ipc');
  assert.match(snapshot.pluginVersion,/^\d+\.\d+\.\d+$/);
  const draft=await call(book,await action({...generate,resumeReading:true}));
  assert.ok(draft.pilot.count>0);
  assert.ok(reads.length>0&&reads.every(name=>name==='材料2.txt'));
  const pending=await call(book,await action({action:'submit',draftRevision:draft.draft.revision}));
  const approved=await call(book,await action({action:'resolve',reviewId:pending.reviewId,keep:[{key:'consent'}]}));
  const taskOptions=async()=>({researchRunId:run.id,expectedRevision:(await call('/api/state')).project.revision,autoContinue:true});
  configured=false;
  const started=await call('/api/auto-coding/tasks',{...await taskOptions(),reviewId:approved.reviewId});
  const task='/api/auto-coding/tasks/'+started.taskId;
  async function settled(){
    for(let i=0;i<300;i++){
      const state=await call(task+'?researchRunId='+run.id);
      if(state.stage!=='running'&&(state.stage!=='paused'||state.pauseReason))return state;
      await wait(15);
    }
    assert.fail('coding did not settle');
  }
  const paused=await settled();
  assert.equal(paused.stage,'paused');
  assert.equal(paused.failedDocuments,0);
  assert.equal(paused.canResume,true);
  assert.match(paused.pauseReason,/选择可用的模型/);
  assert.doesNotMatch(paused.pauseReason,/untrusted/);
  configured=true;
  await call(task+'/resume',await taskOptions());
  await inFlight.promise;
  await plugin.stop();
  await cancelled.promise;
  entry=await plugin.start();
  const afterRestart=await call(task+'?researchRunId='+run.id);
  assert.equal(afterRestart.stage,'paused');
  assert.equal(afterRestart.coverage.completed,1);
  assert.equal(afterRestart.unresolvedBatchCount,0);
  const stopped=(await call('/api/ai-receipts')).items.find(r=>r.phase==='coding.run');
  assert.equal(stopped.outcome,'cancelled');
  await call(task+'/resume',await taskOptions());
  const done=await settled();
  assert.equal(completedWindows.length,done.coverage.total);
  assert.equal(new Set(completedWindows).size,done.coverage.total);
  assert.equal(done.stage,'awaiting-review');
  assert.equal(done.failedDocuments,0);
  assert.equal(done.pendingSuggestionIds.length,2);
  assert.equal((await call(base+'/coding-layer')).codings.length,0);
  await call(task+'/review-all',await action({researchRunId:run.id}));
  const layer=await call(base+'/coding-layer');
  assert.deepEqual(layer.codings.map(c=>c.documentId).sort(),[...sourceIds].sort());
  assert.ok(sessions.length>4&&sessions.every(id=>id==='study'));
  const recent=(await call('/api/ai-receipts')).items;
  assert.ok(recent.some(r=>r.phase==='codebook'&&r.mode==='resume'&&r.outcome==='success'));
  assert.ok(recent.some(r=>r.phase==='model.batch'&&r.provider==='test'&&r.attempts===1));
});
