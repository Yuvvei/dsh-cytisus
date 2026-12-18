import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startServer} from '../src/server/server.mjs';

test('analysis follows an isolated research task codebook while project mode stays default', async t => {
  const dataDir=await mkdtemp(join(tmpdir(),'cytisus-task-analysis-'));
  const backend=await startServer({dataDir});
  t.after(async()=>{await backend.close();await rm(dataDir,{recursive:true,force:true});});
  const ui=backend.runtime.uiToken;
  const callApi=async(path,body,token=ui)=>{
    const response=await fetch(backend.url+path.replace(/^\//,''),{
      method:body===undefined?'GET':'POST',
      headers:{Authorization:`Bearer ${token}`,...(body===undefined?{}:{'Content-Type':'application/json'})},
      body:body===undefined?undefined:JSON.stringify(body),
    });
    return {status:response.status,...await response.json()};
  };
  const ok=async(path,body,token)=>{
    const response=await callApi(path,body,token);
    assert.ok(response.ok,JSON.stringify(response));
    return response.result;
  };
  const act=(action,payload)=>ok('/api/action',{action,payload});
  const source=async(name,text,role)=>{
    const item=await act('import_document',{name,text,role});
    return backend.domain.getDocument(item.id);
  };
  const cite=(doc,quote)=>{
    const start=doc.text.indexOf(quote);
    assert.ok(start>=0,'missing quote '+quote);
    return {documentId:doc.id,sha256:doc.sha256,start,end:start+quote.length,quote};
  };
  const protocol=sourceIds=>({assistant:'qualitative',studyMode:'global',method:'content-analysis',approach:'inductive',question:'报销流程如何？',analysisUnit:'句',sourceIds});

  // Project layer keeps working exactly as before.
  const projectDoc=await source('项目资料.txt','甲：都还行。');
  const projectCode=await act('create_code',{name:'项目主题'});
  {
    const {documentId,start,end}=cite(projectDoc,'甲：都还行');
    await act('apply_coding',{documentId,codeId:projectCode.id,start,end,quote:'甲：都还行'});
  }

  // Full coding of an isolated task lives under that task, not the project codebook.
  const taskDoc=await source('访谈.txt','甲：都还行。\n甲：报销要跑三趟。补签还要回来。','transcript');
  const mergeDoc=await source('合并资料.txt','测试文本');
  const run=await ok('/api/research-runs',{title:'任务范围分析',isolatedCodebook:true,protocol:protocol([taskDoc.id,mergeDoc.id])});
  const taskAct=async(action,payload)=>(await backend.workflow.runMutation(action,payload,{channel:'ui',actor:'本机用户',researchRunId:run.id})).result;
  const taskCode=await taskAct('create_code',{name:'任务主题'});
  for(const quote of ['报销要跑三趟','补签还要回来']) {
    const {documentId,start,end}=cite(taskDoc,quote);
    await taskAct('apply_coding',{documentId,codeId:taskCode.id,start,end,quote});
  }
  const legacy=await ok('/api/research-runs',{title:'历史码本项目',protocol:protocol([taskDoc.id])});

  // 主题引用: review and text search can target the task layer without changing project defaults.
  const projectReview=await ok('/api/review?scope=direct&limit=30');
  assert.equal(projectReview.total,1);
  assert.equal(projectReview.items[0].codeName,'项目主题');
  assert.equal(projectReview.items[0].quote,'甲：都还行');
  const taskReview=await ok('/api/review?scope=direct&limit=30&researchRunId='+run.id);
  assert.equal(taskReview.total,2);
  assert.ok(taskReview.items.every(item=>item.codeName==='任务主题'&&item.documentName==='访谈.txt'));
  assert.deepEqual(taskReview.items.map(item=>item.quote).sort(),['报销要跑三趟','补签还要回来'].sort());
  const filtered=await ok('/api/review?scope=direct&limit=30&text='+encodeURIComponent('补签')+'&researchRunId='+run.id);
  assert.equal(filtered.total,1);
  assert.equal(filtered.items[0].quote,'补签还要回来');
  const byCode=await ok('/api/review?scope=direct&limit=30&codeId='+taskCode.id+'&researchRunId='+run.id);
  assert.equal(byCode.total,2);
  assert.equal((await callApi('/api/review?scope=direct&researchRunId='+randomUUID())).status,404);
  assert.equal((await callApi('/api/review?scope=direct&researchRunId='+legacy.id)).status,409);
  assert.equal((await callApi('/api/analysis?researchRunId='+randomUUID())).status,404);

  // 统计概览 / 快照 / 图示 use the same task scope.
  const projectReport=await ok('/api/analysis',{query:{scope:'direct'},table:'sourceCode',chart:null});
  assert.equal(projectReport.totals.codes,1);
  assert.equal(projectReport.totals.referenceCount,1);
  assert.deepEqual(projectReport.codeStats.map(item=>item.name),['项目主题']);
  const taskReport=await ok('/api/analysis',{query:{scope:'direct'},table:'sourceCode',chart:null,researchRunId:run.id});
  assert.equal(taskReport.totals.codes,1);
  assert.equal(taskReport.totals.referenceCount,2);
  assert.deepEqual(taskReport.codeStats.map(item=>item.name),['任务主题']);
  assert.equal(taskReport.codeStats[0].selected.referenceCount,2);
  const projectSnapshot=await ok('/api/analysis-snapshot');
  assert.deepEqual(projectSnapshot.codes.map(item=>item.name),['项目主题']);
  assert.equal(projectSnapshot.references.length,1);
  const taskSnapshot=await ok('/api/analysis-snapshot?researchRunId='+run.id);
  assert.deepEqual(taskSnapshot.codes.map(item=>item.name),['任务主题']);
  assert.equal(taskSnapshot.references.length,2);
  assert.ok(taskSnapshot.sources.some(item=>item.id===taskDoc.id));
  const projectMap=await ok('/api/visualizations',{kind:'projectmap'});
  assert.equal(projectMap.data.edges.find(edge=>edge.type==='formal-coding')?.referenceCount,1);
  const taskMap=await ok('/api/visualizations',{kind:'projectmap',researchRunId:run.id});
  assert.equal(taskMap.data.edges.find(edge=>edge.type==='formal-coding')?.referenceCount,2);
  assert.equal((await callApi('/api/visualizations',{kind:'projectmap',researchRunId:legacy.id})).status,409);

  // 场景矩阵 reads the task codebook only when the task scope is requested.
  await act('save_scene',{title:'负责人离场前',anchor:cite(taskDoc,'甲：都还行。'),conditions:[{name:'负责人',value:'在场'}]});
  await act('save_scene',{title:'负责人离场后',anchor:cite(taskDoc,'甲：报销要跑三趟。补签还要回来。'),conditions:[{name:'负责人',value:'已离场'}]});
  const matrix=await ok('/api/scene-query',{operation:'matrix',conditionName:'负责人',codeIds:[taskCode.id],researchRunId:run.id});
  assert.deepEqual(matrix.rows.map(row=>row.label),['在场','已离场']);
  assert.deepEqual(Object.fromEntries(matrix.rows.map(row=>[row.label,row.value])),{'在场':'在场','已离场':'已离场'});
  const rowIndex=matrix.rows.findIndex(row=>row.label==='已离场');
  const cell=matrix.cells[rowIndex][0];
  assert.equal(cell.sceneCount,1);
  assert.equal(cell.referenceCount,2);
  assert.equal(cell.eligibleSceneCount,1);
  assert.equal(cell.transcriptReferenceCount,2);
  assert.equal(cell.fieldNoteReferenceCount,0);
  assert.equal(cell.value,1);
  assert.equal(cell.denominator,1);
  const page=await ok('/api/scene-query',{operation:'cell',query:matrix.query,rowId:matrix.rows[rowIndex].id,codeId:taskCode.id,snapshotSha256:matrix.snapshotSha256,querySha256:matrix.querySha256,researchRunId:run.id});
  assert.equal(page.total,2);
  assert.deepEqual(page.items.map(item=>item.citation.quote).sort(),['报销要跑三趟','补签还要回来'].sort());
  const csv=await ok('/api/scene-query',{operation:'csv',conditionName:'负责人',codeIds:[taskCode.id],researchRunId:run.id});
  assert.equal(csv.resultSha256,matrix.resultSha256);
  assert.equal((await callApi('/api/scene-query',{operation:'matrix',conditionName:'负责人',codeIds:[taskCode.id]})).status,400);
  assert.equal((await callApi('/api/scene-query',{operation:'matrix',conditionName:'负责人',researchRunId:randomUUID()})).status,404);
  assert.equal((await callApi('/api/scene-query',{operation:'matrix',conditionName:'负责人',researchRunId:legacy.id})).status,409);

  // 整理编码: adjacent-reference merge is removed; codebook merging stays under the codebook flow.
  for(const quote of ['测试','文本']) {
    const {documentId,start,end}=cite(mergeDoc,quote);
    await taskAct('apply_coding',{documentId,codeId:taskCode.id,start,end,quote});
  }
  const merged=await callApi('/api/research-runs/'+run.id+'/coding-layer',{action:'merge_codings',payload:{documentId:mergeDoc.id,codeId:taskCode.id},codebookVersionId:null,expectedRevision:backend.domain.getState().project.revision});
  assert.equal(merged.status,409,JSON.stringify(merged));
  assert.equal(merged.error.code,'RESEARCH_SCOPE_INVALID');
  const updated=await callApi('/api/research-runs/'+run.id+'/coding-layer',{action:'update_coding',payload:{id:'missing',memo:'旧入口'},codebookVersionId:null,expectedRevision:backend.domain.getState().project.revision});
  assert.equal(updated.status,409,JSON.stringify(updated));
  assert.equal(updated.error.code,'RESEARCH_SCOPE_INVALID');
  const mergedCodings=backend.domain.getState(run.id).codings.filter(item=>item.documentId===mergeDoc.id);
  assert.equal(mergedCodings.length,2);
  assert.deepEqual(mergedCodings.map(item=>[item.start,item.end]).sort(),[[0,2],[2,4]]);
  const blocked=await callApi('/api/research-runs/'+run.id+'/coding-layer',{action:'merge_codes',payload:{id:taskCode.id,intoId:taskCode.id},codebookVersionId:null,expectedRevision:backend.domain.getState().project.revision});
  assert.equal(blocked.status,409);
  assert.equal(blocked.error.code,'RESEARCH_SCOPE_INVALID');
});
