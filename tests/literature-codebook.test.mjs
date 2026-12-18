import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDomain} from '../src/server/domain.mjs';
import {createWorkflow} from '../src/server/workflow.mjs';
import {createResearchManager} from '../src/server/research.mjs';
import {createAutoCodebookWorkflow} from '../src/server/auto-codebook-workflow.mjs';
import {literatureBodyEnd} from '../src/server/research-assistants/literature-body.mjs';

test('finds common Chinese and English tail headings without cutting on table-of-contents entries or in-text mentions',()=>{
  const body='目录\n引言 …… 1\n参考文献 …… 20\n附录 A …… 22\n\n引言\n本文在正文中讨论参考文献及附录。😀\n';
  for (const heading of ['## 参考文献','參 考 文 獻：','【参考文献】','参考文献：[1] 例','6. References',
    '附录一、调查问卷','附录 A：问卷','Appendix A Supplemental data','Bibliography']){
    assert.equal(literatureBodyEnd(body+heading+'\n合成尾注'),body.length,heading);
  }
  assert.equal(literatureBodyEnd(body),body.length);
});

test('literature trial coding sends only the body and drops typical and boundary back-matter examples',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'cytisus-literature-codebook-'));
  const domain=createDomain({dataDir}),workflow=await createWorkflow({dataDir,domain});
  t.after(async()=>{await workflow.close();domain.close();await rm(dataDir,{recursive:true,force:true});});
  const research=createResearchManager({domain,workflow});
  const quote='研究发现，交叉互证提高了分析可信度。';
  const reference='张某：《未纳入文献》。',appendix='附表提供访谈问卷。';
  const text='引言😀\n'+quote+'\n参考文献\n[1] '+reference+'\n附录 A\n'+appendix;
  const ui={channel:'ui',actor:'合成测试'};
  const {result:doc}=await workflow.runMutation('import_document',{name:'合成论文.txt',text},ui);
  const run=await research.create({title:'合成论文试编',isolatedCodebook:true,protocol:{
    sourceIds:[doc.id],assistant:'literature',method:'content-analysis',approach:'inductive',
    question:'如何提高可信度？',analysisUnit:'完整陈述',
  }},ui);
  const model={async generateCodebook({samples}){
    assert.ok(samples.every(sample=>!sample.text.includes(reference)&&!sample.text.includes(appendix)));
    const sampleId=samples.find(sample=>sample.text.includes(quote)).id;
    return {items:[{key:'trust',parentKey:null,name:'可信度',definition:'提升可信度',inclusion:'报告效果',exclusion:'引用方法',
      examples:[{sampleId,quote,kind:'typical'},{sampleId,quote:reference,kind:'typical'},{sampleId,quote:appendix,kind:'boundary'}]}],gaps:[]};
  }};
  const auto=createAutoCodebookWorkflow({dataDir,domain,research,workflow,model});
  const expectedRevision=domain.getState().project.revision;
  const preview=await auto.preview(run.id,{expectedRevision,targetDepth:1,adaptiveDepth:true});
  assert.equal(preview.sources[0].end,text.indexOf('参考文献'));
  const draft=await auto.execute(run.id,{action:'generate',expectedRevision,requestId:randomUUID(),previewId:preview.id,
    targetDepth:1,adaptiveDepth:true,cloudConsent:'v110-hosted-batch'});
  assert.deepEqual(draft.draft.items[0].examples.map(({quote,start})=>({quote,start})),[{quote,start:text.indexOf(quote)}]);
  assert.equal(domain.getDocument(doc.id).text,text);
});

test('retrying after a synthesis timeout reuses saved reading across runtime restarts and clears it on success',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'cytisus-codebook-retry-'));
  const domain=createDomain({dataDir}),workflow=await createWorkflow({dataDir,domain});
  t.after(async()=>{await workflow.close();domain.close();await rm(dataDir,{recursive:true,force:true});});
  const research=createResearchManager({domain,workflow});
  const ui={channel:'ui',actor:'合成测试'};
  const quote='研究发现，交叉互证提高了分析可信度。';
  const {result:doc}=await workflow.runMutation('import_document',
    {name:'合成长论文.txt',text:'引言😀\n'+quote+'\n'+'分析方法。'.repeat(6600)+'\n参考文献\n附录数据。'},ui);
  const run=await research.create({title:'合成论文重试',isolatedCodebook:true,protocol:{
    sourceIds:[doc.id],assistant:'literature',method:'content-analysis',approach:'inductive',
    question:'如何提高可信度？',analysisUnit:'完整陈述',
  }},ui);
  const expectedRevision=domain.getState().project.revision;
  const previewInput={expectedRevision,targetDepth:1,adaptiveDepth:true};
  const attempt=(preview,extra={})=>({...previewInput,action:'generate',previewId:preview.id,
    requestId:randomUUID(),cloudConsent:'v110-hosted-batch',...extra});
  let sent;
  const interrupted=createAutoCodebookWorkflow({dataDir,domain,research,workflow,model:{
    async inspectMaterial({text,sectionStart}){
      if(sectionStart>0)throw Object.assign(new Error('模拟通读超时'),{code:'AI_TIMEOUT'});
      return {summary:'合成阅读记录',quotes:text?.includes(quote)?[quote]:[]};
    },
    generateCodebook:()=>assert.fail('未完整通读不能进入综合'),
  }});
  await assert.rejects(interrupted.execute(run.id,attempt(await interrupted.preview(run.id,previewInput))),{code:'AI_TIMEOUT'});
  const partial=await interrupted.status(run.id);
  assert.equal(partial.readingReady,false);
  assert.equal(partial.readingPartial,true);
  const first=createAutoCodebookWorkflow({dataDir,domain,research,workflow,model:{
    async inspectMaterial({text,sectionStart}) {
      assert.ok(sectionStart>0,'已完成的第一段与总览不应重读');
      return {summary:'合成阅读记录',quotes:text?.includes(quote)?[quote]:[]};
    },
    async generateCodebook(payload) {
      sent=payload;
      throw Object.assign(new Error('合成超时'),{code:'AI_TIMEOUT',status:504});
    },
  }});
  await assert.rejects(first.execute(run.id,attempt(await first.preview(run.id,previewInput))),{code:'AI_TIMEOUT'});
  assert.equal((await first.status(run.id)).readingReady,true);
  const savedPath=join(dataDir,'auto-codebook-drafts',domain.getState().project.id+'-'+run.id+'.json');
  const saved=JSON.parse(await readFile(savedPath,'utf8'));
  assert.ok(saved.reading.corpus.materialNotes.length);

  const revisedResearch={...research,read:(...args)=>{
    const value=research.read(...args);
    return {...value,protocol:{...value.protocol,question:'更换研究问题'}};
  }};
  const rejected=createAutoCodebookWorkflow({dataDir,domain,research:revisedResearch,workflow,model:{
    generateCodebook:()=>assert.fail('stale reading must not reach the model'),
  }});
  const stalePreview=await rejected.preview(run.id,previewInput);
  assert.equal(stalePreview.readingReady,false);
  await assert.rejects(rejected.execute(run.id,attempt(stalePreview,{resumeReading:true})),{code:'STALE_AUTO_CODING_PLAN'});

  // A process interrupted after saving the reading snapshot may leave its local request marker behind.
  await writeFile(savedPath,JSON.stringify({...saved,inFlight:'interrupted'}));
  t.mock.timers.enable({apis:['setInterval']});
  const progress=[];
  const resumed=createAutoCodebookWorkflow({dataDir,domain,research,workflow,model:{
    inspectMaterial:()=>assert.fail('retry repeated a reading call'),
    async generateCodebook(payload) {
      assert.deepEqual(payload,sent);
      t.mock.timers.tick(30_000);
      const sampleId=payload.samples.find(sample=>sample.text.includes(quote)).id;
      return {items:[{key:'trust',parentKey:null,name:'可信度',definition:'资料互证',inclusion:'报告效果',exclusion:'背景',
        examples:[{sampleId,quote,kind:'typical'}]}],gaps:[]};
    },
  }});
  const preview=await resumed.preview(run.id,previewInput);
  assert.equal(preview.readingReady,true);
  const draft=await resumed.execute(run.id,attempt(preview,{resumeReading:true}),event=>progress.push(event.label));
  assert.deepEqual(progress,['已复用阅读结果，正在综合码本草案','已复用阅读结果，正在综合码本草案']);
  assert.equal(draft.draft.items[0].examples[0].start,domain.getDocument(doc.id).text.indexOf(quote));
  assert.equal((await resumed.status(run.id)).readingReady,false);
  assert.equal(Object.hasOwn(JSON.parse(await readFile(savedPath,'utf8')),'reading'),false);
});

test('truncated synthesis then malformed field repairs only that field without changing verified examples',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'cytisus-literature-codebook-'));
  const domain=createDomain({dataDir}),workflow=await createWorkflow({dataDir,domain});
  t.after(async()=>{await workflow.close();domain.close();await rm(dataDir,{recursive:true,force:true});});
  const research=createResearchManager({domain,workflow});
  const quote='研究发现，交叉互证提高了分析可信度。';
  const reference='张某：《未纳入文献》。',appendix='附表提供访谈问卷。';
  const text='引言😀\n'+quote+'\n参考文献\n[1] '+reference+'\n附录 A\n'+appendix;
  const ui={channel:'ui',actor:'合成测试'};
  const {result:doc}=await workflow.runMutation('import_document',{name:'合成论文.txt',text},ui);
  const run=await research.create({title:'合成论文试编',isolatedCodebook:true,protocol:{
    sourceIds:[doc.id],assistant:'literature',method:'content-analysis',approach:'inductive',
    question:'如何提高可信度？',analysisUnit:'完整陈述',
  }},ui);

  let calls=0;
  const model={async generateCodebook(payload){
    calls++;
    if(calls===1)throw Object.assign(Error('truncated'),{code:'AI_OUTPUT_LIMIT'});
    if(calls===2){
      assert.ok(payload.compactRetry);
      const sampleId=payload.samples[0].id;
      return {items:[{key:'a',parentKey:null,name:'互证',definition:'定义',inclusion:['标准甲','标准乙'],exclusion:42,
        examples:{sampleId,quote,kind:'typical',start:null},extra:'ignore'}],gaps:Array.from({length:13},(_,i)=>'缺口'+i)};
    }
    assert.deepEqual(payload.repairKeys,['a']);
    assert.equal(payload.samples,undefined);
    assert.deepEqual(payload.repairItems[0].fields,['exclusion']);
    return {items:[{key:'a',exclusion:'排除',name:'不得改写',examples:[]}]};
  }};
  const auto=createAutoCodebookWorkflow({dataDir,domain,research,workflow,model});
  const expectedRevision=domain.getState().project.revision;
  const preview=await auto.preview(run.id,{expectedRevision,targetDepth:1,adaptiveDepth:true});
  const {draft}=await auto.execute(run.id,{action:'generate',expectedRevision,requestId:randomUUID(),previewId:preview.id,
    targetDepth:1,adaptiveDepth:true,cloudConsent:'v110-hosted-batch'});
  assert.equal(calls,3);
  assert.equal(draft.items[0].name,'互证');
  assert.equal(draft.items[0].exclusion,'排除');
  assert.equal(draft.items[0].examples[0].quote,quote);
  assert.ok(draft.gaps.join('').includes('缺口12'));
});
