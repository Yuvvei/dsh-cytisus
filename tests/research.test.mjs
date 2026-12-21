import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDomain} from '../src/server/domain.mjs';
import {createResearchManager} from '../src/server/research.mjs';
import {createWorkflow} from '../src/server/workflow.mjs';
import {exportResearchToolkit,validateToolkitInput} from '../src/server/toolkit.mjs';
import {reportEvidenceIndex} from '../src/shared/report-evidence.mjs';
import {TextWriter,Uint8ArrayReader,ZipReader} from '@zip.js/zip.js';

async function fixture(t){const dataDir=await mkdtemp(join(tmpdir(),'cytisus-research-'));const domain=createDomain({dataDir});t.after(async()=>{domain.close();await rm(dataDir,{recursive:true,force:true});});const workflow={runMutation:(...args)=>domain.dispatch(...args)};const research=createResearchManager({domain,workflow}),context={channel:'agent',actor:'DSH AI'};const text='  社区支持很重要😀。但部分居民没有参与。\n';const doc=(await domain.dispatch('import_document',{name:'合成资料.txt',text},{channel:'ui'})).result;const protocol={question:'社区支持如何被体验',method:'framework',approach:'inductive',sourceIds:[doc.id],analysisUnit:'受访者的完整意义片段'};return{dataDir,domain,research,context,text,doc,protocol};}
function report(f){return{overview:'合成验收，不是实际研究。',methodDescription:'读取全文并提出候选解释，未实施独立编码者一致性检验。',findings:[{id:'F1',title:'支持与参与',interpretation:'本例表达支持的重要性，尚需核查参与差异。',codeIds:[],evidence:[{documentId:f.doc.id,start:0,end:9,quote:f.text.slice(0,9),sha256:f.doc.sha256}],counterEvidence:[],limitations:'单一合成案例。'}],unresolved:[{id:'Q1',question:'未参与者的体验如何',reason:'资料不足',nextAction:'补充访谈',evidence:[]}],qualityNotes:['引文已核验，解释待研究者审核。'],reflections:'保持否定信息。'};}
function reading(f){return[{documentId:f.doc.id,sha256:f.doc.sha256,ranges:[[0,f.text.length]],note:'记录完整处理区间，不等于研究解释已审核。'}];}

test('framework confirmation relies on current formal evidence, with empty statuses distinguished',async t=>{
  const f = await fixture(t);
  const ui = {channel:'ui',actor:'研究者'};
  const yes = (await f.domain.dispatch('create_code',{name:'有支撑'},ui)).result;
  const no = (await f.domain.dispatch('create_code',{name:'明确否定'},ui)).result;
  const coding = (await f.domain.dispatch('apply_coding',{documentId:f.doc.id,codeId:yes.id,start:2,end:4},ui)).result;
  const run = await f.research.create({title:'框架格子复核',protocol:f.protocol},f.context);
  const submit = (status,codingIds,question) => {
    const draft = report(f);
    draft.methodReview = {method:'framework',dimensions:[{id:'support',label:'社区支持',yesCodeId:yes.id,noCodeId:no.id}],
      cells:[{documentId:f.doc.id,dimensionId:'support',status,codingIds,question}]};
    return {id:run.id,stage:'ready',reading:reading(f),report:draft};
  };
  await assert.rejects(f.research.update(submit('yes',[]),ui),{code:'RESEARCH_FRAMEWORK_EVIDENCE_REQUIRED'});
  await assert.rejects(f.research.update(submit('no',[coding.id]),ui),{code:'RESEARCH_FRAMEWORK_EVIDENCE_REQUIRED'});
  await assert.rejects(f.research.update(submit('unmentioned',[]),ui),{code:'RESEARCH_FRAMEWORK_EVIDENCE_REQUIRED'});
  const question = report(f).findings[0].evidence[0];
  await assert.rejects(f.research.update(submit('unasked',[],question),ui),{code:'RESEARCH_FRAMEWORK_EVIDENCE_REQUIRED'});
  await assert.rejects(f.research.update(submit('yes',[coding.id]),f.context),{code:'HUMAN_CONFIRMATION_REQUIRED'});
  const ready = await f.research.update(submit('yes',[coding.id]),ui);
  const captured = f.research.capture(run.id,ready.revision);
  const normalized = validateToolkitInput(captured).run.report;
  assert.equal(normalized.frameworkCells[0].evidence[0].quote,'社区');
  assert.ok([...reportEvidenceIndex(normalized,f.protocol.sourceIds).values()].some(entry=>
    entry.uses.some(use=>use.role==='框架判断原文')));
  const toolkit = await exportResearchToolkit({dataDir:f.dataDir,...captured,packageScope:'reader'});
  const index = toolkit.files.find(file=>file.name==='报告引文索引.csv');
  assert.match(await readFile(index.path,'utf8'),/框架判断原文/);
  const word = toolkit.files.find(file=>file.name==='研究分析报告.docx');
  const zip = new ZipReader(new Uint8ArrayReader(await readFile(word.path)));
  try {
    const entry = (await zip.getEntries()).find(item=>item.filename==='word/document.xml');
    assert.match(await entry.getData(new TextWriter()),/框架个案对照/);
  } finally { await zip.close(); }
  const held = await f.research.update(submit('insufficient',[]),ui);
  assert.equal(held.report.methodReview.cells[0].status,'insufficient');
  const asked = await f.research.update(submit('unmentioned',[],question),ui);
  assert.equal(asked.report.methodReview.cells[0].question.quote,question.quote);
});

test('thematic boundaries require human confirmation and edits revoke the approved snapshot',async t=>{
  const f = await fixture(t);
  f.research = createResearchManager({domain:f.domain,workflow:await createWorkflow({dataDir:f.dataDir,domain:f.domain})});
  const ui = {channel:'ui',actor:'研究者'};
  const run = await f.research.create({title:'主题边界复核',protocol:{...f.protocol,method:'thematic-reflexive'}},f.context);
  const draft = report(f);
  draft.methodReview = {method:'thematic-reflexive'};
  draft.findings[0].limitations = '';
  const input = {id:run.id,stage:'ready',reading:reading(f),report:draft,requestId:'theme'};
  await assert.rejects(f.research.update(input,ui),{code:'RESEARCH_THEME_BOUNDARY_REQUIRED'});
  draft.findings[0].limitations = '未参与者未交代原因，原因列为未决问题。';
  await assert.rejects(f.research.update(input,f.context),{code:'HUMAN_CONFIRMATION_REQUIRED'});
  const ready = await f.research.update(input,ui);
  assert.equal(ready.memoStatus,'approved');
  assert.equal((await f.research.update(input,ui)).replayed,true);
  assert.equal(f.research.read(run.id).revision,ready.revision);
  assert.doesNotThrow(()=>f.research.capture(run.id,ready.revision));
  const memo = f.domain.getState().memos.find(item=>item.id===run.id);
  const body = JSON.parse(memo.body);
  delete body.report.methodReview;
  await assert.rejects(f.domain.dispatch('update_memo',{id:memo.id,body:JSON.stringify(body)},f.context),
    {code:'RESEARCH_METHOD_REVIEW_REQUIRED'});
  await f.domain.dispatch('update_memo',{id:memo.id,body:memo.body},f.context);
  assert.throws(()=>f.research.capture(run.id,f.research.read(run.id).revision),{code:'HUMAN_CONFIRMATION_REQUIRED'});
});

test('research task persists, preserves exact whitespace evidence, and portable reopen retains full progress and report',async(t)=>{const f=await fixture(t);const run=await f.research.create({title:'合成框架分析',protocol:f.protocol,requestId:'create'},f.context);assert.equal(run.stage,'prepared');assert.equal(run.stale,false);const ready=await f.research.update({id:run.id,stage:'ready',reading:reading(f),report:report(f),requestId:'ready'},f.context);assert.equal(ready.completion.reviewedDocuments,1);assert.equal(ready.report.findings[0].evidence[0].quote,f.text.slice(0,9));assert.equal(ready.stale,false);const captured=f.research.capture(run.id,f.domain.getState().project.revision);assert.equal(captured.portable.schemaVersion,4);const freshDir=await mkdtemp(join(tmpdir(),'cytisus-research-open-')),reopened=createDomain({dataDir:freshDir});try{await reopened.dispatch('import_project',{project:captured.portable},{channel:'ui'});const r=createResearchManager({domain:reopened,workflow:{runMutation:(...args)=>reopened.dispatch(...args)}}).read(run.id);assert.equal(r.stage,'ready');assert.equal(r.stale,false);assert.equal(r.report.unresolved[0].id,'Q1');assert.equal(reopened.getOriginalDocument(f.doc.id).bytes.toString(),f.text);}finally{reopened.close();await rm(freshDir,{recursive:true,force:true});}});

test('reading coverage and Unicode boundaries are validated; forged or outside-scope quotations cannot become ready',async(t)=>{const f=await fixture(t),run=await f.research.create({title:'边界核验',protocol:f.protocol},f.context);await assert.rejects(f.research.update({id:run.id,stage:'ready',reading:[{...reading(f)[0],ranges:[[0,4]]}],report:report(f)},f.context),{code:'RESEARCH_READING_INCOMPLETE'});const bad=report(f);bad.findings[0].evidence[0].quote='伪造引语';await assert.rejects(f.research.update({id:run.id,report:bad},f.context),{code:'INVALID_RESEARCH_EVIDENCE'});const emoji=f.text.indexOf('😀');await assert.rejects(f.research.update({id:run.id,reading:[{...reading(f)[0],ranges:[[0,emoji+1]]}]},f.context),{code:'INVALID_RANGE'});const other=(await f.domain.dispatch('import_document',{name:'不属于范围.txt',text:'另一资料'},{channel:'ui'})).result;const foreign=report(f);foreign.findings[0].evidence=[{documentId:other.id,start:0,end:4,quote:'另一资料',sha256:other.sha256}];await assert.rejects(f.research.update({id:run.id,report:foreign},f.context),{code:'INVALID_RESEARCH_EVIDENCE'});assert.equal(f.research.read(run.id).stage,'prepared');});

test('research writes are idempotent; changed inputs invalidate export, and re-analysis is explicitly required',async(t)=>{const f=await fixture(t),input={title:'幂等核验',protocol:f.protocol,requestId:'one'};const first=await f.research.create(input,f.context),version=f.domain.getState().project.revision;assert.equal((await f.research.create(input,f.context)).id,first.id);assert.equal(f.domain.getState().project.revision,version);await assert.rejects(f.research.create({...input,title:'另一个请求'},f.context),{code:'REQUEST_ID_CONFLICT'});const u={id:first.id,stage:'ready',reading:reading(f),report:report(f),requestId:'update-one'};await f.research.update(u,f.context);const v=f.domain.getState().project.revision;await f.research.update(u,f.context);assert.equal(f.domain.getState().project.revision,v);await f.domain.dispatch('create_code',{name:'新概念'},{channel:'agent'});assert.equal(f.research.read(first.id).stale,true);await f.research.update({id:first.id,stage:'synthesizing',reading:reading(f)},f.context);assert.equal(f.research.read(first.id).report.findings.length,1,'checkpoint preserves prior analysis for review');assert.equal(f.research.read(first.id).stale,true,'checkpoint cannot refresh outdated interpretations');assert.throws(()=>f.research.capture(first.id,f.domain.getState().project.revision),{code:'STALE_RESEARCH_RUN'});await assert.rejects(f.research.update({id:first.id,stage:'ready'},f.context),e=>['STALE_RESEARCH_RUN','RESEARCH_REPORT_INCOMPLETE'].includes(e.code));await f.research.update({id:first.id,stage:'ready',report:report(f)},f.context);assert.equal(f.research.read(first.id).stale,false);assert.throws(()=>f.research.capture(first.id,0),{code:'REVISION_CONFLICT'});assert.equal(f.research.list({limit:1}).items[0].findings,1);});

test('generic Memo edits or imported ready flags cannot bypass report completeness at capture',async t=>{const f=await fixture(t);const run=await f.research.create({title:'就绪条件复核',protocol:f.protocol},f.context);const memo=f.domain.getState().memos.find(m=>m.id===run.id),body=JSON.parse(memo.body);body.stage='ready';body.reading=reading(f);await f.domain.dispatch('update_memo',{id:run.id,body:JSON.stringify(body)},{channel:'agent'});assert.equal(f.research.read(run.id).stale,false);assert.throws(()=>f.research.capture(run.id,f.domain.getState().project.revision),{code:'RESEARCH_REPORT_INCOMPLETE'});});

test('malformed marker-only Memo is not treated as an executable research task',async t=>{const f=await fixture(t);const memo=(await f.domain.dispatch('create_memo',{title:'损坏的外来任务',body:JSON.stringify({format:'cytisus-research-run',version:1})},{channel:'agent'})).result;assert.equal(f.research.list().total,0);assert.throws(()=>f.research.read(memo.id),{code:'RESEARCH_RUN_NOT_FOUND'});});

test('resume filters old reading only for edited sources, retaining exact checks on new progress',async t=>{
  const f = await fixture(t);
  const ui = {channel:'ui'};
  const other = (await f.domain.dispatch('import_document',{name:'保留资料.txt',text:'另一位受访者。'},ui)).result;
  const protocol = {...f.protocol,sourceIds:[f.doc.id,other.id]};
  const task = await f.research.create({title:'续跑测试',protocol},f.context);
  const unaffected = {documentId:other.id,sha256:other.sha256,ranges:[[0,other.length]],note:'保留已有阅读'};
  await f.research.update({id:task.id,stage:'coding',reading:[...reading(f),unaffected]},f.context);
  await f.domain.dispatch('edit_document_text',{
    documentId:f.doc.id,expectedSha256:f.doc.sha256,edits:[{start:0,end:0,text:'标题\n'}],confirmImpact:true,
  },ui);
  const resumed = f.research.read(task.id);
  assert.deepEqual(resumed.reading,[unaffected]);
  assert.deepEqual(resumed.completion.missingDocumentIds,[f.doc.id]);
  assert.equal(f.research.list({limit:1}).items[0].completion.reviewedDocuments,1);
  await assert.rejects(f.research.update({id:task.id,stage:'coding',reading:reading(f)},f.context),{code:'EVIDENCE_VERSION_MISMATCH'});
  const changed = f.domain.getDocument(f.doc.id);
  const fresh = await f.research.update({id:task.id,stage:'coding',reading:[...resumed.reading,{
    documentId:changed.id,sha256:changed.sha256,ranges:[[0,changed.length]],note:'重读变动资料',
  }]},f.context);
  assert.equal(fresh.completion.reviewedDocuments,2);
  assert.equal(fresh.stale,true,'reading alone does not reapprove a report');
});

test('only a researcher can shrink a task to surviving sources and its draft can become ready again',async t=>{
  const f = await fixture(t);
  const ui = {channel:'ui'};
  const other = (await f.domain.dispatch('import_document',{name:'待移除资料.txt',text:'使用合成资料测试删除。'},ui)).result;
  const protocol = {...f.protocol,sourceIds:[f.doc.id,other.id]};
  const task = await f.research.create({title:'范围修复测试',protocol},f.context);
  await f.research.update({id:task.id,stage:'ready',reading:[...reading(f),{
    documentId:other.id,sha256:other.sha256,ranges:[[0,other.length]],
  }],report:report(f)},f.context);
  await f.domain.dispatch('delete_document',{id:other.id,confirmImpact:true},ui);
  const revision = f.research.read(task.id).revision;
  assert.deepEqual(f.research.read(task.id).completion.missingDocumentIds,[other.id]);
  const edit = {id:task.id,expectedRevision:revision,requestId:'scope-fix'};
  await assert.rejects(f.research.repairScope(edit,f.context),{code:'FORBIDDEN_CHANNEL'});
  const repaired = await f.research.repairScope(edit,ui);
  assert.deepEqual(repaired.protocol.sourceIds,[f.doc.id]);
  assert.deepEqual(repaired.reading,reading(f));
  assert.equal(repaired.stage,'synthesizing');
  assert.equal((await f.research.repairScope(edit,ui)).replayed,true);
  assert.throws(()=>f.research.capture(task.id,repaired.revision),{code:'STALE_RESEARCH_RUN'});
  const ready = await f.research.update({id:task.id,stage:'ready',report:report(f)},f.context);
  assert.doesNotThrow(()=>f.research.capture(task.id,ready.revision));
});

test('ready and toolkit both normalize duplicate finding codes, including older ready records',async t=>{
  const f = await fixture(t);
  const code = (await f.domain.dispatch('create_code',{name:'示例编码'},f.context)).result;
  const task = await f.research.create({title:'编码去重',protocol:f.protocol},f.context);
  const findings = report(f);
  findings.findings[0].codeIds = [code.id,code.id];
  const ready = await f.research.update({id:task.id,stage:'ready',reading:reading(f),report:findings},f.context);
  assert.deepEqual(ready.report.findings[0].codeIds,[code.id]);
  const memo = f.domain.getState().memos.find(item=>item.id===ready.id);
  const body = JSON.parse(memo.body);
  body.report.findings[0].codeIds = [code.id,code.id];
  await f.domain.dispatch('update_memo',{id:memo.id,body:JSON.stringify(body),citations:memo.citations},f.context);
  const legacy = f.research.read(task.id);
  const captured = f.research.capture(task.id,legacy.revision);
  assert.deepEqual(captured.run.report.findings[0].codeIds,[code.id]);
  assert.deepEqual(validateToolkitInput({...captured,run:{...captured.run,report:findings}}).run.report.findings[0].codeIds,[code.id]);
});

test('task list counts and slices tasks using one snapshot without loading their full documents',async t=>{
  const f = await fixture(t);
  await f.research.create({title:'分页测试',protocol:f.protocol},f.context);
  const state = f.domain.getState(), seed = state.memos[0];
  state.memos = Array.from({length:60},(_,i)=>({...seed,id:String(i),title:`研究任务 · 测试 ${i}`}));
  let stateReads = 0;
  const research = createResearchManager({domain:{
    getState(){stateReads++;return state;},
    getDocument(){throw Error('task list should not read full document');},
  },workflow:{}});
  const page = research.list({offset:1,limit:2});
  assert.deepEqual(page.items.map(item=>item.id),['58','57']);
  assert.equal(page.total,60);
  assert.equal(page.nextOffset,3);
  assert.equal(stateReads,1);
});
