import {codingFramework} from './coding-framework.mjs';
import {estimateCodebook,estimateCoding} from './research-estimate.mjs';
import {artifactFiles} from './artifact-files.mjs';
import {normalizeDraft,draftError,patchRequest,applyPatch} from './codebook-response.mjs';
import {locateEvidence} from './evidence-locator.mjs';
import {pilotCodebook} from './research-pilot.mjs';
import {existingResearchCodebook} from './research-codebook-scope.mjs';
import {generatedCodebookStructureIssues} from '../shared/codebook-structure.mjs';
import {randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat, mkdir, open, rename, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from 'zod';
import {fingerprint} from './fingerprint.mjs';
import {approvedCodebookBindings, codebookBasisIsCurrent, draftCodebookReview, codebookProtocolHash} from './codebook-review.mjs';
import {AUTO_CODING_METHODS} from './auto-coding-methods.mjs';
import {cutsQualifier,planAutoCodingWindows, validateAutoCodingScope} from './auto-coding-scope.mjs';
import {turns} from '../shared/transcript-turns.mjs';
import {literatureBodyEnd} from './research-assistants/literature-body.mjs';
import {readResearchCorpus} from './research-corpus.mjs';

const fail = (code,message,status=409)=>Object.assign(new Error(message),{code,status});
const depth = z.number().int().min(1).max(6);
const key = z.string().trim().min(1).max(100);
const sampleKind = z.enum(['typical','boundary']);
const example = z.strictObject({documentId:z.uuid(),start:z.int().nonnegative(),end:z.int().positive(),
  sha256:z.string().regex(/^[a-f0-9]{64}$/),quote:z.string().min(1).max(700),kind:sampleKind});
const fields = {key,parentKey:key.nullable(),name:z.string().trim().min(1).max(200),
  definition:z.string().trim().max(5000),inclusion:z.string().trim().max(1000),exclusion:z.string().trim().max(1000)};
const item = z.strictObject({...fields,existingCodeId:z.uuid().optional(),examples:z.array(example).max(4).optional()});
const modelOutput = z.object({
  items:z.array(z.object({...fields,examples:z.array(z.object({sampleId:key,
    quote:z.string().min(1).max(700),start:z.int().nonnegative().optional(),kind:sampleKind})).max(4)})).min(1).max(100),
  gaps:z.array(z.string().trim().min(1).max(500)).max(12),
});
const revision = z.int().nonnegative();
const request = {expectedRevision:revision,requestId:z.string().min(1).max(100)};
const actionInput = z.discriminatedUnion('action',[
  z.strictObject({...request,action:z.literal('generate'),previewId:z.string().regex(/^[a-f0-9]{64}$/),
    targetDepth:depth.optional(),adaptiveDepth:z.literal(true).optional(),resumeReading:z.literal(true).optional(),cloudConsent:z.literal('v110-hosted-batch')}),
  z.strictObject({...request,action:z.literal('from-existing'),sourceRunId:z.uuid().optional()}),
  z.strictObject({...request,action:z.literal('save-draft'),draftRevision:revision,items:z.array(item).min(1).max(100)}),
  z.strictObject({...request,action:z.literal('submit'),draftRevision:revision}),
  z.strictObject({...request,action:z.literal('reconcile')}),
  z.strictObject({...request,action:z.literal('fork')}),
  z.strictObject({...request,action:z.literal('resolve'),reviewId:z.uuid(),keep:z.array(z.strictObject({key,name:z.string().max(200).optional()})).max(100)}),
]);
const previewInput = z.strictObject({expectedRevision:revision,targetDepth:depth.default(2),adaptiveDepth:z.literal(true).optional()});
const retryable = new Set(['IDENTITY_REQUIRED','AUTO_CODING_BATCH_TOO_LARGE','AUTO_CODING_RESERVATION_DENIED',
  'AUTO_CODING_SETTLED_INVALID_RESPONSE','INVALID_AUTO_CODEBOOK_DRAFT','INVALID_AUTO_CODEBOOK_INPUT','AUTO_CODEBOOK_GATEWAY_NOT_UPGRADED']);
const destination = 'DSH 当前模型';
const readingVersion=2;
const readingScope=(basis,preview)=>fingerprint([readingVersion,basis,preview.sources]);

function parse(schema,input) {
  const result=schema.safeParse(input);
  if (!result.success) throw fail('INVALID_AUTO_CODEBOOK_INPUT','请检查码本请求的字段、层级与长度。',422);
  return result.data;
}

function reviewItems(items,codes) {
  const byId=new Map(codes.map(code=>[code.id,code]));
  return items.map(({key,parentKey,name,definition,inclusion,exclusion,existingCodeId,examples})=>({
    key,parentKey,name,
    description:existingCodeId?(byId.get(existingCodeId)?.description??''): [definition,inclusion&&'纳入：'+inclusion,
      exclusion&&'排除：'+exclusion].filter(Boolean).join('\n'),
    ...(existingCodeId?{existingCodeId}:{}), definition,inclusion,exclusion,
    ...(examples?.length?{example:examples[0].quote,examples}:{}),
  }));
}

function inspectItems(items,state,targetDepth) {
  const byKey=new Map(items.map(entry=>[entry.key,entry]));
  const formalById=new Map(state.codes.map(entry=>[entry.id,entry]));
  const siblings=new Set();
  let actualDepth=0;
  if (byKey.size!==items.length) throw fail('INVALID_AUTO_CODEBOOK_DRAFT','草案条目标识重复。',422);
  for (const entry of items) {
    if (entry.existingCodeId) {
      const existing=formalById.get(entry.existingCodeId);
      if (!existing || existing.name!==entry.name || (existing.description??'')!==entry.definition ||
          (existing.parentId??null)!==(byKey.get(entry.parentKey)?.existingCodeId??null)) {
        throw fail('CODEBOOK_CODE_CHANGED','复用编码须保留原名、定义和层级。补充纳入和排除规则可单独保存。');
      }
    }
    const nameKey=JSON.stringify([entry.parentKey,entry.name.normalize('NFKC').toLowerCase()]);
    if (siblings.has(nameKey) || (!entry.existingCodeId&&state.codes.some(code=>code.name.normalize('NFKC').toLowerCase()===entry.name.normalize('NFKC').toLowerCase()&&
      (entry.parentKey===null?code.parentId===null:code.parentId===byKey.get(entry.parentKey)?.existingCodeId)))) {
      throw fail('INVALID_AUTO_CODEBOOK_DRAFT','同一上级下编码重名，请改名或复用已有编码。',422);
    }
    siblings.add(nameKey);
    let current=entry;
    const visited=new Set();
    while (current) {
      if (visited.has(current.key)||visited.size>=targetDepth) throw fail('INVALID_AUTO_CODEBOOK_DRAFT','编码层级有循环，或超过设定层数。',422);
      visited.add(current.key);
      if (current.parentKey!==null&&!byKey.has(current.parentKey)) throw fail('INVALID_AUTO_CODEBOOK_DRAFT','存在无效的上级编码。',422);
      current=byKey.get(current.parentKey);
    }
    actualDepth=Math.max(actualDepth,visited.size);
  }
  draftCodebookReview(state.codebookReview,state.codes,{title:'自动编码码本草案',items:reviewItems(items,state.codes),
    replacesReviewId:state.codebookReview?.id},'自动编码工作台');
  return actualDepth;
}

function groundDraft(raw,samples,state,targetDepth,adaptiveDepth) {
  const data=normalizeDraft(raw);
  const parsed=modelOutput.safeParse(data);
  if(!parsed.success)throw draftError(data,parsed.error.issues);
  const gaps=[...parsed.data.gaps];
  const items=parsed.data.items.map(entry=>({...entry,examples:entry.examples.flatMap(ref=>{
    const source=samples.find(sample=>sample.id===ref.sampleId);
    const hit=source&&locateEvidence(source.text,ref.quote,ref.start);
    if (!hit||hit.quote.length>700) {
      if (gaps.length<12) gaps.push('「'+entry.name+'」的一条例证无法从样本唯一定位，需人工核对。');
      return [];
    }
    const {start}=hit;
    ref={...ref,quote:hit.quote};
    const before=(source.context?.before??'')+source.text.slice(0,start);
    const after=source.text.slice(start+ref.quote.length)+(source.context?.after??'');
    if (cutsQualifier(before.slice(-24),after.slice(0,24))) {
      if(gaps.length<12)gaps.push('「'+entry.name+'」的例证可能截断否定或条件，需对照原文。');
      return [];
    }
    if (source.questions.some(turn=>turn.start<source.start+start+ref.quote.length&&turn.end>source.start+start)) {
      if (gaps.length<12) gaps.push('「'+entry.name+'」的一条例证跨到采访者提问，已留待人工核对。');
      return [];
    }
    return [{documentId:source.documentId,start:source.start+start,end:source.start+start+ref.quote.length,
      sha256:source.sha256,quote:ref.quote,kind:ref.kind}];
  })}));
  if (!items.some(entry=>entry.examples.length)) throw Object.assign(fail('INVALID_AUTO_CODEBOOK_DRAFT','草案未提供可从样本逐字核验的例证。',422),{diagnostic:'codebook-evidence'});
  const actualDepth=inspectItems(items,state,targetDepth);
  if (!adaptiveDepth&&actualDepth<targetDepth) {
    gaps.unshift('试编草案实际只有 '+actualDepth+' 级，低于设定的 '+targetDepth+' 级。请根据证据核对是否需要分层。');
  }
  return {revision:1,targetDepth:adaptiveDepth?actualDepth:targetDepth,items,gaps};
}

export function createAutoCodebookWorkflow({dataDir,domain,research,workflow,model,monitor}) {
  const directory=join(dataDir,'auto-codebook-drafts');
  const generating=new Set(), active=new Set();
  const hosted=typeof model?.withSession==='function';
  const configured=hosted||typeof model?.generateCodebook==='function';

  function context(runId) {
    const state=domain.getState(runId), run=research.read(runId,state);
    const basis={runId,protocolHash:codebookProtocolHash(run.protocol),sources:run.protocol.sourceIds.map(id=>({
      id,sha256:state.documents.find(doc=>doc.id===id)?.sha256??null}))};
    const session=run.codebookDraftSession?'-'+run.codebookDraftSession:'';
    return {state,run,basis,path:join(directory,state.project.id+'-'+run.id+session+'.json')};
  }
  async function recordFor(value) {
    const saved=await read(value.path);
    if (saved||!value.run.draftFromVersionId||value.state.codebookReview) return saved;
    const previous=domain.getHistoricResearchCodebook(value.run.id,value.run.draftFromVersionId);
    if (!previous) return null;
    const items=previous.items.map(({key,parentKey,name,definition,description,inclusion,exclusion})=>({
      key,parentKey:parentKey??null,name,definition:definition??description,inclusion:inclusion??'',exclusion:exclusion??'',examples:[],
    }));
    const parents=new Map(items.map(item=>[item.key,item.parentKey]));
    const targetDepth=Math.max(...items.map(item=>{
      let depth=1;
      for (let parent=item.parentKey;parent;parent=parents.get(parent)) depth++;
      return depth;
    }));
    return {basis:value.basis,source:'existing',draftId:value.run.codebookDraftSession,
      derivedFrom:{runId:value.run.id,versionId:previous.id},draft:{revision:1,targetDepth,items,gaps:[]}};

  }
  function requireRevision(value,expectedRevision) {
    if (value.state.project.revision!==expectedRevision) throw fail('REVISION_CONFLICT','项目版本已变化，请刷新后重试。');
  }
  function requireOpen(value) {
    if (value.run.archived||!AUTO_CODING_METHODS.includes(value.run.protocol.method)||value.run.autoCodingTaskId||value.run.stage==='ready') {
      throw fail('AUTO_CODEBOOK_TASK_INACTIVE','当前研究任务不能新建码本。');
    }
    if (value.basis.sources.some(source=>!source.sha256)) throw fail('STALE_AUTO_CODING_PLAN','任务的资料已移出项目，请先修订选材。');
    if (!value.run.isolatedCodebook&&existingResearchCodebook(value.state,value.run.id)) {
      throw fail('AUTO_CODING_CODEBOOK_SCOPE','当前项目已有其他任务的码本或编码，请在单独项目分析。');
    }
    if (['pending','approved'].includes(value.state.codebookReview?.status)) {
      throw fail('CODEBOOK_REVIEW_CHANGED','项目已有待审或已批准码本，请先处理当前方案。');
    }
  }
  async function read(path) {
    try {
      if (!(await lstat(directory)).isDirectory()) throw fail('AUTO_CODEBOOK_STORE_INVALID','无法读取本机草案目录。',500);
      const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
      try {return JSON.parse(await file.readFile('utf8'));} finally {await file.close();}
    } catch(error) {
      if (error.code==='ENOENT') return null;
      throw error;
    }
  }
  async function save(path,record) {
    await mkdir(directory,{recursive:true,mode:0o700});
    if (!(await lstat(directory)).isDirectory()) throw fail('AUTO_CODEBOOK_STORE_INVALID','无法写入本机草案目录。',500);
    const temp=join(directory,randomUUID()+'.tmp');
    try {
      const file=await open(temp,'wx',0o600);
      try {await file.writeFile(JSON.stringify(record));await file.sync();} finally {await file.close();}
      await rename(temp,path);
    } finally {await rm(temp,{force:true});}
  }
  function sampleContext(value,targetDepth,adaptiveDepth) {
    const originals=value.basis.sources.map(({id})=>domain.getDocument(id));
    validateAutoCodingScope(originals);
    const documents=value.run.protocol.assistant==='literature'?originals.map(doc=>
      ({...doc,text:doc.text.slice(0,literatureBodyEnd(doc.text))})).filter(doc=>doc.text.trim()):originals;
    if (!documents.length) throw fail('AUTO_CODEBOOK_SAMPLE_EMPTY','所选资料没有可用于起草码本的正文，请核对资料。',422);
    if(adaptiveDepth){
      const sources=documents.map(doc=>({documentId:doc.id,name:doc.name,sha256:doc.sha256,start:0,end:doc.text.length}));
      return {originals,documents,preview:{id:fingerprint([value.state.project.id,value.basis,targetDepth,sources,'full-material']),
        targetDepth,sources,adaptiveDepth:true,destination:model?.modelLabel||'DSH 当前模型'}};
    }
    // Keep the cloud preview bounded even when the full run includes ten files.
    const sampledDocs=documents.length<=7?documents:Array.from({length:7},(_,index)=>
      documents[Math.round(index*(documents.length-1)/6)]);
    const sources=sampledDocs.flatMap((doc,index)=>{
      const windows=planAutoCodingWindows(doc.text,{size:500,overlap:0});
      const questions=[...turns(doc.text)].filter(turn=>turn.label==='采访者');
      const chosen=sampledDocs.length===1?[windows[0],windows[Math.floor(windows.length/2)],windows.at(-1)]:
        [windows[Math.floor(index*(windows.length-1)/(sampledDocs.length-1))]];
      return [...new Set(chosen)].filter(window=>doc.text.slice(window.start,window.end).trim()).map(({start,end})=>({
        documentId:doc.id,name:doc.name,sha256:doc.sha256,start,end,text:doc.text.slice(start,end),
        questions:questions.filter(turn=>turn.end>start&&turn.start<end)}));
    });
    if (!sources.length) throw fail('AUTO_CODEBOOK_SAMPLE_EMPTY','样本没有可分析文字，请核对资料。',422);
    const samples=sources.map((source,index)=>({...source,id:'S'+(index+1)}));
    const publicSources=samples.map(({text,id,questions,...entry})=>entry);
    return {samples,preview:{id:fingerprint([value.state.project.id,value.basis,targetDepth,publicSources]),
      targetDepth,sources:publicSources,destination:hosted?destination:(model?.modelLabel||'DSH 当前模型')}};
  }
  function present(value,record) {
    const {state,basis,path}=value;
    const review=state.codebookReview;
    const linked=review?.researchBasis?.runId===basis.runId;
    const stale=Boolean(record&&fingerprint(record.basis)!==fingerprint(basis));
    const missingSource=basis.sources.some(source=>!source.sha256);
    const result={stage:'missing',source:null,draft:null,preview:null,reviewId:null,
      ...(!stale&&record?.pilot?{pilot:record.pilot}:{}),
      blockingReason:null,readingReady:!hosted&&!stale&&Boolean(record?.reading?.corpus)&&record.reading.version===readingVersion,
      readingPartial:!hosted&&!stale&&Boolean(record?.reading?.records)&&record.reading.version===readingVersion,
      projectRevision:state.project.revision,allowedActions:configured?['preview','generate','from-existing']:['from-existing']};
    const conflict=value.run.isolatedCodebook?null:existingResearchCodebook(state,basis.runId);
    if (conflict) {
      return {...result,stage:'scope-blocked',source:'external',allowedActions:[],...conflict};
    }
    if (!missingSource&&review?.status==='approved'&&approvedCodebookBindings(review,state.codes).size===review.items.length) {
      return {...result,stage:'approved',source:linked?review.source:'external',reviewId:review.id,allowedActions:['start'],
        draft:{revision:record?.draft?.revision??1,targetDepth:review.researchBasis?.targetDepth??record?.draft?.targetDepth??2,gaps:[],
          items:review.items}};
    }
    if (review?.status==='pending') {
      const invalid=review.researchBasis&&!codebookBasisIsCurrent(state,review.researchBasis);
      return {...result,stage:'pending',source:linked?review.source:'external',reviewId:review.id,
        adaptiveDepth:record?.adaptiveDepth===true,
        allowedActions:linked&& !invalid?['approve']:[],
        blockingReason:invalid?'提交后的资料或研究问题已变化，请退回旧方案后重新拟稿。':null,
        draft:{revision:record?.draft?.revision??1,targetDepth:review.researchBasis?.targetDepth??record?.draft?.targetDepth??2,gaps:record?.draft?.gaps??[],items:review.items}};
    }
    if (generating.has(path)) return {...result,stage:'running',source:record?.source??'generated',allowedActions:[]};
    if (hosted&&record?.inFlight) return {...result,stage:'reconcile',source:record.source,
      blockingReason:'上次模型请求未确认，不会自动重发。',allowedActions:['reconcile']};
    if (missingSource) return {...result,stage:'stale',allowedActions:[],
      blockingReason:'任务资料已移出项目，请先修订选材。'};
    if (review?.status==='approved') return {...result,stage:'stale',allowedActions:[],
      blockingReason:'已批准码本的编码定义或层级已改变。请先处理项目码本。'};
    if (stale) return {...result,stage:'stale',blockingReason:'资料版本或研究协议已变化，请重新拟稿。'};
    if (record?.draft&&!(linked&&review.status==='rejected'&&review.researchBasis.draftId===record.draftId)) return {...result,stage:'draft',source:record.source,draft:record.draft,derivedFrom:record.derivedFrom,adaptiveDepth:record.adaptiveDepth,
      allowedActions:['save-draft','submit']};
    return {...result,stage:review?.status==='rejected'?'rejected':'missing',blockingReason:record?.reason??null};
  }
  async function status(runId) {
    const value=context(runId);
    return present(value,await recordFor(value));
  }
  const withModel=run=>hosted?model.withSession(run):run(model);
  async function preview(runId,raw) {
    const input=parse(previewInput,raw),value=context(runId);
    requireRevision(value,input.expectedRevision);requireOpen(value);
    if (!configured) throw fail('AUTO_CODING_PROVIDER_UNAVAILABLE','当前构建未配置码本生成。',503);
    const record=await read(value.path);
    if(active.has(value.path))throw fail('AUTO_CODING_TASK_RUNNING','当前任务操作尚未结束，请刷新。');
    if (hosted&&record?.inFlight) throw fail('AUTO_CODING_RECONCILE_REQUIRED','上次请求待对账，请先核对。');
    const {preview,documents,originals}=sampleContext(value,input.targetDepth,input.adaptiveDepth);
    const reusable=!hosted&&input.adaptiveDepth&&record?.reading?.scope===readingScope(value.basis,preview);
    const estimate=!hosted&&documents&&value.run.protocol.assistant?
      estimateCodebook(documents,reusable?record.reading:null,Boolean(value.run.protocol.studyMode)):undefined;
    if(estimate)estimate.coding=estimateCoding(originals,value.run,{beforeDraft:true});
    return {...preview,...(estimate?{estimate}:{}),readingReady:Boolean(reusable&&record.reading.corpus),readingPartial:Boolean(reusable&&record.reading.records)};
  }
  async function execute(runId,raw,onProgress,signal) {
    signal?.throwIfAborted();
    const input=parse(actionInput,raw),value=context(runId);
    const {path,state,basis}=value;
    if (input.action==='fork') {
      if (!value.run.isolatedCodebook||state.codebookReview?.status!=='approved') {
        throw fail('RESEARCH_SCOPE_INVALID','请先批准任务码本。');
      }
      const copy=await research.create({title:(value.run.title.slice(0,153)+'（码本派生）').toWellFormed(),
        protocol:value.run.protocol,isolatedCodebook:true,expectedRevision:input.expectedRevision,
        requestId:'codebook-fork:'+input.requestId},{channel:'ui',actor:'本机用户'});
      if (!(await read(context(copy.id).path))) await execute(copy.id,{action:'from-existing',sourceRunId:runId,
        expectedRevision:copy.revision,requestId:input.requestId});
      return {runId:copy.id};
    }
    if (active.has(path)) throw fail('AUTO_CODING_TASK_RUNNING','当前任务操作尚未结束，请刷新。');
    active.add(path);
    try {
      let record=await recordFor(value);
      if (record?.request?.id===input.requestId) {
        if (record.request.hash!==fingerprint(input)) throw fail('REQUEST_ID_CONFLICT','请为新的草案操作生成请求 ID。');
        return status(runId);
      }
      requireRevision(context(runId),input.expectedRevision);
      const next={basis,request:{id:input.requestId,hash:fingerprint(input),action:input.action}};
      if (input.action==='reconcile') {
        if (!hosted||!record?.inFlight) throw fail('AUTO_CODING_RECONCILE_REQUIRED','当前没有可核对的回执。');
        const receipt=await withModel(adapter=>adapter.lookupReceipt({taskId:runId,requestId:record.inFlight}));
        if (['settled','released'].includes(receipt.status)) {
          await save(path,{...next,reason:receipt.status==='settled'?'上次用量已经结算，但草案未保存。可以明确重新生成，重试会产生新费用。':'上次预留已释放，可以重新生成。'});
        }
        return status(runId);
      }
      if (input.action==='resolve') {
        if (!value.run.isolatedCodebook) throw fail('RESEARCH_SCOPE_INVALID','请通过项目码本界面处理旧版审批。');
        await workflow.runMutation('resolve_codebook_review',{id:input.reviewId,keep:input.keep},{
          channel:'ui',actor:'自动编码工作台',expectedRevision:input.expectedRevision,
          requestId:'auto-codebook:'+input.requestId,researchRunId:runId});
        return status(runId);
      }
      if (hosted&&record?.inFlight) throw fail('AUTO_CODING_RECONCILE_REQUIRED','上次请求待对账，不能重发。');
      requireOpen(value);
      if (['generate','from-existing'].includes(input.action)&&present(value,record).stage==='draft') {
        throw fail('AUTO_CODEBOOK_DRAFT_EXISTS','当前任务已有可用草案，请继续编辑或提交。');
      }
      if (input.action==='generate') {
        if (!configured) throw fail('AUTO_CODING_PROVIDER_UNAVAILABLE','当前构建未配置码本生成。',503);
        const targetDepth=input.targetDepth??2;
        const planned=sampleContext(value,targetDepth,input.adaptiveDepth);
        if (planned.preview.id!==input.previewId) throw fail('STALE_AUTO_CODING_PLAN','样本或研究协议发生变化，请重新预览。');
        const inFlight=fingerprint(['codebook',state.project.id,runId,input.requestId,input.previewId]);
        const scope=readingScope(basis,planned.preview);
        let reading=!hosted&&input.adaptiveDepth&&record?.reading?.scope===scope?record.reading:null;
        if (input.resumeReading&&!reading) throw fail('STALE_AUTO_CODING_PLAN','阅读暂存与本次资料或研究设置不符，请重新预览。');
        const pending={...next,source:'generated',inFlight};
        generating.add(path);
        try {
          await save(path,{...pending,...(reading?{reading}:{})});
          const {method,question,analysisUnit}=value.run.protocol;
          const assistant=value.run.protocol.assistant;
          const resumed=Boolean(reading?.corpus);
          const structured=Boolean(!hosted&&assistant&&value.run.protocol.studyMode&&input.adaptiveDepth);
          const checkpoints=hosted?{}:{
            resilient:true,
            structured,
            records:reading?.records??{},
            async onCheckpoint(records){
              reading={version:readingVersion,scope,records};
              await save(path,{...pending,reading});
            }
          };
          const corpus=reading?.corpus??(input.adaptiveDepth?await readResearchCorpus(planned.documents,
            payload=>withModel(adapter=>adapter.inspectMaterial({question,method,analysisUnit,...payload},{assistant,signal,taskId:runId,codebookReading:!hosted})),onProgress,signal,checkpoints):null);
          if (!hosted&&!resumed&&corpus?.materialNotes.length) {
            reading={version:readingVersion,scope,corpus};
            await save(path,{...pending,reading});
          }
          signal?.throwIfAborted();
          const synthesisProgress={label:resumed?'已复用阅读结果，正在综合码本草案':'正在比对资料并整理码本草案'};
          onProgress?.(synthesisProgress);
          const samples=corpus?.samples??planned.samples;
          const modelInput={...codingFramework(value.run.protocol),method,question,topic:value.run.protocol.topic,approach:value.run.protocol.approach,analysisUnit,targetDepth,
            ...(corpus?{adaptiveDepth:true,sourceCount:planned.documents.length,materialNotes:corpus.materialNotes,...(structured?{comparisons:corpus.comparisons}:{})}:{}),
            samples:samples.map(({id,text,name,context,kind})=>({id,text,...(context?{context,kind}:{}),...(corpus&&!corpus.materialNotes.length?{name}:{})}))};
          const generate=(payload,requestId,patch)=>{
            const check=async()=>{
              // The page watches for inactivity while the model bridge owns the call deadline.
              const heartbeat=onProgress?setInterval(()=>onProgress(synthesisProgress),30_000):null;
              try {
                const result=await withModel(adapter=>adapter.generateCodebook(payload,
                  {taskId:runId,requestId,assistant,signal}));
                return groundDraft(patch?applyPatch(patch,result):result,samples,state,targetDepth,input.adaptiveDepth);
              } finally {clearInterval(heartbeat);}
            };
            return monitor?monitor.measure('codebook.check',{runId,assistant,repair:Boolean(payload.repair)},check):check();
          };
          let draft,repaired=false;
          try {
            draft=await generate(modelInput,inFlight);
          } catch(error) {
            if(hosted||!assistant)throw error;
            repaired=true;
            const retryId=fingerprint([inFlight,'repair']);
            if(error.code==='AI_OUTPUT_LIMIT'){
              synthesisProgress.label='码本输出被截断，正在精简后重试综合';
              onProgress?.(synthesisProgress);
              try{
                draft=await generate({...modelInput,compactRetry:true,repair:'上次输出截断。精简重复措辞，保持层级、定义、边界与证据，省略可选 start。'},retryId);
              }catch(second){
                if(!second.patch)throw second;
                error=second;
              }
            }
            if(!draft&&error.patch){
              synthesisProgress.label='正在修复码本中的异常字段';
              onProgress?.(synthesisProgress);
              const request=patchRequest(modelInput,error);
              if(Buffer.byteLength(JSON.stringify(request))>200000)throw error;
              draft=await generate(request,fingerprint([inFlight,'patch']),error.patch);
            }else if(!draft){
              if(error.code!=='INVALID_AUTO_CODEBOOK_DRAFT')throw error;
              draft=await generate({...modelInput,repair:error.message},retryId);
            }
          }
          if(corpus&&!hosted&&!repaired&&draft.targetDepth<targetDepth&&draft.items.length>1){
            try{
              const candidate=await generate({...modelInput,repair:`按研究者选择的 ${targetDepth} 级重审现有证据，只有能形成有实质区分度的下级时才分层。`},fingerprint([inFlight,'depth']));
              if(candidate.targetDepth>=draft.targetDepth)draft=candidate;
            }catch(error){
              if(!['INVALID_AUTO_CODEBOOK_DRAFT','AI_OUTPUT_LIMIT'].includes(error.code))throw error;
            }
          }
          if(corpus&&draft.targetDepth<targetDepth){
            draft.gaps.unshift(`本次有证据支持的码本为 ${draft.targetDepth} 级，请复核与所选 ${targetDepth} 级的差异。`);
          }
          signal?.throwIfAborted();
          let pilot;
          if(structured){
            onProgress?.({label:'正在试编码并检查适用范围'});
            try {
              pilot=await pilotCodebook(planned.documents,corpus,draft,value.run.protocol,
                async payload=>{
                  signal?.throwIfAborted();
                  const pulse=onProgress?setInterval(()=>onProgress({label:'正在试编码并检查适用范围'}),30000):null;
                  try{return await model.generateBatch(payload,{assistant,signal,taskId:runId});}
                  finally{clearInterval(pulse);}
                });
            }catch(error){
              signal?.throwIfAborted();
              pilot={count:0,issues:['试编码未完成，请核对 AI 回执并人工试编后再批准。']};
            }
            signal?.throwIfAborted();
          }
          await save(path,{...next,source:'generated',draft,draftId:randomUUID(),...(pilot?{pilot}:{}),
            ...(corpus?{adaptiveDepth:true,materialContexts:corpus.contexts}:{})});
        } catch(error) {
          // 本机模型没有可对账的云端回执：若保留 inFlight，面板会锁死在
          // 「上次模型请求未确认」且没有任何可选操作。这里一律记下原因并释放。
          if (!hosted||retryable.has(error.code)) await save(path,{...next,
            ...(reading?{reading}:{}),...(signal?.aborted?{}:{reason:error.message})});
          throw error;
        } finally {generating.delete(path);}
      } else if (input.action==='from-existing') {
        const origin=input.sourceRunId?domain.getState(input.sourceRunId):domain.getState();
        if (input.sourceRunId&&(!value.run.isolatedCodebook||input.sourceRunId===runId||
            !research.read(input.sourceRunId,origin).isolatedCodebook||origin.codebookReview?.status!=='approved')) {
          throw fail('RESEARCH_SCOPE_INVALID','请选择另一任务已批准的码本。');
        }
        const sourceItems=input.sourceRunId?origin.codebookReview.items:null;
        const codes=value.run.isolatedCodebook?origin.codes:state.codes;
        const items=sourceItems?sourceItems.map(({key,parentKey,name,definition,description,inclusion,exclusion})=>({
          key,parentKey:parentKey??null,name,definition:definition??description,inclusion:inclusion??'',exclusion:exclusion??'',examples:[],
        })):codes.map(code=>({key:code.id,parentKey:code.parentId??null,name:code.name,
          definition:code.description??'',inclusion:'',exclusion:'',...(!value.run.isolatedCodebook?{existingCodeId:code.id}:{}),examples:[]}));
        if (!items.length) throw fail('AUTO_CODEBOOK_NO_EXISTING','项目还没有可复用的编码。',422);
        const byKey=new Map(items.map(entry=>[entry.key,entry]));
        const targetDepth=Math.max(...items.map(entry=>{
          let count=1;
          for (let parent=byKey.get(entry.parentKey);parent;parent=byKey.get(parent.parentKey)) count++;
          return count;
        }));
        inspectItems(items,state,targetDepth);
        await save(path,{...next,source:'existing',...(input.sourceRunId?{derivedFrom:{runId:input.sourceRunId,versionId:origin.codebookReview.id}}:{}),draftId:randomUUID(),draft:{revision:(record?.draft?.revision??0)+1,targetDepth,items,gaps:[]}});
      } else {
        if (!record?.draft||fingerprint(record.basis)!==fingerprint(basis)||
            present(value,record).stage!=='draft'||record.draft.revision!==input.draftRevision) {
          throw fail('STALE_AUTO_CODING_PLAN','草案已变化，请重新读取当前任务。');
        }
        if (input.action==='save-draft') {
          const original=new Set(record.draft.items.flatMap(entry=>(entry.examples??[]).map(fingerprint)));
          if (input.items.some(entry=>(entry.examples??[]).some(ref=>!original.has(fingerprint(ref))))) {
            throw fail('INVALID_AUTO_CODEBOOK_DRAFT','草案只能保留本次试编已经定位的例证。',422);
          }
          inspectItems(input.items,state,record.draft.targetDepth);
          await save(path,{...record,...next,...(record.pilot&&fingerprint(record.draft.items)!==fingerprint(input.items)?
            {pilot:{count:0,issues:['草案已修改，原试编结果已失效，请重新核对修改过的定义。']}}:{}),draft:{...record.draft,revision:record.draft.revision+1,items:input.items}});
        } else {
          if (value.run.protocol.assistant==='literature') {
            const ends=new Map(basis.sources.map(({id})=>[id,literatureBodyEnd(domain.getDocument(id).text)]));
            if (record.draft.items.some(item=>item.examples?.some(ref=>ref.end>ends.get(ref.documentId)))) {
              throw fail('INVALID_AUTO_CODEBOOK_DRAFT','草案含参考文献或附录引文，请移除这些引文并复核相关编码后再提交。',422);
            }
          }
          if (inspectItems(record.draft.items,state,record.draft.targetDepth)<record.draft.targetDepth&&!record.adaptiveDepth) {
            throw fail('AUTO_CODEBOOK_DEPTH_REQUIRED','实际码本还没有达到选定层级。请添加有原文依据的下级编码，或调整目标后重新起草。',422);
          }
          const minimumRoots=record.adaptiveDepth||value.run.protocol.assistant&&record.draft.targetDepth===1?1:undefined;
          if (record.source==='generated') {
            const issues=generatedCodebookStructureIssues(record.draft.items,record.adaptiveDepth?undefined:record.draft.targetDepth,minimumRoots);
            if (issues.length) throw fail('AUTO_CODEBOOK_STRUCTURE_REQUIRED',issues.join(' '),422);
          }
          await workflow.runMutation('submit_codebook_review',{title:'自动编码码本草案',
            items:reviewItems(record.draft.items,state.codes),replacesReviewId:state.codebookReview?.id},
          {channel:'ui',actor:'自动编码工作台',expectedRevision:state.project.revision,signal,
            requestId:'auto-codebook:'+input.requestId,autoCodebookBasis:{...basis,draftId:record.draftId,
              ...(!record.adaptiveDepth?{targetDepth:record.draft.targetDepth}:{}),
              ...(minimumRoots?{minimumRoots}:{}),...(record.derivedFrom?{derivedFrom:record.derivedFrom}:{})},autoCodebookSource:record.source,...(value.run.isolatedCodebook?{researchRunId:runId}:{})});
          await save(path,{...record,...next});
        }
      }
      return status(runId);
    } finally {active.delete(path);}
  }
  async function prepareFromChat(runId,{expectedRevision,targetDepth=1,adaptiveDepth=false},onProgress,signal) {
    const value=context(runId);
    requireRevision(value,expectedRevision);
    if (!value.run.isolatedCodebook || value.run.autoCodingTaskId) {
      throw fail('RESEARCH_SCOPE_INVALID','请选择尚未开始编码的独立研究任务。');
    }
    let current=await status(runId);
    if (current.stage==='pending'||current.stage==='approved') return current;
    if (current.stage!=='draft') {
      const sample=await preview(runId,{expectedRevision,targetDepth,...(adaptiveDepth?{adaptiveDepth:true}:{})});
      current=await execute(runId,{action:'generate',expectedRevision,targetDepth,previewId:sample.id,requestId:randomUUID(),cloudConsent:'v110-hosted-batch',
        ...(adaptiveDepth?{adaptiveDepth:true}:{})},onProgress,signal);
    }
    signal?.throwIfAborted();
    if (current.stage!=='draft') return current;
    const minimumRoots=current.adaptiveDepth||value.run.protocol.assistant&&current.draft.targetDepth===1?1:undefined;
    if (generatedCodebookStructureIssues(current.draft.items,current.adaptiveDepth?undefined:current.draft.targetDepth,minimumRoots).length) return current;
    return execute(runId,{action:'submit',expectedRevision:current.projectRevision,draftRevision:current.draft.revision,requestId:randomUUID()},undefined,signal);
  }
  async function materialContexts(runId){
    const value=context(runId);
    const record=await read(value.path);
    return record&&fingerprint(record.basis)===fingerprint(value.basis)?record.materialContexts??{}:{};
  }
  async function removeArtifacts(projectId,runId) {
    const prefix=projectId+'-'+runId;
    for (const {name} of await artifactFiles(directory)) {
      if (name===prefix+'.json'||(name.startsWith(prefix+'-')&&/^[a-f0-9-]{36}\.json$/.test(name.slice(prefix.length+1)))) {
        await rm(join(directory,name),{force:true});
      }
    }
  }
  return {removeArtifacts,status,preview,execute,prepareFromChat,materialContexts,isGenerating:()=>generating.size>0,isActive:runId=>active.has(context(runId).path),async hasOutstanding(runId) {
    const {path}=context(runId);
    return active.has(path)||(hosted&&Boolean((await read(path))?.inFlight))||active.has(path);
  }};
}
