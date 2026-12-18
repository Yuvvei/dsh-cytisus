import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDomain} from '../src/server/domain.mjs';
import {createResearchManager} from '../src/server/research.mjs';
import {createWorkflow} from '../src/server/workflow.mjs';
import {codebookProtocolHash,approvedCodebookBindings} from '../src/server/codebook-review.mjs';

const ui={channel:'ui',actor:'合成研究者'};
async function fixture(t,mode) {
  const dataDir=await mkdtemp(join(tmpdir(),'manual-task-'));
  const domain=createDomain({dataDir});
  const fresh=createDomain({dataDir:join(dataDir,'copy')});
  t.after(async()=>{domain.close();fresh.close();await rm(dataDir,{recursive:true,force:true});});
  const workflow=await createWorkflow({dataDir,domain});
  const research=createResearchManager({domain,workflow});
  const {result:doc}=await workflow.runMutation('import_document',{name:'合成.txt',text:'甲🌱乙'},ui);
  const protocol={assistant:'qualitative',studyMode:'global',method:'content-analysis',approach:'inductive',question:'问题',analysisUnit:'句',sourceIds:[doc.id]};
  const task=title=>research.create({title,protocol,isolatedCodebook:true},ui);
  const run=await task('任务一'), other=await task('任务二');
  const scoped={...ui,researchRunId:run.id};
  const act=async(action,payload,context=scoped)=>(await workflow.runMutation(action,payload,context)).result;
  if(mode!=='manual'){
    const basis={runId:run.id,draftId:randomUUID(),protocolHash:codebookProtocolHash(run.protocol),sources:[{id:doc.id,sha256:doc.sha256}]};
    const review=await act('submit_codebook_review',{title:'测试码本',items:[{key:'a',name:'批准主题',description:'定义'}]},
      {...scoped,autoCodebookBasis:basis,autoCodebookSource:'existing'});
    await act('resolve_codebook_review',{id:review.id,keep:[{key:'a'}]});
    if(mode==='history')await act('switch_research_codebook',{id:run.id},{...ui,researchWrite:true});
  }
  return {domain,fresh,act,run,other,doc};
}

for(const mode of ['manual','approved','history'])test('portable independent manual codes and UTF-16 references: '+mode,async t=>{
  const {domain,fresh,act,run,other,doc}=await fixture(t,mode);
  const parent=await act('create_code',{name:'补充主题'});
  const code=await act('create_code',{name:'子主题',parentId:parent.id});
  const payload={documentId:doc.id,codeId:code.id,start:1,end:3,quote:'🌱'};
  await act('apply_coding',payload);
  await assert.rejects(act('propose_coding',payload,{channel:'agent',researchRunId:run.id}),{code:'RESEARCH_SCOPE_INVALID'});
  const project=JSON.parse(JSON.stringify(domain.exportProject()));
  assert.equal(project.schemaVersion,mode==='history'?7:6);
  await fresh.dispatch('import_project',{project},ui);
  const state=fresh.getState(run.id);
  assert.deepEqual(state.codes,domain.getState(run.id).codes);
  assert.deepEqual(state.codings,domain.getState(run.id).codings);
  assert.equal(state.codings[0].text,'🌱');
  assert.equal(approvedCodebookBindings(state.codebookReview,state.codes).has(code.id),false);
  assert.equal(fresh.getState().codes.length,0);
  assert.equal(fresh.getState(other.id).codes.length,0);
  assert.deepEqual(JSON.parse(JSON.stringify(fresh.exportProject().researchLayers)),project.researchLayers);
  const layer=project.researchLayers[0];
  if(mode==='approved'){
    layer.codes[0].name='篡改批准项';
    assert.throws(()=>domain.validateProject(project),{code:'INVALID_PORTABLE_PROJECT'});
  }else{
    layer.suggestions.push({id:randomUUID(),status:'pending',documentId:doc.id,codeId:code.id,start:1,end:3,text:'🌱',
      actor:'测试',origin:'ai',createdAt:new Date().toISOString(),confidence:null,rationale:'未获批'});
    assert.throws(()=>domain.validateProject(project),{code:'INVALID_PORTABLE_PROJECT'});
  }
});

test('manual task rename audits the selected layer, undo restores it and deletion round-trips',async t=>{
  const {domain,act,run,other}=await fixture(t,'manual');
  const code=await act('create_code',{name:'原名'});
  await act('create_code',{name:'原名'},{...ui,researchRunId:other.id});
  await act('update_code',{id:code.id,name:'新名'});
  assert.equal(domain.getState(run.id).codes[0].name,'新名');
  assert.equal(domain.getState(other.id).codes[0].name,'原名');
  assert.match(domain.getState().activity.at(-1).summary,/新名.*名称/);
  await act('undo',{},ui);
  assert.equal(domain.getState(run.id).codes[0].name,'原名');
  await act('delete_code',{id:code.id,confirmName:'原名'});
  assert.ok(domain.validateProject(domain.exportProject()));
});
