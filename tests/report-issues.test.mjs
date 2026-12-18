import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAIResearchReport} from '../src/server/ai-research-report.mjs';

const questions=(n,label='问题')=>Array.from({length:n},(_,i)=>label+(i+1));
const resolution=(review,n=20)=>({id:review.id,items:review.rows.slice(0,n).map(({text},index)=>({index,text}))});
const request=()=>({expectedRevision:1,requestId:randomUUID()});
async function fixture(t,replies,count=1){
  const dataDir=await mkdtemp(join(tmpdir(),'cytisus-report-manual-'));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const code={id:randomUUID(),name:'线索'};
  const documents=Array.from({length:count},(_,i)=>{
    const text=String(i)+'合'.repeat(6500);
    return {id:randomUUID(),name:'合成资料 '+i,text,sha256:createHash('sha256').update(text).digest('hex')};
  });
  const state={project:{id:randomUUID(),revision:1},documents,codes:[code],
    codings:documents.map(({id,text})=>({documentId:id,codeId:code.id,start:0,end:text.length,text}))};
  const run={id:randomUUID(),completion:{reviewedDocuments:count},reading:[],report:{overview:'已保存的参考'},
    protocol:{sourceIds:documents.map(doc=>doc.id),method:'content-analysis',question:'合成问题？',approach:'inductive',analysisUnit:'段落'}};
  const calls=[];
  const open=()=>createAIResearchReport({dataDir,domain:{getState:()=>state,getDocument:id=>documents.find(doc=>doc.id===id)},
    research:{read:()=>run},model:{async generateAIReport(payload){
      calls.push(payload);
      assert.ok(replies.length,'unexpected extra call');
      const unresolved=replies.shift();
      if(typeof unresolved==='function')return unresolved(payload);
      if(payload.repairField)return {unresolved};
      const id=(payload.evidence??payload.catalogue)[0].id;
      return {overview:'合成结果',unresolved,findings:[{title:'合成发现',interpretation:'合成证据',supportIds:id}]};
    }}});
  const manager=open();
  return {open,run,calls,dataDir,generate:()=>manager.generate(run.id,request()),
    resume:review=>open().generate(run.id,{...request(),resolution:review},undefined,true)};
}

test('20 accepted; 21 requires explicit review across restart without replay or replacement of previous draft',async t=>{
  const f=await fixture(t,[questions(20),questions(21)]);
  const old=await f.generate();
  assert.equal(old.draft.report.unresolved.length,20);
  const paused=await f.generate();
  assert.ok(paused.paused&&paused.review.final);
  assert.equal(paused.draft.id,old.draft.id);
  const {review}=await f.open().get(f.run.id);
  assert.equal(review.rows.at(-1).text,'问题21');
  await assert.rejects(f.resume(resolution(review,21)),{code:'INVALID_AI_REPORT_INPUT'});
  await assert.rejects(f.resume({...resolution(review),id:randomUUID()}),{code:'AI_REPORT_REVIEW_CHANGED'});
  const edited=resolution(review);
  edited.items[0].text='合并后的新问题';
  const result=await f.resume(edited);
  assert.equal(result.draft.report.unresolved[0].reason,'合并后的新问题');
  assert.equal(result.draft.report.findings[0].evidence.length,1);
  assert.equal(f.calls.length,2);
  const dir=join(f.dataDir,'ai-research-reports');
  const record=JSON.parse(await readFile(join(dir,(await readdir(dir))[0]),'utf8'));
  assert.ok(!record.review&&!record.resume&&!record.parts);
});

test('a segment overflows then the combined distinct issues overflow, only remaining requests are made',async t=>{
  const f=await fixture(t,[questions(21),['另一个问题'],['问题1']],2);
  const {review}=await f.generate();
  assert.equal(review.final,false);
  assert.equal(f.calls.length,1);
  const combined=await f.resume(resolution(review));
  assert.equal(combined.review.final,true);
  assert.equal(combined.review.rows.length,21);
  assert.equal(combined.review.rows.at(-1).text,'另一个问题');
  const result=await f.resume(resolution(combined.review));
  assert.equal(result.draft.report.unresolved.length,20);
  assert.equal(f.calls.length,3);
});

test('local conversions, field-only repair and long text retain evidence and never truncate',async t=>{
  const f=await fixture(t,[{question:'谁？',reason:'样本不足'},'何时？',[false],['已修正'],['甲'.repeat(601)]]);
  assert.match((await f.generate()).draft.report.unresolved[0].reason,/样本不足/);
  assert.equal((await f.generate()).draft.report.unresolved[0].reason,'何时？');
  const fixed=await f.generate();
  assert.equal(f.calls.at(-1).repairField,'unresolved');
  assert.equal(f.calls.at(-1).evidence,undefined);
  assert.equal(fixed.draft.report.findings[0].title,'合成发现');
  assert.equal((await f.generate()).review.rows[0].text.length,601);
  assert.equal(f.calls.length,5);
});

test('repair only the finding with an unknown citation',async t=>{
  const item={title:'原发现',interpretation:'说明',supportIds:['E1']};
  const f=await fixture(t,[
    ()=>({overview:'原概述',findings:[item,{...item,supportIds:['E99']}],unresolved:['问题一']}),
    ()=>({overview:'无关改写',findings:[{...item,title:'修正'}],unresolved:[]})
  ]);
  const {draft:{report}}=await f.generate();
  assert.equal(f.calls[1].repairIndex,1);
  assert.deepEqual(report.findings.map(r=>r.title),['原发现','修正']);
  assert.equal(report.overview,'原概述');
  assert.equal(report.unresolved[0].reason,'问题一');
});

test('many counterexample groups remain reviewable without dropping questions or evidence',async()=>{
  const {collectIssues}=await import('../src/server/report-issues.mjs');
  const parts=questions(25).map((q,i)=>({unresolved:[q],findings:[{counterIds:['E'+i]}]}));
  const rows=collectIssues({unresolved:[],findings:[]},parts);
  assert.deepEqual(rows.slice(0,25).map(r=>r.text),questions(25));
  assert.equal(rows.filter(r=>r.counters).length,1);
  assert.equal(new Set(rows.flatMap(r=>r.counters??[])).size,25);
});

test('focused analysis is preview only and cannot inject different citations',async t=>{
  const f=await fixture(t,[[],()=>({title:'新标题',interpretation:'解释',limitations:'限制',evidence:[]})]);
  const {draft}=await f.generate();
  const ask=id=>f.open().generate(f.run.id,{...request(),assist:{mode:'finding',id,index:0}});
  await assert.rejects(ask(randomUUID()),{code:'INVALID_AI_REPORT_RESULT'});
  const {suggestion}=await ask(draft.id);
  assert.equal(suggestion.title,'新标题');
  assert.ok(!('evidence' in suggestion));
  assert.equal(f.calls[1].support.length,1);
  assert.deepEqual((await f.open().get(f.run.id)).draft,draft);
});

test('source titles and identical spans are reused without merging unrelated sources',async()=>{
  const {compactReport}=await import('../src/server/report-assist.mjs');
  const item={sourceTitle:'资料名',source:1,code:'甲',text:'引文',span:'a'};
  const p=compactReport({evidence:[{...item,id:'E1'},{...item,id:'E2',code:'乙'},{...item,id:'E3',span:'b',source:2}]});
  assert.equal(p.evidence[1].textRef,'E1');
  assert.equal(p.evidence[2].text,'引文');
  assert.equal(p.codes[p.evidence[1].code],'乙');
  assert.ok(!JSON.stringify(p).includes('span'));
});
