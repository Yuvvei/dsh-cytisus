import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDomain} from '../src/server/domain.mjs';
import {createResearchManager} from '../src/server/research.mjs';
import {createWorkflow} from '../src/server/workflow.mjs';

const ui = {channel:'ui',actor:'合成研究者'};
const worker = {channel:'agent',actor:'自动草稿'};
const question = '你知道找谁吗？';
const answer = '我找到了求助电话。';

async function fixture(t,method) {
  const dataDir = await mkdtemp(join(tmpdir(),'cytisus-auto-report-'));
  const domain = createDomain({dataDir});
  t.after(async()=>{domain.close();await rm(dataDir,{recursive:true,force:true});});
  const workflow = await createWorkflow({dataDir,domain});
  const research = createResearchManager({domain,workflow});
  const first = (await domain.dispatch('import_document',{name:'虚构 A.txt',text:question+'\n'+answer},ui)).result;
  const second = (await domain.dispatch('import_document',{name:'虚构 B.txt',text:question},ui)).result;
  const review = (await domain.dispatch('submit_codebook_review',{title:'求助渠道',items:[
    {key:'yes',name:'渠道可得',description:'找到了求助渠道。'},
    {key:'no',name:'渠道缺失',description:'知道所需渠道但未找到。'},
  ]},worker)).result;
  await domain.dispatch('resolve_codebook_review',{id:review.id,keep:[{key:'yes'},{key:'no'}]},ui);
  const [yes,no] = ['渠道可得','渠道缺失'].map(name=>domain.getState().codes.find(code=>code.name===name));
  const [accepted,other] = await Promise.all([
    domain.dispatch('propose_coding',{documentId:first.id,codeId:yes.id,start:question.length+1,end:first.length,
      quote:answer,rationale:'明确说找到电话。'},worker),
    domain.dispatch('propose_coding',{documentId:first.id,codeId:no.id,start:0,end:question.length,
      quote:question,rationale:'只作已审核但与本任务无关的回归数据。'},worker),
  ]).then(values=>values.map(value=>value.result));
  const run = await research.create({title:'虚构方法任务',protocol:{question:'求助渠道如何被体验？',method,
    approach:'deductive',theoryFramework:'比较不同个案的支持与限制。',sourceIds:[first.id,second.id],analysisUnit:'单轮陈述'}},ui);
  const reading = [first,second].map(doc=>({documentId:doc.id,sha256:doc.sha256,ranges:[[0,doc.length]]}));
  await research.update({id:run.id,stage:'coding',reading},ui);
  return {domain,research,id:run.id,reviewId:review.id,first,second,yes,no,accepted,other};
}

test('automatic framework drafts retain scoped accepted evidence and turn unsupported cells into gaps',async t=>{
  const f = await fixture(t,'framework');
  const suggestionIds = [f.accepted.id];
  assert.throws(()=>f.research.prepareAutoCodingMethodDraft(f.id,f.reviewId,suggestionIds),{code:'AUTO_CODING_REVIEW_INCOMPLETE'});
  await f.domain.dispatch('accept_suggestions',{ids:[f.accepted.id,f.other.id]},ui);
  const prepared = f.research.prepareAutoCodingMethodDraft(f.id,f.reviewId,suggestionIds);
  assert.deepEqual(prepared.evidence.map(item=>item.id),suggestionIds);
  const dimensions = [
    {id:'access',label:'渠道',yesCodeId:f.yes.id,noCodeId:f.no.id},
  ];
  const cells = [
    {documentId:f.first.id,dimensionId:'access',status:'yes',evidenceIds:suggestionIds},
    {documentId:f.second.id,dimensionId:'access',status:'no',evidenceIds:[f.other.id]},
  ];
  const input = {id:f.id,reviewId:f.reviewId,suggestionIds,basis:prepared.basis,dimensions,
    candidate:{overview:'汇总合成资料',methodDescription:'按格子复核',cells}};
  // Unrelated project activity does not invalidate a model result already in flight.
  await f.domain.dispatch('import_document',{name:'无关资料.txt',text:'无关句子。'},ui);
  await assert.rejects(f.research.saveAutoCodingMethodDraft({...input,suggestionIds:[f.other.id]}),
    {code:'STALE_AUTO_CODING_REPORT_DRAFT'});
  const draft = await f.research.saveAutoCodingMethodDraft(input);
  assert.equal(draft.stage,'synthesizing');
  assert.equal(draft.memoStatus,'draft');
  assert.deepEqual(draft.report.methodReview.cells.map(item=>item.status),['yes','insufficient']);
  assert.equal(draft.report.methodReview.cells[1].codingIds.length,0);
  assert.equal(draft.report.unresolved[0].id,'framework-gaps');
  await assert.rejects(f.research.saveAutoCodingMethodDraft(input),{code:'STALE_AUTO_CODING_REPORT_DRAFT'});
  await assert.rejects(f.research.update({id:f.id,stage:'ready'},worker),{code:'HUMAN_CONFIRMATION_REQUIRED'});
  const confirmed = await f.research.update({id:f.id,stage:'ready'},ui);
  assert.doesNotThrow(()=>f.research.capture(f.id,confirmed.revision));
  const elsewhere = (await f.domain.dispatch('import_document',{name:'另一任务.txt',text:answer},ui)).result;
  await f.domain.dispatch('apply_coding',{documentId:elsewhere.id,codeId:f.yes.id,start:0,end:answer.length,quote:answer},ui);
  const current = f.research.read(f.id);
  assert.equal(current.stale,false);
  assert.equal(f.research.list().items.find(item=>item.id===f.id).stale,false);
  assert.doesNotThrow(()=>f.research.capture(f.id,current.revision));
  await f.domain.dispatch('remove_coding',{id:confirmed.report.methodReview.cells[0].codingIds[0]},ui);
  const obsolete = f.research.read(f.id);
  assert.equal(obsolete.stale,true);
  assert.throws(()=>f.research.capture(f.id,obsolete.revision),{code:'STALE_RESEARCH_RUN'});
});

test('reflexive draft preserves accepted evidence and sends unsupported or uncertain themes to review',async t=>{
  const f = await fixture(t,'thematic-reflexive');
  await f.domain.dispatch('accept_suggestions',{ids:[f.accepted.id,f.other.id]},ui);
  const suggestionIds = [f.accepted.id];
  const beforeEdit = f.research.prepareAutoCodingMethodDraft(f.id,f.reviewId,suggestionIds);
  const input = {id:f.id,reviewId:f.reviewId,suggestionIds,basis:beforeEdit.basis,
    candidate:{overview:'候选主题',methodDescription:'只纳入已采纳的证据',themes:[
      {title:'指引提供联系途径',interpretation:'一例找到求助电话。',limitations:'证据未交代是否成功办结。',
        supportIds:suggestionIds,counterIds:[],reviewRequired:false},
      {title:'未经支持的结果',interpretation:'推测已经办结。',limitations:'待追问',
        supportIds:[f.other.id],counterIds:[],reviewRequired:false},
      {title:'待复核的解释',interpretation:'可能还有其他渠道。',limitations:'需复核',
        supportIds:suggestionIds,counterIds:[],reviewRequired:true},
    ]}};
  const edited = {...f.research.read(f.id).report,overview:'研究者已补写概述'};
  await f.research.update({id:f.id,stage:'synthesizing',report:edited},ui);
  await assert.rejects(f.research.saveAutoCodingMethodDraft(input),{code:'STALE_AUTO_CODING_REPORT_DRAFT'});
  assert.equal(f.research.read(f.id).report.overview,edited.overview);
  const {basis} = f.research.prepareAutoCodingMethodDraft(f.id,f.reviewId,suggestionIds);
  const draft = await f.research.saveAutoCodingMethodDraft({...input,basis});
  assert.deepEqual(draft.report.findings.map(item=>item.title),['指引提供联系途径']);
  assert.equal(draft.report.findings[0].evidence[0].quote,answer);
  assert.deepEqual(draft.report.unresolved.map(item=>item.question),['未经支持的结果','待复核的解释']);
  assert.deepEqual(draft.report.unresolved[0].evidence,[]);
  assert.equal(draft.report.unresolved[1].evidence[0].quote,answer);
  assert.throws(()=>f.research.capture(f.id,draft.revision),{code:'STALE_RESEARCH_RUN'});
});
