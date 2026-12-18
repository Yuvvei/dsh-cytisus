import {currentBatchSourceIds,batchSourcesChanged} from './research-schema.mjs';
import {randomUUID} from 'node:crypto';
import {fingerprint} from './fingerprint.mjs';
import {codeWithRecovery} from './coding-recovery.mjs';
import {planAutoCodingBatches} from './auto-coding-batches.mjs';
import {planAutoCodingCodebook} from './auto-coding-codebook.mjs';
import {approvedCodebookBindings,isStaleCodebookSuggestion} from './codebook-review.mjs';
import {autoCodingMethodRules} from './auto-coding-methods.mjs';
import {validateAutoCodingFramework} from './auto-coding-method-draft.mjs';
import {planAutoCodingReportParts,checkReportPart,mergeReportParts} from './auto-coding-report-parts.mjs';
import {CODING_PAGE_SIZE} from '../shared/dsh-policy.mjs';
import {materialMode,MAX_CODING_WINDOWS,CONTEXT_WINDOWS,MATERIAL_CODING,LEGACY_MATERIAL} from './auto-coding-scope.mjs';

const fail = (code,message,details) => Object.assign(new Error(message),{code,status:409,...details});
const retryableReply = error=>['AUTO_CODING_SETTLED_INVALID_RESPONSE','AUTO_CODING_BATCH_TOO_LARGE'].includes(error?.code);

// A page is a scheduling boundary only. Window IDs and the evidence set stay global.
// Resume at the first unfinished page, including previously failed windows reopened for retry.
export function nextMaterialWindow(plan,{pendingWindowIds,windowAttempts}){
  const pending=new Set(pendingWindowIds);
  const first=plan.findIndex(batch=>pending.has(batch.entries[0].id));
  if(first<0)throw fail('STALE_AUTO_CODING_PLAN','未找到待处理窗口，请重新核对任务。');
  const end=Math.min(plan.length,(Math.floor(first/CODING_PAGE_SIZE)+1)*CODING_PAGE_SIZE);
  let next=first;
  for(let i=first+1;i<end&&windowAttempts.get(plan[next].entries[0].id);i++){
    const id=plan[i].entries[0].id;
    if(pending.has(id)&&(windowAttempts.get(id)??0)<windowAttempts.get(plan[next].entries[0].id))next=i;
  }
  return plan[next];
}

export function createAutoCodingBatchRunner({domain,workflow,checkpoints,research,monitor}) {
  const active = new Set();
  const activeReports = new Set();
  const taskKey = (projectId,taskId)=>JSON.stringify([projectId,taskId]);
  const codebookHash = codebook=>fingerprint([...codebook.bindings].sort(([a],[b])=>a.localeCompare(b)));

  async function readReceipts(taskId,researchRunId,lookup) {
    const projectId = domain.getState().project.id;
    const progress = await checkpoints.read(projectId,taskId);
    const key = taskKey(projectId,taskId);
    if (domain.getState().project.id!==projectId || progress?.basis?.researchRunId!==researchRunId ||
        !progress) throw fail('AUTO_CODING_TASK_NOT_FOUND','找不到当前研究报告的自动任务。');
    const receipt = async (kind,id)=>({kind,...await lookup({taskId,requestId:id})});
    const receipts = [];
    if (!active.has(key)) {
      for (const id of progress.unresolvedBatchIds) receipts.push(await receipt('batch',id));
    }
    if (!activeReports.has(key) && progress.reportRequest?.status==='started') {
      receipts.push(await receipt('report',progress.reportRequest.id));
    }
    if (!activeReports.has(key)) {
      for (const part of Object.values(progress.reportParts?.parts??{})) {
        if (part.status==='started') receipts.push(await receipt('report',part.id));
      }
    }
    if (domain.getState().project.id!==projectId) throw fail('AUTO_CODING_PROJECT_CHANGED','项目已切换，请重新打开任务。');
    return receipts;
  }

  async function readStatus(taskId,{researchRunId}={}) {
    const projectId = domain.getState().project.id;
    const progress = await checkpoints.read(projectId,taskId);
    const state = domain.getState(researchRunId??progress?.basis?.researchRunId);
    if (state.project.id!==projectId) throw fail('AUTO_CODING_PROJECT_CHANGED','项目已切换，请重新打开自动任务。');
    if (!progress) return null;
    const {basis,completedWindowIds,skippedWindowIds,pendingWindowIds,unresolvedWindowIds,unresolvedBatchIds,suggestionIds} = progress;
    if (researchRunId && basis?.researchRunId!==researchRunId) return null;
    const documents = new Map(state.documents.map(document=>[document.id,document.sha256]));
    const suggestions = new Map(state.suggestions.map(item=>[item.id,item.status]));
    const counts = {pending:0,accepted:0,rejected:0,missing:0};
    for (const id of suggestionIds) {
      counts[suggestions.get(id)??'missing']++;
    }
    let staleReason = !basis?'plan-unavailable':counts.missing?'suggestions-changed':null;
    if (basis?.sources.some(source=>documents.get(source.id)!==source.sha256)) staleReason = 'sources-changed';
    if (researchRunId&&research?.read&&batchSourcesChanged(research.read(researchRunId,state),state.documents)) staleReason='sources-changed';
    if (!staleReason) {
      try {
        if (codebookHash(planAutoCodingCodebook(state,basis.reviewId))!==basis.codebookHash) staleReason = 'codebook-changed';
      } catch(error) {
        if (!['AUTO_CODING_CODEBOOK_CONFIRMATION','AUTO_CODING_CODEBOOK_CHANGED'].includes(error.code)) throw error;
        staleReason = 'codebook-changed';
      }
    }
    const running = active.has(taskKey(projectId,taskId));
    const completed = new Set(completedWindowIds);
    const skipped = new Set(skippedWindowIds);
    const blocked = new Set(unresolvedWindowIds);
    const windows = (basis?.windows??[]).map(window=>({...window,state:completed.has(window.id)||skipped.has(window.id)?'done':
      blocked.has(window.id)?running?'running':'reconciling':'pending'}));
    const stage = staleReason?'stale':running?'running':unresolvedBatchIds.length?'reconcile':pendingWindowIds.length?'paused':
      counts.pending?'awaiting-review':'windows-complete';
    const materials=new Map();
    for(const {documentId,state} of windows){
      const progress=materials.get(documentId)??{total:0,done:0};
      progress.total++;
      if(state==='done')progress.done++;
      materials.set(documentId,progress);
    }
    const materialPercent=materials.size?Math.floor(100*[...materials.values()]
      .reduce((sum,item)=>sum+item.done/item.total,0)/materials.size):0;
    const reportParts = progress.reportParts;
    const reportStatus = reportParts ? (activeReports.has(taskKey(projectId,taskId))?'running':
      Object.values(reportParts.parts).some(part=>part.status==='started')?'reconcile':reportParts.finished?'saved':'rejected'):
      progress.reportRequest?.status==='started'?(activeReports.has(taskKey(projectId,taskId))?'running':'reconcile'):
      progress.reportRequest?.status??null;
    const reasons=new Map(progress.reviewWindows.map(entry=>[entry.id,entry.rejectionCounts]));
    const sourceVersions=new Map(basis?.sources.map(source=>[source.id,source.sha256]));
    const windowsById=new Map(windows.map(window=>[window.id,window]));
    const emptyWindows=progress.emptyWindows.filter(entry=>windowsById.has(entry.id)).map(entry=>{
      const window=windowsById.get(entry.id);
      const sha256=sourceVersions.get(window.documentId);
      return {...window,...entry,sha256:documents.get(window.documentId)===sha256?sha256:null};
    });
    const reviewWindows=(basis?.windows??[]).filter(window=>reasons.has(window.id)).map(window=>{
      const sha256=sourceVersions.get(window.documentId);
      return {...window,counts:reasons.get(window.id),sha256:documents.get(window.documentId)===sha256?sha256:null};
    });
    const segments=new Map();
    const originals=new Map();
    for(const {id,start,end,reason} of progress.discussion??[]){
      const window=windowsById.get(id);
      if(!window||start<window.start||end>window.end||end<=start||end-start>500)continue;
      const {documentId}=window;
      const sha256=sourceVersions.get(documentId);
      if(!sha256||documents.get(documentId)!==sha256)continue;
      if(!originals.has(documentId))originals.set(documentId,domain.getDocument(documentId).text);
      const quote=originals.get(documentId).slice(start,end);
      segments.set(documentId+':'+start+':'+end,{documentId,start,end,sha256,quote,reason});
    }
    return {taskId,revision:state.project.revision,stage,staleReason,counts,windows,reviewWindows,emptyWindows,materialPercent,
      failedDocuments:new Set(emptyWindows.filter(w=>reasons.has(w.id)||w.noCandidateType==='model-failure').map(w=>w.documentId)).size,
      discussionSegments:[...segments.values()],
      validationIssues:progress.validationIssues,
      pendingSuggestionIds:stage==='awaiting-review'?suggestionIds.filter(id=>suggestions.get(id)==='pending'):[],
      coverage:{total:completed.size+skipped.size+pendingWindowIds.length+unresolvedWindowIds.length,
        completed:completed.size+skipped.size,pending:pendingWindowIds.length,
        running:running?unresolvedWindowIds.length:0,reconciling:running?0:unresolvedWindowIds.length},
      unresolvedBatchCount:running?0:unresolvedBatchIds.length,canResume:stage==='paused',
      canRedo:!running&&!unresolvedBatchIds.length&&reportStatus!=='running'&&reportStatus!=='reconcile'&&
        (stage==='stale'||stage==='awaiting-review'||stage==='windows-complete'),
      reportStatus,...(reportParts?{reportProgress:{
        total:reportParts.total,completed:Object.values(reportParts.parts).filter(part=>part.status==='saved').length,
      }}:{})};
  }

  async function runNext({taskId,researchRunId,parameters,generate,lookupReceipt,control,prepareOnly=false}) {
    const state = domain.getState(researchRunId);
    const projectId = state.project.id;
    const literature=Boolean(researchRunId&&research.read(researchRunId,state).protocol.assistant==='literature');
    const material=materialMode(parameters.window?.mode);
    const planCache=control?.planCache??{};
    const plan = planAutoCodingBatches({...parameters,state,literature,completedWindowIds:[],planCache});
    const entries = plan.flatMap(batch=>batch.entries);
    if ((!material||!process.env.CYTISUS_DSH_AI_URL)&&entries.length>MAX_CODING_WINDOWS) throw fail('AUTO_CODING_WINDOW_LIMIT','本次资料超出单个任务的处理上限，请缩小首批范围，完成后再追加资料。');
    const windowIds = entries.map(entry=>entry.id);
    const planHash = fingerprint(windowIds);
    const basis = {reviewId:parameters.confirmedReviewId,
      codebookHash:codebookHash(planAutoCodingCodebook(state,parameters.confirmedReviewId)),
      ...(researchRunId?{researchRunId}:{}),
      ...(parameters.window?.mode?{splitMode:parameters.window.mode}:{}),
      ...(parameters.materialContexts&&Object.keys(parameters.materialContexts).length?{materialContexts:parameters.materialContexts}:{}),
      sources:[...new Map(entries.map(({documentId,sha256})=>[documentId,{id:documentId,sha256}])).values()],
      windows:entries.map(({id,documentId,start,end})=>({id,documentId,start,end})),
    };
    const checkpoint = await checkpoints.advance(projectId,taskId,{action:'initialize',planHash,windowIds,basis});
    if (researchRunId) await research.attachAutoCodingTask({id:researchRunId,taskId,projectId,parameters});
    if (prepareOnly) return checkpoint;
    if (checkpoint.unresolvedBatchIds.length) return {status:'reconcile',...checkpoint};
    if (!checkpoint.pendingWindowIds.length) return {status:'complete',...checkpoint};

    const batch=material?nextMaterialWindow(plan,checkpoint):planAutoCodingBatches({
      ...parameters,state,literature,completedWindowIds:[...checkpoint.completedWindowIds,...checkpoint.skippedWindowIds],
      windowAttempts:checkpoint.windowAttempts})[0];
    const batchId = fingerprint([projectId,taskId,planHash,randomUUID()]);
    await checkpoints.advance(projectId,taskId,{
      action:'begin',planHash,batchId,windowIds:batch.entries.map(entry=>entry.id),
    });

    try {
      const latest = domain.getState(researchRunId);
      const currentPlan = planAutoCodingBatches({...parameters,state:latest,literature,completedWindowIds:[],planCache});
      if (latest.project.id!==projectId || fingerprint(currentPlan.flatMap(item=>item.entries.map(entry=>entry.id)))!==planHash) {
        throw fail('STALE_AUTO_CODING_PLAN','原文或码本已变化，请重新核对任务。');
      }
      const check=async annotate=>{
        const context={requestId:batchId,taskId};
        if(control&&batch.entries.length===1&&checkpoints.readingNotes){
          const windowId=batch.entries[0].id;
          context.readingCache={
            load:async key=>(await checkpoints.readingNotes(projectId,taskId,planHash))
              .find(note=>note.windowId===windowId&&note.key===key),
            save:note=>checkpoints.advance(projectId,taskId,{action:'reading-note',planHash,batchId,note:{...note,windowId}}),
          };
        }
        const results=await codeWithRecovery(batch,payload=>generate(payload,context),control);
        const invalidWindows=results.filter(item=>item.status==='retry').length;
        const invalidCandidates=results.reduce((total,item)=>total+(item.validationIssues??0),0);
        if(invalidWindows||invalidCandidates)annotate?.({code:'AI_CODING_VALIDATION_WARNING',invalidWindows,invalidCandidates,
          rejectionCounts:results.map(item=>item.rejectionCounts)});
        return results;
      };
      const results=await (monitor?monitor.measure('coding.batch',{runId:researchRunId},check):check());
      const windows = [];
      for (const result of results) {
        if (result.status!=='review') continue;
        const suggestionIds = [];
        for (const {documentId,codeId,sha256,start,end,quote,rationale,sceneBasis} of result.candidates) {
          const current = domain.getState(researchRunId);
          if (current.project.id!==projectId ||
              !current.documents.some(item=>item.id===documentId&&item.sha256===sha256)) {
            throw fail('STALE_AUTO_CODING_PLAN','原文或项目已变化，请先核对批次回执。');
          }
          const requestId = 'auto-coding:'+fingerprint([projectId,taskId,planHash,documentId,sha256,codeId,start,end,...(sceneBasis?[sceneBasis]:[])]);
          const saved = domain.getRequestResult('agent',requestId);
          let suggestion=saved?.result;
          if (!suggestion) {
            try {
              ({result:suggestion}=await workflow.runMutation('propose_coding',{documentId,codeId,start,end,quote,
                ...(sceneBasis?{sceneBasis}:{}),rationale},{channel:'agent',actor:'应用内自动编码',requestId,
                ...(researchRunId&&research.read(researchRunId,current).isolatedCodebook?
                  {researchRunId,codingWriteBasis:{projectId,reviewId:parameters.confirmedReviewId,taskId,documentId,sha256}}:
                  {expectedRevision:current.project.revision})}));
            } catch(error) {
              if (error.code!=='DUPLICATE_SUGGESTION') throw error;
              const latest=domain.getState(researchRunId);
              if (latest.project.id!==projectId) throw error;
              const bindings=approvedCodebookBindings(latest.codebookReview,latest.codes);
              suggestion=latest.suggestions.find(item=>item.status==='pending'&&fingerprint(item.sceneBasis??null)===fingerprint(sceneBasis??null)&&
                item.documentId===documentId&&item.codeId===codeId&&item.start===start&&item.end===end&&item.text===quote&&
                !isStaleCodebookSuggestion(item,latest.codebookReview,bindings));
              if (!suggestion) throw error;
            }
          }
          if (!domain.getState(researchRunId).suggestions.some(item=>item.id===suggestion.id)) {
            throw fail('AUTO_CODING_SUGGESTION_CHANGED','已记录的建议已移除，请核对批次回执。');
          }
          suggestionIds.push(suggestion.id);
        }
        windows.push({id:result.windowId,suggestionIds,...(result.validationIssues?{validationIssues:result.validationIssues,rejectionCounts:result.rejectionCounts}:{}),
          ...(result.discussion?{discussion:result.discussion}:{}),
          ...(result.noCandidateReason?{noCandidateReason:result.noCandidateReason,
            ...(result.noCandidateType?{noCandidateType:result.noCandidateType}:{})}:{})});
      }
      const saved = await checkpoints.advance(projectId,taskId,{action:'finish',planHash,batchId,windows});
      return {status:saved.pendingWindowIds.length?'more':'complete',batchId,...saved};
    } catch(error) {
      const denied=error?.code==='AUTO_CODING_RESERVATION_DENIED'&&lookupReceipt
        ?await Promise.resolve().then(()=>lookupReceipt({taskId,requestId:batchId})).catch(()=>null):null;
      if (error?.code==='AUTO_CODING_BATCH_RESPONSE'||error?.diagnostic==='window-capacity') {
        await checkpoints.advance(projectId,taskId,{action:'finish',planHash,batchId,windows:[]});
        throw fail('AUTO_CODING_SETTLED_INVALID_RESPONSE','已收到批次回执，但格式无效。可以安全重试。',{cause:error});
      }
      if ((control&&error.code==='AI_CANCELLED')||retryableReply(error)||error?.code==='IDENTITY_REQUIRED'||
          (process.env.CYTISUS_DSH_AI_URL&&!lookupReceipt&&error?.code?.startsWith('AI_'))||
          (denied?.status==='unrecorded'||denied?.status==='released')) {
        await checkpoints.advance(projectId,taskId,{action:'finish',planHash,batchId,windows:[]});
        throw error;
      }
      // Keep the durable start record when delivery or local storage is uncertain.
      throw fail('AUTO_CODING_BATCH_RECONCILIATION_REQUIRED','批次没有完整回执，核对前不会重发。',
        {batchId,cause:error});
    }
  }

  async function generateReportParts({projectId,taskId,researchRunId,reviewId,suggestionIds,planHash,prepared,
    dimensions,payload,parts,existing,generate}) {
    const step = (action,reportId,rest={})=>checkpoints.advance(projectId,taskId,{action,planHash,reportId,...rest});
    const saveId = id=>fingerprint(['finish-auto-coding-report',projectId,taskId,id]);
    if (existing&&!existing.finished&&Object.values(existing.parts).filter(part=>part.status==='saved').length===existing.total) {
      const recovered = research.readAutoCodingMethodDraftReceipt(researchRunId,saveId(existing.id));
      if (recovered) {
        await step('finish-report-parts',existing.id);
        return recovered;
      }
    }
    const reportId = fingerprint(['auto-coding-report-parts',prepared.basis,parts]);
    const prior = existing?.id===reportId?existing.parts:{};
    const assertCurrent = ()=>{
      if (domain.getState().project.id!==projectId ||
          fingerprint(research.prepareAutoCodingMethodDraft(researchRunId,reviewId,suggestionIds).basis)!==fingerprint(prepared.basis)) {
        throw fail('STALE_AUTO_CODING_REPORT_DRAFT','报告依据已变化，请重新检查。');
      }
    };
    await step('plan-report-parts',reportId,{total:parts.length,...(dimensions?{dimensions}:{})});
    const candidates = [];
    for (const [index,part] of parts.entries()) {
      assertCurrent();
      const previous = prior[index];
      if (previous?.status==='saved') {
        candidates.push(checkReportPart(previous.candidate,part));
        continue;
      }
      const requestId = fingerprint(['auto-coding-report-part',projectId,taskId,reportId,index,previous?.id??null]);
      const request = {index,requestId};
      await step('begin-report-part',reportId,request);
      let candidate;
      let sent = false;
      try {
        assertCurrent();
        sent = true;
        candidate = checkReportPart(await generate(part,{taskId,requestId}),part);
      } catch(error) {
        if (!sent||retryableReply(error)||['AUTO_CODING_RESERVATION_DENIED','INVALID_AUTO_CODING_REPORT_DRAFT'].includes(error?.code)) {
          await step('finish-report-part',reportId,request);
        }
        throw error;
      }
      await step('finish-report-part',reportId,{...request,candidate});
      candidates.push(candidate);
    }
    assertCurrent();
    const draft = await research.saveAutoCodingMethodDraft({id:researchRunId,reviewId,suggestionIds,basis:prepared.basis,
      dimensions,candidate:mergeReportParts(candidates,payload),requestId:saveId(reportId),batched:true});
    await step('finish-report-parts',reportId);
    return draft;
  }

  async function generateLinkedReport({taskId,researchRunId,dimensions,generate,split=false}) {
    if (typeof generate!=='function') throw fail('AUTO_CODING_REPORT_UNAVAILABLE','报告生成服务尚未配置。');
    const projectId = domain.getState().project.id;
    const key = taskKey(projectId,taskId);
    if (active.has(key)||activeReports.has(key)) throw fail('AUTO_CODING_TASK_RUNNING','该任务已有请求正在执行。');
    const status = await readStatus(taskId,{researchRunId});
    if (domain.getState().project.id!==projectId) throw fail('AUTO_CODING_PROJECT_CHANGED','项目已切换。');
    if (active.has(key)||activeReports.has(key)) throw fail('AUTO_CODING_TASK_RUNNING','该任务已有请求正在执行。');
    if (status?.stage!=='windows-complete') {
      throw fail('AUTO_CODING_REPORT_NOT_READY','窗口须全部完成，建议须全部处理，批次须完成对账。');
    }
    activeReports.add(key);
    try {
      const {basis,suggestionIds,planHash,reportRequest,reportParts} = await checkpoints.read(projectId,taskId);
      if (reportRequest?.status==='started'||Object.values(reportParts?.parts??{}).some(part=>part.status==='started')) {
        throw fail('AUTO_CODING_REPORT_RECONCILIATION_REQUIRED','上一份报告请求结果未确认，暂不能重发。');
      }
      if (domain.getState().project.id!==projectId) throw fail('AUTO_CODING_PROJECT_CHANGED','项目已切换。');
      const run = research.read(researchRunId);
      if (run.autoCodingTaskId!==taskId || run.stage==='ready') {
        throw fail('AUTO_CODING_RESEARCH_MISMATCH','请选中任务关联的报告草稿。');
      }
      if (run.protocol.method==='framework') {
        const {bindings} = planAutoCodingCodebook(domain.getState(researchRunId),basis.reviewId);
        dimensions = dimensions??reportParts?.dimensions??run.report.methodReview?.dimensions;
        if (!dimensions?.length) throw fail('AUTO_CODING_FRAMEWORK_DIMENSIONS_REQUIRED','请先确认框架维度及其正反编码。');
        dimensions = validateAutoCodingFramework(dimensions,run.protocol.sourceIds.length,bindings);
      }
      const byDocument = new Map(basis.sources.map(({id,sha256})=>[id,{documentId:id,sha256,ranges:[]}]));
      for (const {documentId,start,end} of basis.windows) byDocument.get(documentId).ranges.push([start,end]);
      if (run.completion.missingDocumentIds.length) {
        const notes = new Map(run.reading.map(item=>[item.documentId,item.note]));
        const reading = [...byDocument.values()].map(item=>({...item,note:notes.get(item.documentId)??'自动编码窗口已处理。'}));
        await research.update({id:researchRunId,reading,expectedRevision:run.revision},{channel:'agent',actor:'应用内自动编码'},{scopeAutoReport:true});
      }
      const reviewId = basis.reviewId;
      const prepared = research.prepareAutoCodingMethodDraft(researchRunId,reviewId,suggestionIds);
      const payload = {protocol:prepared.protocol,evidence:prepared.evidence,codes:prepared.codes,
        rules:autoCodingMethodRules(prepared.protocol.method),...(dimensions?{dimensions}:{})};
      const parts = split?planAutoCodingReportParts(payload):null;
      if (parts) return await generateReportParts({projectId,taskId,researchRunId,reviewId,suggestionIds,planHash,prepared,
        dimensions,payload,parts,existing:reportParts,generate});
      const requestId = fingerprint(['auto-coding-report',projectId,taskId,prepared.basis,dimensions??null,
        ...(reportRequest?.status==='rejected'?[reportRequest.id]:[])]);
      await checkpoints.advance(projectId,taskId,{action:'begin-report',planHash,requestId});
      try {
        if (domain.getState().project.id!==projectId ||
            fingerprint(research.prepareAutoCodingMethodDraft(researchRunId,reviewId,suggestionIds).basis)!==fingerprint(prepared.basis)) {
          throw fail('STALE_AUTO_CODING_REPORT_DRAFT','报告依据已变化，请重新检查。');
        }
      } catch(error) {
        await checkpoints.advance(projectId,taskId,{action:'cancel-unsent-report',planHash,requestId});
        throw error;
      }
      try {
        const candidate = await generate(payload,{taskId,requestId});
        if (domain.getState().project.id!==projectId) throw fail('AUTO_CODING_PROJECT_CHANGED','项目已切换，未保存报告。');
        const draft = await research.saveAutoCodingMethodDraft({id:researchRunId,reviewId,suggestionIds,
          basis:prepared.basis,dimensions,candidate});
        await checkpoints.advance(projectId,taskId,{action:'save-report',planHash,requestId});
        return draft;
      } catch(error) {
        if (retryableReply(error)||['INVALID_AUTO_CODING_REPORT_DRAFT','RESEARCH_RUN_TOO_LARGE'].includes(error?.code)) {
          await checkpoints.advance(projectId,taskId,{action:'reject-report',planHash,requestId});
        }
        throw error;
      }
    } finally {activeReports.delete(key);}
  }

  async function executeNext(input) {
    const key = taskKey(domain.getState().project.id,input.taskId);
    if (active.has(key)||activeReports.has(key)) throw fail('AUTO_CODING_TASK_RUNNING','该任务已有请求正在执行。');
    active.add(key);
    try {return await runNext(input);}
    finally {active.delete(key);}
  }

  async function resumeLinkedBatch({taskId,researchRunId,generate,lookupReceipt,maxWindows,control}) {
    const projectId = domain.getState().project.id;
    const status = await readStatus(taskId,{researchRunId});
    if (!status?.canResume) throw fail('AUTO_CODING_TASK_CANNOT_RESUME','当前没有可安全补跑的窗口。');
    const {basis} = await checkpoints.read(projectId,taskId);
    if (domain.getState().project.id!==projectId) throw fail('AUTO_CODING_PROJECT_CHANGED','项目已切换。');
    const run = research.read(researchRunId);
    if (run.autoCodingTaskId!==taskId || run.stage==='ready') {
      throw fail('AUTO_CODING_RESEARCH_MISMATCH','请选中任务关联的报告草稿。');
    }
    if (batchSourcesChanged(run,domain.getState().documents)) throw fail("STALE_AUTO_CODING_PLAN","资料已变化，请建立新版回查。");
    const {question,method,analysisUnit}=run.protocol;
    const sourceIds=currentBatchSourceIds(run);
    const sources = sourceIds.map(id=>({id,text:domain.getDocument(id).text}));
    return executeNext({taskId,researchRunId,generate,lookupReceipt,control,parameters:{
      sources,question,method,analysisUnit,confirmedReviewId:basis.reviewId,maxWindows,
      ...(basis.splitMode?{window:basis.splitMode===MATERIAL_CODING.mode?MATERIAL_CODING:basis.splitMode===LEGACY_MATERIAL.mode?LEGACY_MATERIAL:{...CONTEXT_WINDOWS,mode:basis.splitMode}}:{}),
      ...(basis.materialContexts?{materialContexts:basis.materialContexts}:{}),
    }});
  }

  return {
    runNext:executeNext,resumeLinkedBatch,
    async retryFailed(projectId,taskId,runId){
      const progress=await checkpoints.read(projectId,taskId);
      if(!progress||progress.basis?.researchRunId!==runId||domain.getState().project.id!==projectId||
        active.has(taskKey(projectId,taskId))||activeReports.has(taskKey(projectId,taskId)))
        throw fail('AUTO_CODING_WINDOW_UNAVAILABLE','本次进度已改变，请刷新。');
      await checkpoints.advance(projectId,taskId,{action:'retry-failed',planHash:progress.planHash});
    },
    generateLinkedReport:input=>monitor?monitor.measure('coding.report',{runId:input.researchRunId},()=>generateLinkedReport(input)):
      generateLinkedReport(input),
    readStatus,readReceipts,
    isActive(taskId) {
      const key=taskKey(domain.getState().project.id,taskId);
      return active.has(key)||activeReports.has(key);
    },
    readProgress:taskId=>checkpoints.read(domain.getState().project.id,taskId),
  };
}
