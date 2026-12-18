import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,rename,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDomain} from '../src/server/domain.mjs';
import {createWorkflow} from '../src/server/workflow.mjs';

async function fixture(t) {
  const dataDir=await mkdtemp(join(tmpdir(),'approval-failure-'));
  const domain=createDomain({dataDir});
  t.after(async()=>{domain.close();await rm(dataDir,{recursive:true,force:true});});
  const open=()=>createWorkflow({dataDir,domain});
  const workflow=await open();
  const {approval}=await workflow.request({operations:[{action:'rename_project',payload:{name:'合成项目'}}]});
  const folder=join(dataDir,'workflow'), file=join(folder,'approvals.json');
  async function failWrite(kind,operation) {
    const target=kind==='write'?folder:file;
    await rename(target,target+'.old');
    if(kind==='rename')await mkdir(target);
    try {await assert.rejects(operation,error=>['ENOENT','EISDIR','ENOTDIR','EPERM'].includes(error.code));}
    finally {
      if(kind==='rename')await rm(target,{recursive:true});
      await rename(target+'.old',target);
    }
    assert.deepEqual(await readdir(folder),['approvals.json']);
  }
  return {open,workflow,domain,approval,failWrite};
}

for(const kind of ['write','rename'])test('approval and rejection publish only after '+kind+' succeeds',async t=>{
  const {open,workflow,approval:{id,revision},failWrite}=await fixture(t);
  await failWrite(kind,()=>workflow.approve(id,revision));
  assert.equal(workflow.getApproval(id).status,'pending');
  assert.equal((await open()).getApproval(id).status,'pending');
  await assert.rejects(workflow.execute(id),{code:'APPROVAL_REQUIRED'});
  await workflow.approve(id,revision);
  await failWrite(kind,()=>workflow.reject(id));
  assert.equal(workflow.getApproval(id).status,'approved');
  assert.equal((await open()).getApproval(id).status,'approved');
  await workflow.reject(id);
  assert.equal((await open()).getApproval(id).status,'rejected');
});

test('committed operation survives an interrupted receipt without executing twice',async t=>{
  const {open,workflow,domain,approval:{id,revision},failWrite}=await fixture(t);
  await workflow.approve(id,revision);
  await failWrite('rename',()=>workflow.execute(id));
  assert.equal(domain.getState().project.name,'合成项目');
  assert.notEqual(workflow.getApproval(id).status,'failed');
  const next=await open();
  assert.equal((await next.execute(id)).replayed,true);
  assert.equal(next.getApproval(id).status,'executed');
  assert.equal(domain.getState().project.revision,revision+1);
});

test('approval listing reads project metadata once and does not expose mutable records',async t=>{
  const {domain,workflow}=await fixture(t);
  await workflow.request({operations:[{action:'rename_project',payload:{name:'另一项目'}}]});
  const project=domain.getProject();
  project.name='不应修改内部状态';
  assert.notEqual(domain.getProject().name,project.name);
  const meta=t.mock.method(domain,'getProject');
  const snapshot=t.mock.method(domain,'getState');
  const list=workflow.list();
  assert.equal(list.length,2);
  assert.equal(meta.mock.callCount(),1);
  assert.equal(snapshot.mock.callCount(),0);
  list[0].status='approved';
  assert.equal(workflow.getApproval(list[0].id).status,'pending');
});
