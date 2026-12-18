import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {startServer} from '../src/server/server.mjs';
import {createWorkflow} from '../src/server/workflow.mjs';

test('closing freezes both channels, cancellation resumes work, and finish starts an empty session after restart',async t=>{
  const dir=await mkdtemp(resolve(tmpdir(),'cytisus-session-')),uiDir=resolve(dir,'ui');
  await mkdir(uiDir);await writeFile(resolve(uiDir,'index.html'),'test');
  let backend=await startServer({dataDir:dir,uiDir});
  t.after(async()=>{await backend.close();await rm(dir,{recursive:true,force:true});});
  const api=async(path,body={},channel='ui')=>{
    const response=await fetch(backend.url.slice(0,-1)+path,{method:'POST',headers:{Authorization:`Bearer ${channel==='ui'?backend.runtime.uiToken:backend.runtime.agentToken}`,'Content-Type':'application/json'},body:JSON.stringify(body)});
    return {status:response.status,...await response.json()};
  };
  const a=randomUUID(),b=randomUUID(),c=randomUUID(),late=randomUUID();
  assert.equal((await api('/api/session/cancel',{sessionId:late})).status,200);
  assert.equal((await api('/api/session/prepare',{sessionId:late})).error.code,'SESSION_CANCELLED');
  assert.equal((await api('/api/session/prepare',{sessionId:a})).result.dirty,false);
  assert.equal((await api('/api/session/cancel',{sessionId:a})).status,200);
  await api('/api/agent-action',{action:'create_code',payload:{name:'DSH 编码'},requestId:'old-request'},'agent');
  const frozen=(await api('/api/session/prepare',{sessionId:b})).result;
  assert.equal(frozen.dirty,true);
  const blocked=await api('/api/agent-action',{action:'create_code',payload:{name:'关闭期间'}},'agent');
  assert.equal(blocked.status,409);assert.equal(blocked.error.code,'SESSION_CLOSING');
  assert.equal((await api('/api/approvals',{operations:[{action:'delete_code',payload:{id:'x'}}]},'agent')).error.code,'SESSION_CLOSING');
  assert.equal((await api('/api/session/cancel',{sessionId:b})).status,200);
  assert.equal((await api('/api/agent-action',{action:'create_code',payload:{name:'恢复写入'}},'agent')).status,200);
  assert.equal((await api('/api/session/saved',frozen)).status,400);
  assert.equal((await api('/api/session/saved',{projectId:frozen.projectId,revision:frozen.revision})).error.code,'REVISION_CONFLICT');
  const current=(await api('/api/session/prepare',{sessionId:c})).result;
  assert.equal((await api('/api/session/saved',{projectId:current.projectId,revision:current.revision})).result.dirty,false);
  const finished=await api('/api/session/finish',{sessionId:c});
  assert.equal(finished.status,200);assert.equal(finished.result.dirty,false);
  await backend.close();backend=await startServer({dataDir:dir,uiDir});
  assert.equal(backend.domain.getState().codes.length,0);
  assert.equal(backend.domain.getUndoInfo().available,false);
  const retry=await api('/api/agent-action',{action:'create_code',payload:{name:'DSH 编码'},requestId:'old-request'},'agent');
  assert.equal(retry.error.code,'SESSION_EXPIRED');assert.equal(backend.domain.getState().codes.length,0);
  assert.equal((await api('/api/session/prepare',{sessionId:randomUUID()})).result.dirty,false);
});

test('an interrupted session preserves old work; explicit UI import is clean until changed',async t=>{
  const dir=await mkdtemp(resolve(tmpdir(),'cytisus-recover-')),uiDir=resolve(dir,'ui');
  await mkdir(uiDir);await writeFile(resolve(uiDir,'index.html'),'test');
  let backend=await startServer({dataDir:dir,uiDir});
  t.after(async()=>{await backend.close();await rm(dir,{recursive:true,force:true});});
  await backend.workflow.runMutation('create_code',{name:'保留'},{channel:'agent',actor:'Agent'});
  const a=randomUUID();await backend.workflow.prepareSession(a);
  await backend.close();backend=await startServer({dataDir:dir,uiDir});
  assert.equal(backend.domain.getState().codes[0].name,'保留');
  const b=randomUUID();assert.equal((await backend.workflow.prepareSession(b)).dirty,true);
  await backend.workflow.cancelSession(b);
  const project=backend.domain.exportProject();
  await backend.workflow.runMutation('import_project',{project},{channel:'ui',actor:'用户'});
  const c=randomUUID();assert.equal((await backend.workflow.prepareSession(c)).dirty,false);
  await backend.workflow.cancelSession(c);
  await backend.workflow.runMutation('create_code',{name:'改变'},{channel:'agent',actor:'Agent'});
  const d=randomUUID();assert.equal((await backend.workflow.prepareSession(d)).dirty,true);
  await backend.workflow.cancelSession(d);
  await backend.workflow.runMutation('new_project',{name:'有名字的研究'},{channel:'ui',actor:'用户'});
  const e=randomUUID();assert.equal((await backend.workflow.prepareSession(e)).dirty,true);
  const result=await backend.workflow.finishSession(e);
  assert.deepEqual(await backend.workflow.finishSession(e),result);
  await assert.rejects(backend.workflow.runMutation('create_code',{name:'被拒绝'},{channel:'agent',actor:'Agent'}),{code:'SESSION_CLOSING'});
});

test('prepare waits for an already queued DSH mutation and rejects later work',async t=>{
  const dir=await mkdtemp(resolve(tmpdir(),'cytisus-queue-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const state={project:{id:'project',name:'未命名项目',revision:0},documents:[],codes:[],codings:[],suggestions:[],cases:[],memos:[],activity:[]};
  let release;const barrier=new Promise(resolve=>{release=resolve;});
  let entered;const started=new Promise(resolve=>{entered=resolve;});
  const domain={
    getState:()=>structuredClone(state),
    getProject:()=>structuredClone(state.project),
    async dispatch(){
      entered();
      await barrier;
      state.project.revision++;
      state.codes.push({name:'完成'});
      return {state:structuredClone(state),result:{}};
    },
  };
  const workflow=await createWorkflow({dataDir:dir,domain});
  const prior=workflow.runMutation('create_code',{name:'完成'},{channel:'agent',actor:'Agent'});
  await started;
  const id=randomUUID(),prepare=workflow.prepareSession(id);
  const later=workflow.runMutation('create_code',{name:'不应执行'},{channel:'agent',actor:'Agent'});
  release();await prior;
  const snapshot=await prepare;assert.equal(snapshot.revision,1);assert.equal(snapshot.dirty,true);
  await assert.rejects(later,{code:'SESSION_CLOSING'});
  assert.equal(state.codes.length,1);
});

test('independent layer writes obey session freeze and resume after cancellation',async t=>{
  const dataDir=await mkdtemp(resolve(tmpdir(),'task-session-'));
  const app=await startServer({dataDir});
  t.after(async()=>{await app.close();await rm(dataDir,{recursive:true,force:true});});
  const ui={channel:'ui',actor:'测试'};
  const {result:doc}=await app.workflow.runMutation('import_document',{name:'合成.txt',text:'合成'},ui);
  const run=await app.research.create({title:'合成任务',isolatedCodebook:true,
    protocol:{question:'问题',method:'content-analysis',approach:'inductive',analysisUnit:'句',sourceIds:[doc.id]}},ui);
  const expectedRevision=app.domain.getState().project.revision;
  const write=async token=>fetch(app.url+'api/research-runs/'+run.id+'/coding-layer',{
    method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    body:JSON.stringify({action:'create_code',payload:{name:'人工新增'},expectedRevision})});
  const id=randomUUID();
  await app.workflow.prepareSession(id);
  assert.equal((await (await write(app.runtime.uiToken)).json()).error.code,'SESSION_CLOSING');
  assert.equal(app.domain.getState(run.id).codes.length,0);
  await app.workflow.cancelSession(id);
  assert.equal((await write(app.runtime.agentToken)).status,403);
  assert.equal((await write(app.runtime.uiToken)).status,200);
  assert.ok(app.domain.validateProject(app.domain.exportProject()));
});

test('workbench exports require a destination and agent requests cannot choose paths',async t=>{
  const dataDir=await mkdtemp(resolve(tmpdir(),'cytisus-destination-'));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const app=await startServer({dataDir,uiDir:dataDir});
  t.after(()=>app.close());
  const exportPackage=async(token,packageScope,outputDirectory)=>{
    const response=await fetch(new URL('/api/toolkits/export',app.url),{
      method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:JSON.stringify({runId:randomUUID(),expectedRevision:0,packageScope,outputDirectory})
    });
    return (await response.json()).error.code;
  };
  for(const scope of ['reader','research']){
    for(const path of [undefined,'','   ']){
      assert.equal(await exportPackage(app.runtime.uiToken,scope,path),'INVALID_TOOLKIT_DIRECTORY');
    }
    assert.equal(await exportPackage(app.runtime.agentToken,scope,dataDir),'FORBIDDEN_CHANNEL');
  }
});
