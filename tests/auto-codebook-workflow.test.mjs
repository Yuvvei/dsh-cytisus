import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TextWriter,Uint8ArrayReader,ZipReader} from '@zip.js/zip.js';
import {startServer} from '../src/server/server.mjs';

const quote='受访者：我从公告找到了办事电话。';
const interviewerExample='采访者：为什么？\n受访者：这只是背景。';
const methods=['content-analysis','framework','thematic-reflexive'];

for (const method of methods) test('empty approved slot to reviewed reader ZIP: '+method,async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'cytisus-empty-codebook-'));
  let app, draftCalls=0, batchCalls=0, receiptChecks=0;
  const targetDepth=method==='content-analysis'?3:method==='thematic-reflexive'?6:2;
  const branch=Array.from({length:targetDepth-2},(_,index)=>({
    key:'group-'+index,parentKey:index?'group-'+(index-1):'access',name:['联系方式','公共渠道','公告信息','查询结果'][index],
    definition:'本范围内的联系方式与渠道',inclusion:'明确描述办理过程',exclusion:'无关闲谈',examples:[],
  }));
  const leafParent=branch.at(-1)?.key??'access';
  const extra=[
    ['obstacle',null,'联络障碍'],['invalid','obstacle','号码失效'],
    ['assistance',null,'办事支持'],['guidance','assistance','志愿者指引'],
  ].map(([key,parentKey,name])=>({key,parentKey,name,definition:'按实际陈述归类',inclusion:'直接相关经历',
    exclusion:'无关背景',examples:[]}));
  const model={
    async generateCodebook(payload,context) {
      draftCalls++;
      assert.equal(payload.method,method);
      assert.equal(payload.targetDepth,targetDepth);
      assert.ok(payload.samples.length<=7&&payload.samples.every(sample=>sample.text.length<=500));
      assert.match(context.requestId,/^[a-f0-9]{64}$/u);
      const sample=payload.samples.find(entry=>entry.text.includes(quote));
      return {items:[
        {key:'access',parentKey:null,name:'联系渠道',definition:'能否联系工作人员',inclusion:'渠道经历',exclusion:'无关闲谈',examples:[]},
        ...branch,
        ...extra,
        {key:'yes',parentKey:leafParent,name:'找到电话',definition:'明确表示找到了电话',inclusion:'找到联系电话',exclusion:'只提到电话',examples:[
          {sampleId:sample.id,quote,kind:'typical'},{sampleId:sample.id,quote:interviewerExample,kind:'boundary'}]},
        {key:'no',parentKey:leafParent,name:'未找到电话',definition:'明确表示没有找到电话',inclusion:'明确失败',exclusion:'未提及',examples:[]},
      ],gaps:['尚未观察到明确的失败案例。']};
    },
    async generateBatch({windows,codes,segmentation}) {
      batchCalls++;
      if (method==='framework'&&batchCalls===2) {
        throw Object.assign(new Error('fixture budget denied'),{code:'AUTO_CODING_RESERVATION_DENIED'});
      }
      const code=codes.find(entry=>entry.name==='找到电话');
      assert.match(code.definition,/纳入：找到联系电话/u);
      assert.equal(segmentation,'meaning-v1');
      assert.deepEqual(code.path,['联系渠道',...branch.map(item=>item.name),'找到电话']);
      return windows.map(({windowId,text})=>text.includes(quote)
        ?{windowId,segmented:true,candidates:[{codeKey:code.key,quote,cue:'找到了办事电话',basis:'受访者明确描述找到电话。'}]}
        :{windowId,segmented:true,candidates:[],noCandidateReason:'本窗口没有同类证据。'});
    },
    async lookupReceipt() {
      receiptChecks++;
      return {status:'unrecorded'};
    },
    async generateReport({evidence,dimensions}) {
      const [ref]=evidence;
      assert.ok(ref);
      const base={overview:'合成访谈试验发现',methodDescription:'依据实际引文',};
      if (method==='framework') return {...base,cells:[{documentId:ref.documentId,dimensionId:dimensions[0].id,status:'yes',evidenceIds:[ref.id]}]};
      return {...base,[method==='thematic-reflexive'?'themes':'findings']:[
        {title:'找到联络方式',interpretation:'访谈中找到办事电话',limitations:'只有一个样例',
          supportIds:[ref.id],counterIds:[],reviewRequired:false}]};
    },
  };
  t.after(async()=>{await app?.close();await rm(dataDir,{recursive:true,force:true});});
  const open=async()=>{app=await startServer({dataDir,offlineTrial:true,autoCodingTestModel:model});};
  await open();
  const http=(path,body,channel='ui')=>fetch(new URL(path,app.url),{headers:{Authorization:'Bearer '+app.runtime[channel+'Token'],
    'Content-Type':'application/json'},...(body?{method:'POST',body:JSON.stringify(body)}:{})});
  const call=async(path,body)=>{
    const response=await http(path,body),result=await response.json();
    assert.equal(response.status,200,JSON.stringify(result));
    return result.result;
  };
  const revision=()=>app.domain.getState().project.revision;
  const sourceIds=[];
  for(let i=0;i<(method==='content-analysis'?10:5);i++) {
    const text=(i?('合成片段 '+i+'，'.repeat(18000)):quote+'\n'+interviewerExample+'\n'+'这是无关背景。'.repeat(3600)).padEnd(20000,'。').slice(0,20000);
    const doc=await call('/api/action',{action:'import_document',payload:{name:'合成-'+i+'.txt',text}});
    sourceIds.push(doc.id);
  }
  const run=await call('/api/research-runs',{title:'全量码本模拟联测',isolatedCodebook:true,protocol:{
    sourceIds,method,approach:'inductive',question:'如何找到办事电话？',analysisUnit:'受访者的一轮陈述'}});
  const path='/api/research-runs/'+run.id+'/auto-codebook';
  const act=(action,extra={})=>({action,expectedRevision:revision(),requestId:randomUUID(),...extra});
  assert.equal((await http(path,undefined,'agent')).status,403);
  assert.equal((await call(path)).stage,'missing');
  const preview=await call(path+'/preview',{expectedRevision:revision(),targetDepth});
  assert.equal(draftCalls,0);
  assert.equal(preview.sources.length,Math.min(7,sourceIds.length));
  assert.equal(new Set(preview.sources.map(source=>source.documentId)).size,Math.min(7,sourceIds.length));
  if(sourceIds.length>7) assert.ok(preview.sources.some(source=>source.documentId===sourceIds[0])&&
    preview.sources.some(source=>source.documentId===sourceIds.at(-1)));
  assert.ok(preview.sources.every(source=>!Object.hasOwn(source,'text')));
  const generate=act('generate',{previewId:preview.id,targetDepth,cloudConsent:'v110-hosted-batch'});
  let draft=await call(path,generate);
  assert.equal(draft.stage,'draft');
  assert.deepEqual(draft.draft.items.find(item=>item.key==='yes').examples.map(value=>value.quote),[quote]);
  assert.ok(draft.draft.gaps.some(gap=>gap.includes('跨到采访者提问')));
  await app.close();
  await open();
  assert.deepEqual((await call(path,generate)).draft,draft.draft);
  assert.equal(draftCalls,1);
  assert.equal(app.domain.getState().codes.length,0);
  assert.equal(app.domain.getState().suggestions.length,0);
  if (method==='content-analysis') {
    const original=draft.draft.items;
    draft=await call(path,act('save-draft',{draftRevision:draft.draft.revision,
      items:original.filter(item=>item.key!=='guidance')}));
    const blocked=await http(path,act('submit',{draftRevision:draft.draft.revision}));
    assert.equal(blocked.status,422);
    assert.equal((await blocked.json()).error.code,'AUTO_CODEBOOK_STRUCTURE_REQUIRED');
    assert.equal((await call(path)).stage,'draft');
    draft=await call(path,act('save-draft',{draftRevision:draft.draft.revision,items:original}));
  }
  const pending=await call(path,act('submit',{draftRevision:draft.draft.revision}));
  assert.equal(pending.stage,'pending');
  assert.equal(app.domain.getState().codes.length,0);
  assert.equal((await http('/api/auto-coding/tasks',{researchRunId:run.id,expectedRevision:revision(),reviewId:pending.reviewId})).ok,false);
  assert.equal(batchCalls,0);
  const flat=await http(path,act('resolve',{reviewId:pending.reviewId,keep:[{key:'access'}]}));
  assert.equal(flat.status,422);
  assert.equal((await call(path)).stage,'pending');
  const keep=draft.draft.items.map(({key})=>({key}));
  for (const removed of [['guidance'],['assistance','guidance']]) {
    const response=await http(path,act('resolve',{reviewId:pending.reviewId,keep:keep.filter(item=>!removed.includes(item.key))}));
    assert.equal(response.status,422);
    assert.equal((await response.json()).error.code,'AUTO_CODEBOOK_STRUCTURE_REQUIRED');
  }
  await call(path,act('resolve',{reviewId:pending.reviewId,keep}));
  const approved=await call(path);
  assert.equal(approved.stage,'approved');
  const tree=app.domain.getState(run.id).codes;
  let leaf=tree.find(code=>code.name==='找到电话');
  const ancestry=[];
  while (leaf) {
    ancestry.unshift(leaf.name);
    leaf=tree.find(code=>code.id===leaf.parentId);
  }
  assert.deepEqual(ancestry,['联系渠道',...branch.map(item=>item.name),'找到电话']);
  const task='/api/auto-coding/tasks/'+run.id;
  const command=extra=>({researchRunId:run.id,expectedRevision:revision(),...extra});
  let status=await call('/api/auto-coding/tasks',command({reviewId:approved.reviewId,autoContinue:true}));
  const waitForBatch=async current=>{
    for (let i=0;i<600&&current.stage==='running';i++) {
      await new Promise(resolve=>setTimeout(resolve,25));
      current=await call(task);
    }
    return current;
  };
  status=await waitForBatch(status);
  if (method==='framework') {
    assert.equal(status.stage,'paused');
    assert.equal(batchCalls,2);
    assert.equal(receiptChecks,1);
    assert.match(status.pauseReason,/额度暂不足/u);
    assert.ok(status.coverage.completed>0);
    status=await waitForBatch(await call(task+'/resume',command({autoContinue:true})));
  }
  assert.equal(status.stage,'awaiting-review',JSON.stringify({stage:status.stage,coverage:status.coverage,pauseReason:status.pauseReason}));
  assert.ok(batchCalls>1);
  assert.equal(status.coverage.completed,status.coverage.total);
  assert.ok(status.coverage.total>=40);
  assert.equal(status.pendingSuggestionIds.length,1);
  assert.equal(app.domain.getState().codings.length,0);
  status=await call(task+'/review',command({decision:'accept',ids:status.pendingSuggestionIds,requestId:randomUUID()}));
  assert.equal(status.stage,'windows-complete');
  assert.equal(app.domain.getState(run.id).codings.length,1);
  if (method==='content-analysis') {
    const movedDir=await mkdtemp(join(tmpdir(),'cytisus-codebook-moved-'));
    const moved=await startServer({dataDir:movedDir,offlineTrial:true,autoCodingTestModel:model});
    t.after(async()=>{await moved.close();await rm(movedDir,{recursive:true,force:true});});
    const onMoved=async(path,body)=>{
      const response=await fetch(new URL(path,moved.url),{headers:{Authorization:'Bearer '+moved.runtime.uiToken,
        'Content-Type':'application/json'},...(body?{method:'POST',body:JSON.stringify(body)}:{})});
      const result=await response.json();
      assert.equal(response.status,200,JSON.stringify(result));
      return result.result;
    };
    const savedCoding=app.domain.getState(run.id).codings[0];
    await onMoved('/api/import-project',{project:app.domain.exportProject(),expectedRevision:moved.domain.getState().project.revision});
    const query='?researchRunId='+run.id;
    const absent=await onMoved(task+query);
    assert.equal(absent.stage,'local-progress-missing');
    assert.equal(absent.canRecover,true);
    const recovered=await onMoved(task+'/recover',{researchRunId:run.id,expectedRevision:absent.revision});
    assert.notEqual(recovered.taskId,run.id);
    const recoveredPath='/api/auto-coding/tasks/'+recovered.taskId;
    let resumed=recovered;
    for (let attempt=0;attempt<600&&resumed.stage==='running';attempt++) {
      await new Promise(resolve=>setTimeout(resolve,25));
      resumed=await onMoved(recoveredPath+query);
    }
    assert.equal(resumed.stage,'windows-complete',JSON.stringify({stage:resumed.stage,reason:resumed.pauseReason}));
    assert.equal(resumed.coverage.completed,status.coverage.completed);
    assert.equal(resumed.counts.accepted,1);
    assert.equal(resumed.counts.pending,0);
    assert.equal(moved.domain.getState(run.id).codings[0].id,savedCoding.id);
    assert.equal(moved.domain.getState().memos.length,1);
    assert.equal((await onMoved('/api/research-runs/'+run.id)).autoCodingTaskId,recovered.taskId);
  }
  const {codes}=app.domain.getState(run.id);
  await call(task+'/report',command(method==='framework'?{dimensions:[{
    id:'access',label:'能否找到',yesCodeId:codes.find(code=>code.name==='找到电话').id,
    noCodeId:codes.find(code=>code.name==='未找到电话').id}]}:{}));
  const current=await call('/api/research-runs/'+run.id);
  const payload={runId:run.id,expectedRevision:revision(),packageScope:'reader',
    names:['研究分析报告.docx','报告引文索引.csv']};
  assert.equal((await http('/api/toolkits/zip',payload)).ok,false);
  await call('/api/research-runs/'+run.id,{stage:'ready',report:current.report,expectedRevision:revision()});
  assert.equal((await http('/api/research-runs/'+run.id,{stage:'coding',expectedRevision:revision()},'agent')).status,403);
  const other=await call('/api/research-runs',{title:'独立分析',isolatedCodebook:true,protocol:run.protocol});
  const otherPath='/api/research-runs/'+other.id+'/auto-codebook';
  let independent=await call(otherPath,act('from-existing',{sourceRunId:run.id}));
  independent=await call(otherPath,act('submit',{draftRevision:independent.draft.revision}));
  await call(otherPath,act('resolve',{reviewId:independent.reviewId,keep}));
  const otherState=app.domain.getState(other.id);
  assert.equal(otherState.codes.length,codes.length);
  assert.ok(otherState.codes.every(code=>!codes.some(original=>original.id===code.id)));
  const coding=app.domain.getState(run.id).codings[0];
  const manual='/api/research-runs/'+other.id+'/coding-layer';
  const write=codeId=>http(manual,{action:'apply_coding',codebookVersionId:independent.reviewId,
    expectedRevision:revision(),payload:{documentId:coding.documentId,start:coding.start,end:coding.end,quote:coding.text,codeId}});
  assert.equal((await write(coding.codeId)).status,409);
  assert.equal((await write(otherState.codes.find(code=>code.name==='找到电话').id)).status,200);
  assert.equal(app.domain.getState().codings.length,0);
  assert.equal(app.domain.getState(run.id).codings.length,1);
  assert.equal(app.domain.getState(other.id).codings.length,1);
  assert.equal((await call('/api/research-runs/'+run.id)).stale,false);
  const exported=app.domain.exportProject();
  assert.equal(exported.schemaVersion,6);
  assert.equal(app.domain.validateProject(exported),true);
  const zip=await http('/api/toolkits/zip',{...payload,expectedRevision:revision()});
  assert.equal(zip.status,200);
  const reader=new ZipReader(new Uint8ArrayReader(new Uint8Array(await zip.arrayBuffer())));
  try {
    const entries=await reader.getEntries();
    assert.deepEqual(entries.map(entry=>entry.filename).sort(),payload.names.sort());
    assert.match(await entries.find(entry=>entry.filename.endsWith('.csv')).getData(new TextWriter()),/找到了办事电话/u);
  } finally {await reader.close();}
  const fork=await call(path,act('fork'));
  assert.equal((await call('/api/research-runs/'+fork.runId+'/auto-codebook')).stage,'draft');
  assert.equal(app.domain.getState(fork.runId).codings.length,0);
  if (method==='content-analysis') {
    const legacyCode=await call('/api/action',{action:'create_code',payload:{name:'项目历史编码'}});
    const original=await call('/api/action',{action:'apply_coding',payload:{
      documentId:coding.documentId,start:coding.start,end:coding.start+2,codeId:legacyCode.id}});
    const page=await call('/api/research-runs/'+other.id+'/coding-history?documentId='+coding.documentId);
    assert.deepEqual(page.items.map(item=>[item.id,item.usedBy]),[[original.id,[]]]);
    await call(manual,{action:'claim_history',payload:{id:original.id,codeId:otherState.codes.find(code=>code.name==='找到电话').id},
      codebookVersionId:independent.reviewId,expectedRevision:revision()});
    assert.equal(app.domain.getState().codings[0].id,original.id);
  }
  const archive=await fetch(new URL('/api/research-runs/'+other.id,app.url),{method:'DELETE',
    headers:{Authorization:'Bearer '+app.runtime.uiToken,'Content-Type':'application/json'},
    body:JSON.stringify({expectedRevision:revision(),requestId:randomUUID()})});
  assert.equal(archive.status,200);
  assert.equal((await call('/api/research-runs/'+other.id)).archived,true);
  assert.equal((await write(otherState.codes.find(code=>code.name==='找到电话').id)).status,409);
  const portable=app.domain.exportProject();
  const badPortable=structuredClone(portable);
  badPortable.researchLayers.find(layer=>layer.runId===other.id).codings[0].codeId=coding.codeId;
  assert.throws(()=>app.domain.validateProject(badPortable),{code:'CODE_NOT_FOUND'});
  await call('/api/import-project',{project:portable,expectedRevision:revision()});
  assert.equal(app.domain.getState(run.id).codings[0].id,coding.id);
  assert.equal(app.domain.getState(other.id).codings.length,method==='content-analysis'?2:1);
  assert.equal((await call('/api/research-runs/'+run.id)).stale,false);
  if (method==='content-analysis') {
    const runPath='/api/research-runs/'+run.id;
    const versionPath=runPath+'/codebook-version';
    const layerPath=runPath+'/coding-layer';
    const switchInput=versionId=>({versionId,requestId:randomUUID(),expectedRevision:revision()});
    assert.equal((await http(versionPath,switchInput(),'agent')).status,403);
    assert.equal((await http(versionPath,switchInput(independent.reviewId))).status,404);
    const first=await call(runPath);
    await call(versionPath,switchInput());
    const seed=await call(path), fresh=await call(runPath);
    assert.equal(fresh.id,run.id);
    assert.equal(fresh.stage,'prepared');
    assert.equal(fresh.stale,false);
    assert.equal(fresh.autoCodingTaskId,undefined);
    assert.equal(fresh.report.findings.length,0);
    assert.equal(seed.stage,'draft');
    assert.equal(seed.derivedFrom.versionId,approved.reviewId);
    assert.equal(seed.draft.targetDepth,targetDepth);
    assert.equal((await call(layerPath)).versions[0].codingCount,1);
    const duringDraft=app.domain.exportProject();
    assert.equal(duringDraft.schemaVersion,7);
    assert.equal(app.domain.validateProject(duringDraft),true);
    await call('/api/import-project',{project:duringDraft,expectedRevision:revision()});
    const second=await call(path,act('submit',{draftRevision:seed.draft.revision}));
    assert.equal(second.stage,'pending');
    assert.equal((await http(versionPath,switchInput(approved.reviewId))).status,409);
    await call(path,act('resolve',{reviewId:second.reviewId,keep}));
    const secondStatus=await call('/api/auto-coding/tasks',command({reviewId:second.reviewId,autoContinue:true}));
    assert.notEqual(secondStatus.taskId,run.id);
    let next=secondStatus;
    for (let attempt=0;attempt<600&&next.stage==='running';attempt++) {
      await new Promise(resolve=>setTimeout(resolve,25));
      next=await call('/api/auto-coding/tasks/'+secondStatus.taskId+'?researchRunId='+run.id);
    }
    assert.equal(next.stage,'awaiting-review');
    assert.equal(app.domain.getState(run.id).codings.length,0);
    await call(versionPath,switchInput(approved.reviewId));
    const restored=await call(runPath);
    assert.equal(restored.stage,'ready');
    assert.equal(restored.memoStatus,'approved');
    assert.equal(restored.stale,false);
    assert.deepEqual(restored.report,first.report);
    assert.equal(app.domain.getState(run.id).codings[0].id,coding.id);
    assert.equal(app.domain.getState(other.id).codings.length,2);
    const multiVersion=app.domain.exportProject();
    assert.equal(multiVersion.schemaVersion,7);
    await call('/api/import-project',{project:multiVersion,expectedRevision:revision()});
    await call(versionPath,switchInput(second.reviewId));
    assert.equal((await call(layerPath)).suggestions.length,1);
    assert.equal((await call(runPath)).autoCodingTaskId,secondStatus.taskId);
  }
});

test('manual codes can be drafted offline and stale pending reviews cannot be approved',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'cytisus-codebook-existing-'));
  const app=await startServer({dataDir,offlineTrial:true});
  t.after(async()=>{await app.close();await rm(dataDir,{recursive:true,force:true});});
  const ui={channel:'ui',actor:'合成研究者'};
  const mutation=(action,payload)=>app.domain.dispatch(action,payload,ui);
  const doc=(await mutation('import_document',{name:'合成.txt',text:quote})).result;
  const original=(await mutation('create_code',{name:'找到电话',description:'受访者找到了电话'})).result;
  const run=await app.research.create({title:'从已有代码整理',protocol:{sourceIds:[doc.id],method:'content-analysis',
    approach:'inductive',question:'怎样找到电话？',analysisUnit:'一句话'}},ui);
  const act=(action,extra={})=>app.autoCodebook.execute(run.id,{action,requestId:randomUUID(),
    expectedRevision:app.domain.getState().project.revision,...extra});
  let state=await act('from-existing');
  assert.equal(state.draft.items[0].existingCodeId,original.id);
  const items=state.draft.items.map(item=>({...item,inclusion:'明确表示找到电话'}));
  state=await act('save-draft',{draftRevision:state.draft.revision,items});
  const pending=await act('submit',{draftRevision:state.draft.revision});
  assert.equal(pending.stage,'pending');
  await mutation('edit_document_text',{documentId:doc.id,edits:[{start:quote.length,end:quote.length,text:' 新版本'}],
    expectedSha256:doc.sha256,confirmImpact:true});
  const resolve=keep=>mutation('resolve_codebook_review',{id:pending.reviewId,keep});
  await assert.rejects(resolve([{key:original.id}]),{code:'STALE_AUTO_CODING_PLAN'});
  await resolve([]);
  assert.equal(app.domain.getState().codes.length,1);
  const next=await act('from-existing');
  assert.equal(next.stage,'draft');
  const resubmitted=await act('submit',{draftRevision:next.draft.revision});
  await mutation('resolve_codebook_review',{id:resubmitted.reviewId,keep:[{key:original.id}]});
  assert.equal((await app.autoCodebook.status(run.id)).stage,'approved');
  assert.equal(app.domain.getState().codes[0].id,original.id);
  const other=await app.research.create({title:'另一条分析路径',protocol:run.protocol},ui);
  const external=await app.autoCodebook.status(other.id);
  assert.equal(external.stage,'scope-blocked');
  assert.equal(external.scopeOwner,run.title);
  assert.deepEqual(external.allowedActions,[]);
  assert.equal(external.draft,null);
});
