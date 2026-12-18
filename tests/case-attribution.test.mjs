import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDomain,fingerprint} from '../src/server/domain.mjs';
import {createWorkflow} from '../src/server/workflow.mjs';

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(),'cytisus-retired-matrix-'));
  const domain = createDomain({dataDir});
  t.after(async()=>{domain.close();await rm(dataDir,{recursive:true,force:true});});
  const act = async(action,payload)=>(await domain.dispatch(action,payload,{channel:'ui'})).result;
  const document = await act('import_document',{name:'访谈.txt',text:'甲：同意😀。'});
  const person = await act('create_case',{name:'甲',sourceIds:[document.id]});
  const code = await act('create_code',{name:'态度'});
  const citation = {documentId:document.id,start:2,end:6,quote:'同意😀',sha256:document.sha256};
  return {dataDir,domain,act,document,person,code,citation};
}

test('archived matrices are hidden from active state, round trip through edits and undo, and cannot block current coding',async t=>{
  const {domain,act,person,code,citation}=await fixture(t);
  const saved=domain.exportProject();
  const createdAt=new Date().toISOString();
  const archived=[{id:randomUUID(),name:'历史矩阵',caseIds:[person.id],codeIds:[code.id],scope:'direct',createdAt,
    cells:[{caseId:person.id,codeId:code.id,summary:'记录同意',counterpoint:'',status:'approved',actor:'研究者',
      citations:[citation],inputHash:'0'.repeat(64),updatedAt:createdAt}]}];
  saved.frameworkMatrices=archived;
  await act('import_project',{project:saved});
  assert.ok(!Object.hasOwn(domain.getState(),'frameworkMatrices'));
  const disposable=domain.exportProject();
  disposable.frameworkMatrices[0].name='调用方不应修改工作区';
  await act('delete_code',{id:code.id,confirmName:code.name,strategy:'cascade'});
  assert.equal(domain.getState().codes.length,0);
  const after=domain.exportProject();
  assert.deepEqual(after.frameworkMatrices,archived);
  assert.ok(domain.validateProject(after),'archived references never constrain current codes');
  await act('undo',{});
  assert.equal(domain.getState().codes.length,1);
  assert.deepEqual(domain.exportProject().frameworkMatrices,archived);
  await assert.rejects(act('create_framework_matrix',{}),{code:'UNKNOWN_ACTION'});
});

test('legacy project files with retired attribution fields open cleanly, never round-trip, and still reject unknown fields',async t=>{
  const {domain,act,document,person,code}=await fixture(t);
  const portable=domain.exportProject();
  assert.ok(!Object.hasOwn(portable,'caseReferences'));
  assert.ok(!Object.hasOwn(portable,'caseReferenceReviews'));
  assert.deepEqual(portable.cases.map(item=>({id:item.id,name:item.name,sourceIds:item.sourceIds})),
    [{id:person.id,name:'甲',sourceIds:[document.id]}]);
  const legacy=structuredClone(portable);
  legacy.caseReferences=[{id:randomUUID(),caseId:person.id,documentId:document.id,start:2,end:6,quote:'伪造的旧归属',sha256:'f'.repeat(64),
    previousEvidence:{quote:'过期证据'}}];
  legacy.caseReferenceReviews=[{id:randomUUID(),caseId:person.id,documentId:document.id,start:2,end:6,quote:'过期证据'}];
  assert.ok(domain.validateProject(legacy));
  await act('import_project',{project:legacy});
  const state=domain.getState();
  assert.ok(!Object.hasOwn(state,'caseReferences'));
  assert.ok(!Object.hasOwn(state,'caseReferenceReviews'));
  assert.ok(!Object.hasOwn(domain.exportProject(),'caseReferences'));
  assert.equal(state.cases.length,1);
  assert.deepEqual(state.cases[0].sourceIds,[document.id]);
  assert.equal(state.cases[0].name,'甲');
  const reviewsOnly=structuredClone(portable);
  reviewsOnly.caseReferenceReviews=[];
  await act('import_project',{project:reviewsOnly});
  assert.ok(!Object.hasOwn(domain.getState(),'caseReferenceReviews'));
  assert.equal(domain.getState().cases.length,1);
  const unknown=structuredClone(portable);
  unknown.caseAttributionReport={};
  assert.throws(()=>domain.validateProject(unknown),{code:'INVALID_PORTABLE_PROJECT'});
  await assert.rejects(act('import_project',{project:unknown}),{code:'INVALID_PORTABLE_PROJECT'});
  assert.equal(domain.getState().cases.length,1);
});

test('a local store carrying retired attribution collections opens cleanly and drops them on the next save',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'cytisus-legacy-store-'));
  let domain;
  t.after(async()=>{try{domain?.close();}catch{} await rm(dataDir,{recursive:true,force:true});});
  domain=createDomain({dataDir});
  const act=async(action,payload)=>(await domain.dispatch(action,payload,{channel:'ui'})).result;
  const document=await act('import_document',{name:'访谈.txt',text:'甲：同意😀。'});
  const person=await act('create_case',{name:'甲',sourceIds:[document.id]});
  domain.close();
  const db=new DatabaseSync(join(dataDir,'studio.sqlite'));
  try{
    const stored=JSON.parse(db.prepare('SELECT value FROM app_state WHERE id=1').get().value);
    stored.caseReferences=[{id:randomUUID(),caseId:person.id,documentId:document.id,start:2,end:6,quote:'同意😀',sha256:document.sha256,previousEvidence:{quote:'旧证据'}}];
    stored.caseReferenceReviews=[{id:randomUUID(),caseId:person.id,documentId:document.id,start:2,end:6,quote:'过期证据'}];
    db.prepare('UPDATE app_state SET value=? WHERE id=1').run(JSON.stringify(stored));
  } finally { db.close(); }
  domain=createDomain({dataDir});
  const reopened=domain.getState();
  assert.ok(!Object.hasOwn(reopened,'caseReferences'));
  assert.ok(!Object.hasOwn(reopened,'caseReferenceReviews'));
  assert.equal(reopened.cases.length,1);
  assert.deepEqual(reopened.cases[0].sourceIds,[document.id]);
  await domain.dispatch('rename_project',{name:'清理后的项目'},{channel:'ui'});
  domain.close();
  const check=new DatabaseSync(join(dataDir,'studio.sqlite'));
  try{
    const raw=JSON.parse(check.prepare('SELECT value FROM app_state WHERE id=1').get().value);
    assert.ok(!Object.hasOwn(raw,'caseReferences'));
    assert.ok(!Object.hasOwn(raw,'caseReferenceReviews'));
    assert.equal(raw.project.name,'清理后的项目');
    assert.equal(raw.cases.length,1);
  } finally { check.close(); }
  domain=null;
});

test('retired attribution actions are unknown to UI, previews and new approvals',async t=>{
  const {dataDir,domain,person,citation}=await fixture(t);
  const payload={caseId:person.id,...citation};
  const before=domain.getState();
  await assert.rejects(domain.dispatch('assign_case_range',payload,{channel:'ui'}),{code:'UNKNOWN_ACTION'});
  await assert.rejects(domain.dispatch('remove_case_range',{id:randomUUID()},{channel:'ui'}),{code:'UNKNOWN_ACTION'});
  await assert.rejects(domain.previewActions([{action:'assign_case_range',payload}]),{code:'UNKNOWN_ACTION'});
  await assert.rejects(domain.previewActions([{action:'remove_case_range',payload:{id:randomUUID()}}]),{code:'UNKNOWN_ACTION'});
  const flow=await createWorkflow({dataDir,domain});
  await assert.rejects(flow.request({operations:[{action:'assign_case_range',payload}]}),{code:'INVALID_ACTION'});
  await assert.rejects(flow.request({operations:[{action:'remove_case_range',payload:{id:randomUUID()}}]}),{code:'INVALID_ACTION'});
  await assert.rejects(flow.request({operations:[{action:'rename_project',payload:{name:'不应生效'}},{action:'assign_case_range',payload}]}),{code:'INVALID_ACTION'});
  assert.equal(domain.getState().project.revision,before.project.revision);
  assert.equal(domain.getState().project.name,before.project.name);
  assert.deepEqual(domain.getState().cases.map(item=>item.id),[person.id]);
});

test('an approved attribution request cannot write and is marked failed',async t=>{
  const {dataDir,domain,person,citation}=await fixture(t);
  const {id:projectId,revision}=domain.getState().project;
  const id=randomUUID();
  const operations=[{action:'assign_case_range',payload:{caseId:person.id,...citation}}];
  await mkdir(join(dataDir,'workflow'),{mode:0o700});
  await writeFile(join(dataDir,'workflow','approvals.json'),JSON.stringify([{
    id,projectId,revision,status:'approved',title:'历史归属申请',expiresAt:new Date(Date.now()+60_000).toISOString(),
    operations,operationsSha256:fingerprint(operations),
  }]),{mode:0o600});
  const flow=await createWorkflow({dataDir,domain});
  assert.equal(flow.getApproval(id).status,'approved');
  await assert.rejects(flow.execute(id),{code:'UNKNOWN_ACTION'});
  const failed=flow.getApproval(id);
  assert.equal(failed.status,'failed');
  assert.equal(failed.failure.code,'UNKNOWN_ACTION');
  assert.equal(domain.getState().project.revision,revision);
  assert.equal(domain.getState().cases.length,1);
  assert.equal(domain.getState().cases[0].name,'甲');
  assert.ok(!Object.hasOwn(domain.getState(),'caseReferences'));
});

test('state and analysis snapshots expose whole-source cases without per-range attribution',async t=>{
  const {domain,document,person,code}=await fixture(t);
  const state=domain.getState();
  assert.ok(!Object.hasOwn(state,'caseReferences'));
  assert.ok(!Object.hasOwn(state,'caseReferenceReviews'));
  assert.deepEqual(state.cases.map(item=>({id:item.id,name:item.name,sourceIds:item.sourceIds})),
    [{id:person.id,name:'甲',sourceIds:[document.id]}]);
  assert.ok(state.codes.some(item=>item.id===code.id));
  const snapshot=domain.getAnalysisSnapshot();
  assert.ok(!Object.hasOwn(snapshot,'caseReferences'));
  assert.ok(!Object.hasOwn(snapshot,'caseReferenceReviews'));
  assert.deepEqual(snapshot.cases.map(item=>({id:item.id,name:item.name,sourceIds:item.sourceIds})),
    [{id:person.id,name:'甲',sourceIds:[document.id]}]);
  assert.ok(snapshot.sources.some(item=>item.id===document.id&&item.text==='甲：同意😀。'));
});

test('a pre-upgrade approval mixing matrix and active actions cannot apply any writes',async t=>{
  const {dataDir,domain}=await fixture(t);
  const {id:projectId,revision}=domain.getState().project;
  const id=randomUUID();
  await mkdir(join(dataDir,'workflow'),{mode:0o700});
  await writeFile(join(dataDir,'workflow','approvals.json'),JSON.stringify([{
    id,projectId,revision,status:'approved',expiresAt:new Date(Date.now()+60_000).toISOString(),
    operations:[{action:'rename_project',payload:{name:'不应生效'}},{action:'approve_framework_cell',payload:{}}],
  }]),{mode:0o600});
  const flow=await createWorkflow({dataDir,domain});
  assert.equal(flow.getApproval(id).status,'unavailable');
  await assert.rejects(flow.execute(id),{code:'MATRIX_FEATURE_REMOVED'});
  assert.equal(domain.getState().project.revision,revision);
  assert.equal((await flow.reject(id)).status,'rejected');
});
