import {CODING_PAGE_SIZE} from '../shared/dsh-policy.mjs';
import {generateResearchBatch} from './incremental-coding.mjs';
import {currentBatchSourceIds,batchSourcesChanged} from './research-schema.mjs';
import {randomUUID} from 'node:crypto';
import {existingResearchCodebook} from './research-codebook-scope.mjs';
import {z} from 'zod';
import {AUTO_CODING_METHODS} from './auto-coding-methods.mjs';
import {literatureBodyEnd} from './research-assistants/literature-body.mjs';
import {CONTEXT_WINDOWS,MEANING_SEGMENTATION,MATERIAL_CODING,preflightMaterials,validateAutoCodingScope} from './auto-coding-scope.mjs';
import {surveyLongMaterial} from './research-corpus.mjs';

const revision = z.number().int().nonnegative();
const common = {researchRunId:z.uuid(),expectedRevision:revision};
const cloudConsent = z.literal('v110-hosted-batch').optional();
const dimensions = z.array(z.strictObject({
  id:z.string().trim().min(1).max(100),label:z.string().trim().min(1).max(200),
  yesCodeId:z.uuid(),noCodeId:z.uuid(),
})).min(1).max(20);
const schemas = {
  start:z.strictObject({...common,reviewId:z.uuid(),cloudConsent,autoContinue:z.boolean().optional()}),
  'retry-failed':z.strictObject({...common,autoContinue:z.literal(true)}),
  recover:z.strictObject({...common,cloudConsent}),
  redo:z.strictObject({...common,requestId:z.uuid(),cloudConsent}),
  resume:z.strictObject({...common,cloudConsent,autoContinue:z.boolean().optional()}),
  pause:z.strictObject(common),
  report:z.strictObject({...common,dimensions:dimensions.optional(),cloudConsent}),
  'review-all':z.strictObject({...common,requestId:z.uuid()}),
  review:z.union([
    z.strictObject({...common,requestId:z.uuid(),decision:z.enum(['accept','reject']),
      ids:z.array(z.uuid()).min(1).max(300).refine(ids=>new Set(ids).size===ids.length)}),
    z.strictObject({...common,requestId:z.uuid(),decision:z.literal('correct'),ids:z.tuple([z.uuid()]),
      codeId:z.uuid(),reason:z.string().trim().min(1).max(4500)}),
  ]),
};
const fail = (code,message,status=409)=>Object.assign(new Error(message),{code,status});

export function createAutoCodingWorkbench({domain,research,autoCoding,workflow,model,monitor,readMaterialContexts=async()=>({}),canDeleteResearch=()=>true,purgeResearchArtifacts}) {
  const hosted = typeof model?.withSession==='function';
  const batch = hosted || typeof model?.generateBatch==='function';
  const report = hosted || typeof model?.generateReport==='function';
  const capabilities = {batch,report,...(hosted?{requiresCloudConsent:true}:{})};
  const batchLimits = hosted?{maxWindows:2}:{};
  const preparing=new Map();
  const running=new Map(), pauses=new Map(), removing=new Set(), pauseRequested=new Set();
  const activity=new Map(),controllers=new Map();
  const cancel=key=>controllers.get(key)?.abort(fail('AI_CANCELLED','编码已暂停。'));
  let closing=false;
  const projectKey=(id,taskId)=>id+':'+taskId;

  async function status(taskId,researchRunId) {
    const key=projectKey(domain.getState().project.id,taskId);
    const wasRunning=running.has(key);
    const current=await autoCoding.readStatus(taskId,{researchRunId});
    if (!current) {
      if (!researchRunId) return null;
      const run=research.read(researchRunId);
      if (!run.isolatedCodebook||run.autoCodingTaskId!==taskId) return null;
      const state=domain.getState(researchRunId);
      return {taskId,stage:'local-progress-missing',revision:state.project.revision,canRecover:
        batch&&!run.archived&&run.stage!=='ready'&&state.codebookReview?.status==='approved'};
    }
    if (researchRunId&&['windows-complete','awaiting-review'].includes(current.stage)) {
      const pending=domain.getResearchLayer(researchRunId)?.suggestions.filter(item=>item.status==='pending').map(item=>item.id);
      if (pending?.length) Object.assign(current,{stage:'awaiting-review',pendingSuggestionIds:pending});
    }
    const info=activity.get(key);
    if(info&&running.has(key)){
      const seconds=Math.max(0,Math.floor((Date.now()-info.since)/1000));
      const elapsed=Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
      current.activity=info.label+(info.waiting?' · 已等待 '+elapsed:'');
    }
    if (current.canRedo) current.canRedo=false;
    // A read can overlap the atomic checkpoint replacement at the end of a batch.
    if ((wasRunning||running.has(key))&&['paused','reconcile'].includes(current.stage)) {
      return {...current,stage:'running',canResume:false,canRedo:false,canPause:!pauseRequested.has(key),pausing:pauseRequested.has(key)};
    }
    return {...current,...(current.stage==='running'?{canPause:!pauseRequested.has(key),pausing:pauseRequested.has(key)}:{}),
      ...(pauses.has(key)?{pauseReason:pauses.get(key)}:{})};
  }

  function runRemaining(projectId,taskId,researchRunId) {
    const key=projectKey(projectId,taskId);
    if (running.has(key)||closing) return;
    pauses.delete(key);
    const controller=new AbortController();
    controllers.set(key,controller);
    const work=async annotate=>{
      const planCache={};
      let stalled=0;
      while (!closing&&!pauseRequested.has(key)&&domain.getState().project.id===projectId) {
        const before=await autoCoding.readStatus(taskId,{researchRunId});
        if (pauseRequested.has(key)) break;
        if (!before?.canResume) return;
        try {
          const run=research.read(researchRunId);
          const ids=currentBatchSourceIds(run);
          const notify=(label,waiting=false)=>activity.set(key,{label,since:Date.now(),waiting});
          const control=!hosted&&run.protocol.assistant?{notify,signal:controller.signal,planCache}:undefined;
          const step=adapter=>autoCoding.resumeLinkedBatch({taskId,researchRunId,...batchLimits,control,
            generate:async(payload,context)=>{
              const id=payload.windows[0]?.windowId?.split(':')[0].slice(1);
              const phase=activity.get(key)?.label??'正在编码';
              const pages=Math.ceil(before.coverage.total/CODING_PAGE_SIZE);
              const page=pages>1?'自动批次 '+(1+Math.floor(before.windows.findIndex(w=>w.state==='pending')/CODING_PAGE_SIZE))+'/'+pages:'';
              const onStage=stage=>notify([page,'第 '+id+' / '+ids.length+' 份',phase==='正在编码'?'':phase,stage].filter(Boolean).join(' · '),true);
              return generateResearchBatch(adapter,run,payload,{...context,...(control?{managedCoding:true,onStage,signal:controller.signal}:{})});
            },lookupReceipt:adapter.lookupReceipt});
          await (hosted?model.withSession(step):step(model));
        } catch(error) {
          if(controller.signal.aborted&&error.code==='AI_CANCELLED')break;
          if (error.code!=='AUTO_CODING_SETTLED_INVALID_RESPONSE') throw error;
        }
        const after=await autoCoding.readStatus(taskId,{researchRunId});
        if (!after?.canResume) return;
        stalled=after.coverage.completed>before.coverage.completed?0:stalled+1;
        if (stalled>=4) throw fail('AUTO_CODING_NO_PROGRESS','有资料连续未通过模型校验，已暂停。请核对后继续。');
      }
      if(pauseRequested.has(key)||controller.signal.aborted)annotate?.({code:'AI_CANCELLED'});
    };
    const job=Promise.resolve().then(()=>monitor?monitor.measure('coding.run',{runId:researchRunId},work):work()).catch(error=>{
      const message=error.code==='AUTO_CODING_RESERVATION_DENIED'
        ?'批量编码额度暂不足。额度恢复后可以继续，已完成的进度会保留。':error.message;
      pauses.set(key,message);
    }).finally(()=>{running.delete(key);pauseRequested.delete(key);controllers.delete(key);activity.delete(key);});
    running.set(key,job);
  }
  async function reviewSuggestions(run,taskId,input) {
    const requestId = 'auto-coding-review:'+(taskId??run.id)+':'+input.requestId;
    const replay=domain.getRequestResult('ui',requestId);
    const current=taskId&&!run.isolatedCodebook?await status(taskId,run.id):null;
    const allowed=new Set(run.isolatedCodebook?domain.getState(run.id).suggestions.filter(item=>item.status==='pending').map(item=>item.id)
      :current?.stage==='awaiting-review'?current.pendingSuggestionIds:[]);
    if (!replay&&input.ids.some(id=>!allowed.has(id))) {
      throw fail('AUTO_CODING_REVIEW_SCOPE','只能处理本任务中尚未审核的建议。');
    }
    const approving=input.decision==='accept';
    const actions=input.ids.map(id=>({action:'reject_suggestion',payload:{id}}));
    if (input.decision==='correct') {
      if (!run.isolatedCodebook) throw fail('AUTO_CODING_REVIEW_SCOPE','请在独立任务内修改编码建议。');
      const original=domain.getState(run.id).suggestions.find(item=>item.id===input.ids[0]);
      if (!original||(!replay&&original.status!=='pending')||original.codeId===input.codeId) {
        throw fail('AUTO_CODING_REVIEW_SCOPE','请选择不同的已批准编码。');
      }
      const {documentId,start,end,text:quote,sceneBasis}=original;
      actions.unshift({action:'apply_coding',payload:{documentId,start,end,quote,codeId:input.codeId,
        memo:'修改自建议 '+original.id+'\n'+input.reason,...(sceneBasis?{sceneBasis}:{})}});
    }
    await workflow.runMutation(approving?'accept_suggestions':'transaction',approving?{ids:input.ids}:{actions},
      {channel:'ui',actor:'本机用户',requestId,expectedRevision:input.expectedRevision,...(run.isolatedCodebook?{researchRunId:run.id}:{})});
    return taskId?status(taskId,run.id):{revision:domain.getState().project.revision};
  }

  async function reviewResearchRun(runId,raw) {
    const action=raw.decision==='accept-all'?'review-all':'review';
    const body={...raw,researchRunId:runId};
    if(action==='review-all')delete body.decision;
    const input=schemas[action].safeParse(body);
    if (!input.success) throw fail('INVALID_RESEARCH_INPUT','研究任务建议审核参数无效。',400);
    const run=research.read(runId);
    if (!run.isolatedCodebook||run.archived) throw fail('RESEARCH_SCOPE_INVALID','请选择未归档的独立研究任务。');
    if (action==='review') return reviewSuggestions(run,run.autoCodingTaskId,input.data);
    return acceptAll(run,input.data,domain.getState(runId).suggestions.filter(item=>item.status==='pending').map(item=>item.id));
  }

  async function acceptAll(run,input,ids) {
    const taskId=run.autoCodingTaskId;
    const requestId='auto-coding-review-all:'+(taskId??run.id)+':'+input.requestId;
    if (!domain.getRequestResult('ui',requestId)) {
      if (!ids.length) throw fail('AUTO_CODING_REVIEW_SCOPE','当前没有待采纳的编码建议。');
      const actions=[];
      for(let offset=0;offset<ids.length;offset+=500) actions.push({action:'accept_suggestions',payload:{ids:ids.slice(offset,offset+500)}});
      if(actions.length>100) throw fail('AUTO_CODING_REVIEW_SCOPE','建议过多，请分批采纳。');
      await workflow.runMutation('transaction',{actions},{channel:'ui',actor:'本机用户',requestId,expectedRevision:input.expectedRevision,
        ...(run.isolatedCodebook?{researchRunId:run.id}:{})});
    }
    return taskId?status(taskId,run.id):{revision:domain.getState().project.revision};
  }

  async function execute(action,taskId,raw,requestSignal) {
    if (!Object.hasOwn(schemas,action)) throw fail('INVALID_AUTO_CODING_ACTION','自动编码操作无效。',400);
    const reviewing=action==='review'||action==='review-all';
    if (!reviewing && (action==='report'?!report:!batch)) {
      throw fail('AUTO_CODING_PROVIDER_UNAVAILABLE','自动编码执行服务尚未配置。',503);
    }
    const parsed = schemas[action].safeParse(raw);
    if (!parsed.success) throw fail('INVALID_AUTO_CODING_ACTION','自动编码操作参数无效。',400);
    const input = parsed.data;
    if(action==='pause'){
      const run=research.read(input.researchRunId);
      if(run.archived||run.autoCodingTaskId!==taskId) throw fail('AUTO_CODING_TASK_NOT_FOUND','找不到当前研究任务的编码进度。');
      const key=projectKey(domain.getState().project.id,taskId);
      if(running.has(key)){pauseRequested.add(key);cancel(key);}
      return status(taskId,run.id);
    }
    const projectId=domain.getState().project.id;
    const key=projectKey(projectId,input.researchRunId);
    if (closing||preparing.has(key)||((action==='start'||action==='resume')&&running.has(projectKey(projectId,taskId??input.researchRunId)))) {
      throw fail('AUTO_CODING_TASK_RUNNING','任务正在自动继续，请查看进度。');
    }
    if (hosted && !reviewing) {
      if (input.cloudConsent!=='v110-hosted-batch') {
        throw fail('AUTO_CODING_CONSENT_REQUIRED','请先确认此次云端发送的资料范围。',403);
      }
    }
    if (action!=='start'&&action!=='recover') return dispatch(action,taskId,input,projectId,reviewing);
    // Reserve the research run before any await. A new task id does not exist yet.
    const controller=new AbortController();
    const signal=requestSignal?AbortSignal.any([controller.signal,requestSignal]):controller.signal;
    const entry={controller};
    preparing.set(key,entry);
    try {
      entry.job=dispatch(action,taskId,input,projectId,reviewing,signal);
      return await entry.job;
    } finally {
      preparing.delete(key);
    }
  }

  async function dispatch(action,taskId,input,projectId,reviewing,signal) {
    const invoke=adapter=>perform(action,taskId,input,adapter,signal);
    let result;
    try {result=await (hosted&&!reviewing?model.withSession(invoke):invoke(model));}
    catch(error) {
      if (!input.autoContinue||error.code!=='AUTO_CODING_SETTLED_INVALID_RESPONSE') throw error;
      const run=research.read(input.researchRunId);
      result=await autoCoding.readStatus(run.autoCodingTaskId,{researchRunId:run.id});
    }
    if ((input.autoContinue||action==='recover')&&!result?.replayed&&result?.canResume&&domain.getState().project.id===projectId) {
      const runId=result.researchRunId??input.researchRunId;
      runRemaining(projectId,result.taskId,runId);
      return {...await status(result.taskId,runId),...(action==='redo'?{researchRunId:runId}:{})};
    }
    return result;
  }

  async function requireSegmentation(sessionModel,taskId) {
    if (hosted && (await sessionModel.capabilities?.(taskId))?.segmentation!==MEANING_SEGMENTATION) {
      throw fail('AUTO_CODING_GATEWAY_NOT_UPGRADED','云端网关尚不支持语义分段，本次没有调用模型。',503);
    }
  }

  async function prepareMaterials(run,sessionModel,sources,signal){
    signal.throwIfAborted();
    preflightMaterials(sources);
    const saved=await readMaterialContexts(run.id);
    const materialContexts={...saved};
    for(const doc of sources){
      signal.throwIfAborted();
      const id=doc.id;
      if(run.protocol.assistant==='literature'&&literatureBodyEnd(doc.text)<doc.text.length)continue;
      if(materialContexts[id]||doc.text.length<=MATERIAL_CODING.size)continue;
      materialContexts[id]=await surveyLongMaterial(doc,payload=>sessionModel.inspectMaterial({
        question:run.protocol.question,...payload,
      },{assistant:run.protocol.assistant,signal}));
    }
    signal.throwIfAborted();
    return {window:MATERIAL_CODING,materialContexts};
  }

  async function perform(action,taskId,input,sessionModel,signal) {
    const state = domain.getState(input.researchRunId);
    const replayReview=action==='review-all'&&domain.getRequestResult('ui','auto-coding-review-all:'+taskId+':'+input.requestId);
    if (replayReview) return status(taskId,input.researchRunId);
    const redoRequestId=action==='redo'?'redo:'+taskId+':'+input.requestId:null;
    const priorRedo=redoRequestId&&domain.getRequestResult('ui','research:create:'+redoRequestId);
    if (action!=='review' && !priorRedo && input.expectedRevision!==state.project.revision) {
      throw fail('REVISION_CONFLICT','项目版本已变化，请刷新并重新核对。');
    }
    if (removing.has(projectKey(state.project.id,input.researchRunId))) {
      throw fail('RESEARCH_RUN_REMOVING','研究报告正在删除，请刷新列表。');
    }
    const run = research.read(input.researchRunId,state);
    if (['start','recover','resume','retry-failed'].includes(action)&&batchSourcesChanged(run,state.documents)) throw fail('STALE_AUTO_CODING_PLAN','资料已变化，请建立新版回查。');
    if (run.archived) throw fail('RESEARCH_SCOPE_INVALID','归档任务可读，无法继续写入。');
    if (action==='report'&&run.protocol.assistant) {
      throw fail('RESEARCH_ASSISTANT_REPORT_REQUIRED','此任务请在研究工具包点击「编码完成，进入报告」。');
    }
    if (!AUTO_CODING_METHODS.includes(run.protocol.method)) {
      throw fail('AUTO_CODING_METHOD_UNAVAILABLE','这一研究方法尚未开放应用内自动编码。');
    }
    if (action==='start') {
      if (run.autoCodingTaskId || run.stage==='ready') {
        throw fail('AUTO_CODING_RESEARCH_ALREADY_LINKED','该报告已确认或已有自动任务，请读取当前状态。');
      }
      if (state.codebookReview?.status!=='approved'||state.codebookReview.id!==input.reviewId) {
        throw fail('AUTO_CODING_CODEBOOK_CONFIRMATION','请先批准当前研究任务的码本。');
      }
      if (state.codebookReview.researchBasis?.runId!==run.id||(!run.isolatedCodebook&&existingResearchCodebook(state,run.id))) {
        throw fail('AUTO_CODING_CODEBOOK_SCOPE','无法确认这份码本归当前任务。请在单独项目完成独立分析。');
      }
      if (run.sourceBatches?.some(batch=>batch.reviewId!==input.reviewId)) {
        throw fail('AUTO_CODING_CODEBOOK_CHANGED','批次使用的码本版本不一致，请建立新版回查。');
      }
      const perMaterial=Boolean(run.protocol.assistant&&input.autoContinue);
      if (input.autoContinue&&!perMaterial) await requireSegmentation(sessionModel,run.id);
      const documents=currentBatchSourceIds(run).map(id=>domain.getDocument(id));
      const materialPlan=perMaterial?await prepareMaterials(run,sessionModel,documents,signal):null;
      signal.throwIfAborted();
      const latest=domain.getState().project;
      if (latest.id!==state.project.id||latest.revision!==input.expectedRevision) {
        throw fail('REVISION_CONFLICT','项目版本已变化，请刷新并重新核对。');
      }
      const executionId=run.sourceBatches?.at(-1)?.id??run.codebookDraftSession??run.id;
      const {question,method,analysisUnit}=run.protocol;
      const sources=documents.map(({id,text})=>({id,text}));
      await autoCoding.runNext({taskId:executionId,researchRunId:run.id,prepareOnly:perMaterial,
        parameters:{sources,question,method,analysisUnit,confirmedReviewId:input.reviewId,...batchLimits,
          ...(materialPlan??(input.autoContinue?{window:{...CONTEXT_WINDOWS,mode:MEANING_SEGMENTATION}}:{}))},
        generate:(payload,context)=>generateResearchBatch(sessionModel,run,payload,context),lookupReceipt:sessionModel.lookupReceipt});
      return status(executionId,run.id);
    }
    if (run.autoCodingTaskId!==taskId) throw fail('AUTO_CODING_TASK_NOT_FOUND','报告没有关联这项自动任务。',404);
    if(action==='retry-failed'){
      const current=await status(taskId,run.id);
      if(!run.isolatedCodebook||!run.protocol.assistant||run.stage==='ready'||!canDeleteResearch(run.id)||
          !['windows-complete','awaiting-review'].includes(current?.stage)||!current.failedDocuments||
          running.has(projectKey(state.project.id,taskId))||current.revision!==input.expectedRevision)
        throw fail('AUTO_CODING_WINDOW_UNAVAILABLE','只可补跑本轮结束后的失败资料。');
      await autoCoding.retryFailed(state.project.id,taskId,run.id);
      return status(taskId,run.id);
    }
    if (action==='recover') {
      if ((await status(taskId,run.id))?.canRecover!==true) {
        throw fail('AUTO_CODING_RECOVERY_UNAVAILABLE','仅缺少本机检查点的未确认任务可以在此重建。');
      }
      const {question,method,analysisUnit}=run.protocol;
      const documents=currentBatchSourceIds(run).map(id=>domain.getDocument(id));
      const sources=documents.map(({id,text})=>({id,text}));
      if(!run.protocol.assistant) validateAutoCodingScope(sources);
      const nextId=randomUUID();
      const materialPlan=run.protocol.assistant?await prepareMaterials(run,sessionModel,documents,signal):null;
      if(!materialPlan)await requireSegmentation(sessionModel,nextId);
      signal.throwIfAborted();
      const latest=domain.getState().project;
      if (latest.id!==state.project.id||latest.revision!==input.expectedRevision) {
        throw fail('REVISION_CONFLICT','项目已变化，请刷新后重试。');
      }
      await autoCoding.runNext({taskId:nextId,researchRunId:run.id,prepareOnly:true,
        parameters:{sources,question,method,analysisUnit,...batchLimits,confirmedReviewId:state.codebookReview.id,
          recoverFrom:taskId,...(materialPlan??{window:{...CONTEXT_WINDOWS,mode:MEANING_SEGMENTATION}})}});
      return status(nextId,run.id);
    }
    if (action==='redo') {
      if (priorRedo) {
        const previous=research.read(priorRedo.result.id,state);
        if (previous.autoCodingTaskId) {
          return {...await status(previous.autoCodingTaskId,previous.id),researchRunId:previous.id,replayed:true};
        }
      }
      throw fail('AUTO_CODING_REDO_UNAVAILABLE','重新全量编码会新建任务。请在单独项目完成独立分析。');
    }
    if (action==='review') return reviewSuggestions(run,taskId,input);
    if (action==='review-all') {
      const current=await status(taskId,run.id);
      if(current?.stage!=='awaiting-review') throw fail('AUTO_CODING_REVIEW_SCOPE','当前没有可采纳的完整批次。');
      return acceptAll(run,input,current.pendingSuggestionIds);
    }
    if (action==='resume') {
      if (hosted && (await autoCoding.readProgress(taskId))?.basis?.splitMode===MEANING_SEGMENTATION) {
        await requireSegmentation(sessionModel,taskId);
      }
      if (input.autoContinue) return status(taskId,run.id);
      await autoCoding.resumeLinkedBatch({taskId,researchRunId:run.id,...batchLimits,
        generate:(payload,context)=>generateResearchBatch(sessionModel,run,payload,context),lookupReceipt:sessionModel.lookupReceipt});
    } else {
      await autoCoding.generateLinkedReport({taskId,researchRunId:run.id,
        dimensions:run.protocol.method==='framework'?input.dimensions:undefined,split:hosted,
        generate:(payload,context)=>sessionModel.generateReport(payload,{...context,assistant:run.protocol.assistant})});
    }
    return autoCoding.readStatus(taskId,{researchRunId:run.id});
  }
  async function removeResearchRun(runId,raw) {
    const parsed=z.strictObject({expectedRevision:revision,requestId:z.uuid(),permanent:z.literal(true).optional()}).safeParse(raw);
    if (!parsed.success) throw fail('INVALID_RESEARCH_INPUT','删除报告请求参数无效。',400);
    const {expectedRevision,requestId,permanent}=parsed.data;
    const state=domain.getState(), key=projectKey(state.project.id,runId);
    const context={channel:'ui',actor:'本机用户',expectedRevision,requestId:(permanent?'purge-research:':'delete-research:')+runId+':'+requestId};
    const cached=domain.getRequestResult(context.channel,context.requestId);
    const purge=async result=>{
      if (!permanent||!purgeResearchArtifacts) return result;
      try {await purgeResearchArtifacts(state.project.id,runId,result.autoCodingTaskId);}
      catch(error) {
        process.stderr.write(`[research deletion] ${error.message}\n`);
        return {...result,cleanupPending:true};
      }
      return {deleted:result.deleted};
    };
    if (cached?.result?.deleted===runId) return purge(cached.result);
    const {autoCodingTaskId,isolatedCodebook}=research.read(runId,state);
    if (preparing.has(key)||removing.has(key)||(permanent&&!canDeleteResearch(runId))||autoCodingTaskId&&
        (running.has(projectKey(state.project.id,autoCodingTaskId))||autoCoding.isActive(autoCodingTaskId))) {
      throw fail('RESEARCH_RUN_BUSY','任务正在自动编码或生成报告，请等这次操作结束后再删除。');
    }
    removing.add(key);
    try {
      const {result}=await workflow.runMutation(permanent?'delete_research_run':isolatedCodebook?'archive_research_run':'delete_memo',{id:runId},{...context,researchWrite:true});
      return await purge(result);
    } finally {removing.delete(key);}
  }
  async function switchVersion(runId,raw,hasOutstanding) {
    const parsed=z.strictObject({expectedRevision:revision,requestId:z.uuid(),versionId:z.uuid().optional()}).safeParse(raw);
    if (!parsed.success) throw fail('INVALID_RESEARCH_INPUT','码本版本切换参数无效。',400);
    const {expectedRevision,requestId,versionId}=parsed.data;
    const state=domain.getState(),key=projectKey(state.project.id,runId);
    const {autoCodingTaskId}=research.read(runId,state);
    const context={channel:'ui',actor:'本机用户',expectedRevision,requestId:'codebook-version:'+runId+':'+requestId,researchWrite:true};
    if (preparing.has(key)||removing.has(key)||!canDeleteResearch(runId)||(autoCodingTaskId&&
        (running.has(projectKey(state.project.id,autoCodingTaskId))||autoCoding.isActive(autoCodingTaskId)))) {
      throw fail('RESEARCH_RUN_BUSY','当前任务仍在运行，请等本次操作结束。');
    }
    removing.add(key);
    try {
      const progress=autoCodingTaskId?await autoCoding.readStatus(autoCodingTaskId,{researchRunId:runId}):null;
      if (progress?.unresolvedBatchCount>0||progress?.reportStatus==='reconcile'||await hasOutstanding(runId)) {
        throw fail('AUTO_CODING_RECONCILE_REQUIRED','请先处理当前版本中尚未结清的模型请求。');
      }
      if (domain.getState().project.id!==state.project.id) throw fail('REVISION_CONFLICT','请重新打开当前研究任务。');
      const {result}=await workflow.runMutation('switch_research_codebook',{id:runId,versionId},context);
      return result;
    } finally {removing.delete(key);}
  }
  async function close() {
    closing=true;
    for(const {controller} of preparing.values())controller.abort(fail('AI_CANCELLED','准备编码已取消。'));
    for(const key of controllers.keys())cancel(key);
    await Promise.allSettled([...running.values(),...[...preparing.values()].map(entry=>entry.job)]);
  }

  return {capabilities,execute,status,reviewResearchRun,removeResearchRun,switchVersion,close,
    isRemovingResearchRun:runId=>removing.has(projectKey(domain.getState().project.id,runId))};
}
