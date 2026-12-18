import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAIResearchReport} from '../src/server/ai-research-report.mjs';

test('pause waits for the active batch, reopens at the last saved batch, and removes temporary data',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'cytisus-report-resume-'));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const code={id:randomUUID(),name:'线索'};
  const documents=Array.from({length:5},(_,i)=>{
    const text=String(i)+'合'.repeat(6500);
    return {id:randomUUID(),name:'合成资料 '+i,text,sha256:createHash('sha256').update(text).digest('hex')};
  });
  const state={project:{id:randomUUID(),revision:1},documents,codes:[code],
    codings:documents.map(({id,text})=>({documentId:id,codeId:code.id,start:0,end:text.length,text}))};
  const run={id:randomUUID(),completion:{reviewedDocuments:5},reading:[],report:{overview:'已保存的参考'},
    protocol:{sourceIds:documents.map(doc=>doc.id),method:'content-analysis',question:'合成问题？',approach:'inductive',analysisUnit:'段落'}};
  const entered=Promise.withResolvers();
  const stopping=Promise.withResolvers();
  const exit=Promise.withResolvers();
  let interrupted=false;
  const parts=[];
  const model={async generateAIReport(payload,{signal}){
    if(payload.phase==='part'){
      parts.push(payload.evidence[0].id);
      if(parts.length===3&&!interrupted){
        interrupted=true;
        entered.resolve();
        await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
        stopping.resolve();
        await exit.promise;
        signal.throwIfAborted();
      }
    }
    const id=(payload.evidence??payload.catalogue)[0].id;
    return {overview:'合成结果',findings:[{title:'合成发现',interpretation:'合成证据',supportIds:[id]}]};
  }};
  const open=()=>createAIResearchReport({dataDir,domain:{getState:()=>state,getDocument:id=>documents.find(doc=>doc.id===id)},
    research:{read:()=>run},model});
  const request=()=>({expectedRevision:state.project.revision,requestId:randomUUID()});
  const first=open();
  const running=first.generate(run.id,{...request(),reference:'本次参考'});
  const cancelled=assert.rejects(running,{code:'AI_CANCELLED'});
  await entered.promise;
  const {progress}=await first.get(run.id);
  assert.equal(progress.done,3);
  assert.equal(progress.total,8);
  assert.match(progress.label,/分析编码证据/);
  const pause=first.pause(run.id);
  await stopping.promise;
  assert.equal((await first.get(run.id)).pausing,true);
  assert.throws(()=>first.generate(run.id,request()),{code:'AI_REPORT_RUNNING'});
  exit.resolve();
  assert.equal((await pause).paused,true);
  await cancelled;
  await first.close();
  const reopened=open();
  assert.equal((await reopened.get(run.id)).paused,true);
  assert.equal((await reopened.get(run.id)).progress.done,3);
  await assert.rejects(reopened.generate(run.id,{...request(),reference:'改过的参考'},undefined,true),{code:'AI_REPORT_INPUT_CHANGED'});
  run.report.overview='改过的已保存参考';
  assert.equal((await reopened.get(run.id)).resumeStale,true);
  run.report.overview='已保存的参考';
  const completed=await reopened.generate(run.id,request(),undefined,true);
  assert.equal(completed.running,false);
  assert.equal(completed.paused,false);
  assert.deepEqual(parts,['E1','E2','E3','E3','E4','E5']);
  const directory=join(dataDir,'ai-research-reports');
  const [file]=await readdir(directory);
  const stored=JSON.parse(await readFile(join(directory,file),'utf8'));
  assert.deepEqual(Object.keys(stored),['report','lastRequestId']);
  assert.equal(stored.report.id,completed.draft.id);
});
