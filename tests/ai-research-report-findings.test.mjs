import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAIResearchReport} from '../src/server/ai-research-report.mjs';
import {MAX_RESEARCH_FINDINGS} from '../src/server/research-schema.mjs';

test('AI report preserves valid findings above twelve and requests a counted repair above the report limit',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'cytisus-report-findings-'));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const text='受访者：换号后我打通了电话。';
  const document={id:randomUUID(),sha256:createHash('sha256').update(text).digest('hex'),name:'合成记录'};
  const code={id:randomUUID(),name:'接通'};
  const state={project:{id:randomUUID(),revision:1},documents:[document],codes:[code],
    codings:[{documentId:document.id,codeId:code.id,start:0,end:text.length,text}]};
  const run={id:randomUUID(),completion:{reviewedDocuments:1},reading:[],protocol:{sourceIds:[document.id],
    method:'content-analysis',question:'怎样取得联系？',analysisUnit:'整句',approach:'inductive'}};
  const findings=count=>Array.from({length:count},(_,index)=>({title:`合成发现 ${index+1}`,
    interpretation:'合成测试解释。',supportIds:['E1']}));
  const replies=[findings(13),findings(MAX_RESEARCH_FINDINGS+1),findings(MAX_RESEARCH_FINDINGS),undefined,[]];
  const requests=[];
  const manager=createAIResearchReport({dataDir,domain:{getState:()=>state,getDocument:()=>({text})},
    research:{read:()=>run},model:{async generateAIReport(payload){
      requests.push(payload);
      return {overview:'合成分析。',findings:replies.shift()};
    }}});
  const generate=()=>manager.generate(run.id,{expectedRevision:1,requestId:randomUUID()});
  const expanded=await generate();
  assert.equal(requests.length,1);
  assert.equal(requests[0].maxFindings,MAX_RESEARCH_FINDINGS);
  assert.equal(expanded.draft.report.findings.length,13);
  assert.equal(expanded.draft.report.findings[12].evidence[0].quote,text);

  const repaired=await generate();
  assert.equal(requests.length,3);
  assert.ok(requests[2].repair.includes(`${MAX_RESEARCH_FINDINGS+1} 条研究发现，最多允许 ${MAX_RESEARCH_FINDINGS} 条`));
  assert.equal(repaired.draft.report.findings.length,MAX_RESEARCH_FINDINGS);

  const empty=await generate();
  assert.match(requests[4].repair,/findings: \[\]/);
  assert.deepEqual(empty.draft.report.findings,[]);
});
