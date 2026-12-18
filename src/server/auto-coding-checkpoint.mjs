import {artifactFiles} from './artifact-files.mjs';
import {materialMode,MAX_CODING_WINDOWS,MAX_WINDOW_SUGGESTIONS,MAX_WINDOW_REJECTIONS} from './auto-coding-scope.mjs';
import {z} from 'zod';
import {constants} from 'node:fs';
import {lstat,mkdir,open,rename,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {candidateSchema,frameworkScope} from './auto-coding-method-draft.mjs';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const windowIds = z.array(hash).min(1);
const completedWindows = z.array(z.strictObject({id:hash,suggestionIds:z.array(z.uuid()).max(MAX_WINDOW_SUGGESTIONS),
  noCandidateReason:z.string().trim().min(1).max(400).optional(),
  discussion:z.array(z.strictObject({start:z.int().nonnegative(),end:z.int().positive(),reason:z.string().min(1).max(400)})).max(3).optional(),
  noCandidateType:z.enum(['codebook-gap','model-failure']).optional(),
  validationIssues:z.number().int().positive().max(10000).optional(),
  rejectionCounts:z.partialRecord(z.enum(['anchor','question','boundary','code','evidence','unknown']),z.int().positive().max(MAX_WINDOW_REJECTIONS)).optional()})).max(4);
const basis = z.strictObject({
  reviewId:z.uuid(),codebookHash:hash,
  researchRunId:z.uuid().optional(),
  splitMode:z.enum(['turns-v1','meaning-v1','material-v1','material-v2']).optional(),
  materialContexts:z.record(z.uuid(),z.string().max(4000)).optional(),
  sources:z.array(z.strictObject({id:z.uuid(),sha256:hash})).min(1).max(500),
  windows:z.array(z.strictObject({id:hash,documentId:z.uuid(),start:z.number().int().nonnegative(),end:z.number().int().positive()})),
});
const reportRequest = z.strictObject({id:hash,status:z.enum(['started','saved','rejected'])});
const partIndex = z.number().int().min(0).max(49);
const partState = z.discriminatedUnion('status',[
  z.strictObject({id:hash,status:z.literal('started')}),
  z.strictObject({id:hash,status:z.literal('rejected')}),
  z.strictObject({id:hash,status:z.literal('saved'),candidate:candidateSchema}),
]);
const reportPartsSchema = z.strictObject({id:hash,total:z.number().int().min(1).max(50),finished:z.boolean(),
  dimensions:frameworkScope.optional(),
  parts:z.record(z.string().regex(/^(?:[0-9]|[1-4][0-9])$/),partState)});
// A few pending independent readings (original window and reduced retries).
// Keep offsets, not another copy of the source. Drop with the window receipt.
const readingNote=z.strictObject({windowId:hash,key:hash,summary:z.string().min(1).max(1800),
  ranges:z.array(z.tuple([z.int().nonnegative(),z.int().positive()])).max(6)});
const stored = z.strictObject({planHash:hash,readingNotes:z.array(readingNote).max(6).optional(),windowIds,basis:basis.optional(),reportRequest:reportRequest.optional(),
  reportParts:reportPartsSchema.optional(),batches:z.record(hash,z.strictObject({
  windowIds:windowIds.max(4),completed:completedWindows.optional(),
}))});
const input = z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('initialize'),planHash:hash,windowIds,basis:basis.optional()}),
  z.strictObject({action:z.literal('reading-note'),planHash:hash,batchId:hash,note:readingNote}),
  z.strictObject({action:z.literal('retry-failed'),planHash:hash}),
  z.strictObject({action:z.literal('begin'),planHash:hash,batchId:hash,windowIds:windowIds.max(4)}),
  z.strictObject({action:z.literal('finish'),planHash:hash,batchId:hash,windows:completedWindows}),
  z.strictObject({action:z.literal('begin-report'),planHash:hash,requestId:hash}),
  z.strictObject({action:z.literal('save-report'),planHash:hash,requestId:hash}),
  z.strictObject({action:z.literal('reject-report'),planHash:hash,requestId:hash}),
  z.strictObject({action:z.literal('cancel-unsent-report'),planHash:hash,requestId:hash}),
  z.strictObject({action:z.literal('plan-report-parts'),planHash:hash,reportId:hash,total:reportPartsSchema.shape.total,
    dimensions:frameworkScope.optional()}),
  z.strictObject({action:z.literal('begin-report-part'),planHash:hash,reportId:hash,index:partIndex,requestId:hash}),
  z.strictObject({action:z.literal('finish-report-part'),planHash:hash,reportId:hash,index:partIndex,requestId:hash,candidate:candidateSchema.optional()}),
  z.strictObject({action:z.literal('finish-report-parts'),planHash:hash,reportId:hash}),
]);
const fail = (code,message) => Object.assign(new Error(message),{code,status:409});
const distinct = items=>new Set(items).size===items.length;

export function advanceAutoCodingCheckpoint(current,raw) {
  const parsed = input.safeParse(raw);
  if (!parsed.success) throw fail('INVALID_AUTO_CODING_CHECKPOINT','自动编码检查点格式无效。');
  const step = parsed.data;
  if (current && current.planHash!==step.planHash) {
    throw fail('STALE_AUTO_CODING_PLAN','任务选材、码本或分窗已变化，请核对后重新规划。');
  }
  if (step.action==='initialize') {
    if(step.windowIds.length>MAX_CODING_WINDOWS&&!materialMode(step.basis?.splitMode))
      throw fail('AUTO_CODING_WINDOW_LIMIT','旧版计划最多支持 500 个窗口。');
    if (!distinct(step.windowIds)) throw fail('INVALID_AUTO_CODING_CHECKPOINT','计划内窗口 ID 重复。');
    if (current && JSON.stringify(current.windowIds)!==JSON.stringify(step.windowIds)) {
      throw fail('STALE_AUTO_CODING_PLAN','任务窗口列表已发生变化。');
    }
    if (step.basis && (step.basis.windows.length!==step.windowIds.length ||
        step.basis.windows.some((window,index)=>window.id!==step.windowIds[index]))) {
      throw fail('INVALID_AUTO_CODING_CHECKPOINT','计划的窗口定位与窗口列表不一致。');
    }
    if (current) {
      if (current.basis && step.basis && JSON.stringify(current.basis)!==JSON.stringify(step.basis)) {
        throw fail('STALE_AUTO_CODING_PLAN','任务证据版本已变化。');
      }
      return current.basis||!step.basis?current:{...current,basis:step.basis};
    }
    return {planHash:step.planHash,windowIds:step.windowIds,batches:{},...(step.basis?{basis:step.basis}:{})};
  }
  if (!current) throw fail('AUTO_CODING_PLAN_REQUIRED','请先建立自动编码计划。');
  if ('reportId' in step) {
    const report = current.reportParts;
    const started = Object.values(report?.parts??{}).some(part=>part.status==='started');
    if (step.action==='plan-report-parts') {
      const progress = readAutoCodingCheckpoint(current);
      if (progress.pendingWindowIds.length||progress.unresolvedWindowIds.length) {
        throw fail('AUTO_CODING_REPORT_NOT_READY','还有窗口未完成或待对账。');
      }
      if (report?.id===step.reportId && report.total===step.total) return current;
      if (started||current.reportRequest?.status==='started') {
        throw fail('AUTO_CODING_REPORT_RECONCILIATION_REQUIRED','之前的报告请求结果未确认，暂不能重发。');
      }
      const {reportRequest:unused,...base} = current;
      return {...base,reportParts:{id:step.reportId,total:step.total,finished:false,parts:{},
        ...(step.dimensions?{dimensions:step.dimensions}:{})}};
    }
    if (report?.id!==step.reportId || report.finished) {
      throw fail('AUTO_CODING_REPORT_RECEIPT_CHANGED','分批报告版本已变化。');
    }
    if (step.action==='finish-report-parts') {
      if (Object.values(report.parts).filter(part=>part.status==='saved').length!==report.total) {
        throw fail('AUTO_CODING_REPORT_NOT_READY','仍有报告批次未保存。');
      }
      return {...current,reportParts:{...report,finished:true}};
    }
    if (step.index>=report.total) throw fail('AUTO_CODING_REPORT_RECEIPT_CHANGED','批次超出报告范围。');
    const previous = report.parts[step.index];
    let part;
    if (step.action==='begin-report-part') {
      if (started||previous?.status==='saved'||previous?.id===step.requestId) {
        throw fail('AUTO_CODING_REPORT_RECONCILIATION_REQUIRED','报告批次已提交，请核对回执。');
      }
      part={id:step.requestId,status:'started'};
    } else {
      if (previous?.status!=='started'||previous.id!==step.requestId) {
        throw fail('AUTO_CODING_REPORT_RECEIPT_CHANGED','回执不属于当前报告批次。');
      }
      part=step.candidate?{id:step.requestId,status:'saved',candidate:step.candidate}:{id:step.requestId,status:'rejected'};
    }
    return {...current,reportParts:{...report,parts:{...report.parts,[step.index]:part}}};
  }
  if (step.action==='begin-report') {
    const progress = readAutoCodingCheckpoint(current);
    if (progress.pendingWindowIds.length || progress.unresolvedWindowIds.length) {
      throw fail('AUTO_CODING_REPORT_NOT_READY','还有窗口未完成或待对账。');
    }
    if (current.reportRequest?.status==='started'||Object.values(current.reportParts?.parts??{}).some(part=>part.status==='started')) {
      throw fail('AUTO_CODING_REPORT_RECONCILIATION_REQUIRED','上一份报告请求结果未确认，暂不能重发。');
    }
    if (current.reportRequest?.id===step.requestId) {
      throw fail('AUTO_CODING_REPORT_ALREADY_SAVED','这次请求的草稿已经保存。');
    }
    const {reportParts:unused,...base} = current;
    return {...base,reportRequest:{id:step.requestId,status:'started'}};
  }
  if (step.action==='save-report') {
    if (current.reportRequest?.id!==step.requestId) {
      throw fail('AUTO_CODING_REPORT_RECEIPT_CHANGED','报告回执不属于当前请求。');
    }
    return {...current,reportRequest:{id:step.requestId,status:'saved'}};
  }
  if (step.action==='reject-report') {
    if (current.reportRequest?.id!==step.requestId || current.reportRequest.status!=='started') {
      throw fail('AUTO_CODING_REPORT_RECEIPT_CHANGED','拒绝回执不属于当前报告请求。');
    }
    return {...current,reportRequest:{id:step.requestId,status:'rejected'}};
  }
  if (step.action==='cancel-unsent-report') {
    if (current.reportRequest?.id!==step.requestId || current.reportRequest.status!=='started') {
      throw fail('AUTO_CODING_REPORT_RECEIPT_CHANGED','取消记录不属于当前报告请求。');
    }
    const {reportRequest:unused,...next} = current;
    return next;
  }
  if(step.action==='retry-failed'){
    const progress=readAutoCodingCheckpoint(current);
    if(!materialMode(current.basis?.splitMode)||progress.unresolvedBatchIds.length||progress.pendingWindowIds.length)
      throw fail('AUTO_CODING_WINDOW_UNAVAILABLE','请等待本轮结束后再补跑。');
    const batches={...current.batches};
    let changed=false;
    for(const [id,batch] of Object.entries(batches)){
      const result=batch.completed?.[0];
      if(batch.windowIds.length===1&&result?.noCandidateReason&&(result.rejectionCounts||result.noCandidateType==='model-failure')&&!result.suggestionIds.length){
        delete batches[id];
        changed=true;
      }
    }
    if(!changed)throw fail('AUTO_CODING_WINDOW_UNAVAILABLE','没有可补跑的失败片段。');
    return {...current,batches};
  }
  const batch = current.batches[step.batchId];
  if (step.action==='begin') {
    if (batch) throw fail('AUTO_CODING_BATCH_ALREADY_STARTED','批次已有提交记录，请先核对回执。');
    if (Object.keys(current.batches).length>=(materialMode(current.basis?.splitMode)?Math.max(2000,current.windowIds.length*4):500)) throw fail('AUTO_CODING_CHECKPOINT_FULL','任务已达到批次记录上限，须结束此任务。');
    const pending = new Set(readAutoCodingCheckpoint(current).pendingWindowIds);
    if (!distinct(step.windowIds) || step.windowIds.some(id=>!pending.has(id))) {
      throw fail('AUTO_CODING_WINDOW_UNAVAILABLE','该批有窗口未列入计划、已完成或仍待对账。');
    }
    return {...current,batches:{...current.batches,[step.batchId]:{windowIds:step.windowIds}}};
  }

  if (!batch) throw fail('AUTO_CODING_BATCH_NOT_STARTED','缺少对应的已提交批次。');
  if(step.action==='reading-note'){
    if(batch.completed||!batch.windowIds.includes(step.note.windowId)){
      throw fail('INVALID_AUTO_CODING_CHECKPOINT','阅读记录不属于当前编码窗口。');
    }
    const notes=(current.readingNotes??[]).filter(item=>item.key!==step.note.key);
    return {...current,readingNotes:[...notes,step.note].slice(-6)};
  }
  const finishedIds = step.windows.map(window=>window.id);
  if (!distinct(finishedIds) || step.windows.some(window=>!distinct(window.suggestionIds)) ||
      finishedIds.some(id=>!batch.windowIds.includes(id))) {
    throw fail('INVALID_AUTO_CODING_CHECKPOINT','回执窗口或建议重复，或超出批次。');
  }
  if (batch.completed) {
    if (JSON.stringify(batch.completed)===JSON.stringify(step.windows)) return current;
    throw fail('AUTO_CODING_BATCH_RECEIPT_CHANGED','已有不同的批次回执，请先核对。');
  }
  const next={...current,batches:{...current.batches,[step.batchId]:{...batch,completed:step.windows}}};
  if(next.readingNotes&&finishedIds.length){
    const pending=new Set(readAutoCodingCheckpoint(next).pendingWindowIds);
    next.readingNotes=next.readingNotes.filter(item=>pending.has(item.windowId));
    if(!next.readingNotes.length)delete next.readingNotes;
  }
  return next;
}

export function readAutoCodingCheckpoint(checkpoint) {
  const windows = Object.values(checkpoint.batches).flatMap(batch=>batch.completed??[]);
  const completedWindowIds = windows.map(window=>window.id);
  const unresolvedBatchIds = Object.entries(checkpoint.batches).filter(([,batch])=>!batch.completed).map(([id])=>id);
  const unresolvedWindowIds = unresolvedBatchIds.flatMap(id=>checkpoint.batches[id].windowIds);
  const locked = new Set([...completedWindowIds,...unresolvedWindowIds]);
  // A no-candidate result with rejections records a local validation failure, not a model decision.
  const failedWindows = new Set(windows.filter(window=>window.noCandidateReason&&(window.rejectionCounts||window.noCandidateType==='model-failure')).map(window=>window.id));
  const planned = checkpoint.basis?.windows??[];
  const skippedDocuments = new Set(planned.filter(window=>failedWindows.has(window.id)).map(window=>window.documentId));
  const skippedWindowIds = planned.filter(window=>skippedDocuments.has(window.documentId)&&!locked.has(window.id)).map(window=>window.id);
  for (const id of skippedWindowIds) locked.add(id);
  const windowAttempts = new Map();
  for (const batch of Object.values(checkpoint.batches)) {
    if (!batch.completed) continue;
    for (const id of batch.windowIds) {
      if (!locked.has(id)) windowAttempts.set(id,(windowAttempts.get(id)??0)+1);
    }
  }
  return {completedWindowIds,skippedWindowIds,unresolvedBatchIds,unresolvedWindowIds,pendingWindowIds:checkpoint.windowIds.filter(id=>!locked.has(id)),
    windowAttempts,
    discussion:windows.flatMap(window=>(window.discussion??[]).map(item=>({...item,id:window.id}))),
    emptyWindows:windows.filter(window=>window.noCandidateReason).map(({id,noCandidateReason,noCandidateType})=>({id,noCandidateReason,noCandidateType})),
    reviewWindows:windows.filter(window=>window.rejectionCounts).map(({id,rejectionCounts})=>({id,rejectionCounts})),
    validationIssues:windows.reduce((sum,window)=>sum+(window.validationIssues??0),0),
    suggestionIds:[...new Set(windows.flatMap(window=>window.suggestionIds))]};
}

/** One store per workspace process. Checkpoints are local and do not travel in a project export. */
export function createAutoCodingCheckpointStore(dataDir) {
  const directory = join(dataDir,'auto-coding-checkpoints');
  const uuid = z.uuid();
  const pathFor = (projectId,taskId) => {
    if (!uuid.safeParse(projectId).success || !uuid.safeParse(taskId).success) {
      throw fail('INVALID_AUTO_CODING_CHECKPOINT','项目和任务须使用有效标识。');
    }
    return join(directory,`${projectId}-${taskId}.json`);
  };
  const guardDirectory = async()=> {
    if (!(await lstat(directory)).isDirectory()) throw fail('INVALID_AUTO_CODING_CHECKPOINT','检查点目录不可用。');
  };
  async function read(projectId,taskId) {
    const path = pathFor(projectId,taskId);
    try {
      await guardDirectory();
      const file = await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
      try {
        if (!(await file.stat()).isFile()) throw fail('INVALID_AUTO_CODING_CHECKPOINT','检查点不是常规文件。');
        return stored.parse(JSON.parse(await file.readFile('utf8')));
      } finally {await file.close();}
    } catch(error) {
      if (error.code==='ENOENT') return null;
      throw error;
    }
  }
  let pending = Promise.resolve();
  async function save(projectId,taskId,step) {
    const path = pathFor(projectId,taskId);
    const current = await read(projectId,taskId);
    const next = advanceAutoCodingCheckpoint(current,step);
    if (next===current) return readAutoCodingCheckpoint(next);
    await mkdir(directory,{mode:0o700,recursive:true});
    await guardDirectory();
    const temp = join(directory,randomUUID()+'.tmp');
    try {
      const handle = await open(temp,'wx',0o600);
      try {
        await handle.writeFile(JSON.stringify(next),'utf8');
        await handle.sync();
      } finally {await handle.close();}
      await rename(temp,path);
    } finally {await rm(temp,{force:true});}
    return readAutoCodingCheckpoint(next);
  }
  async function removeArtifacts(projectId,runId,linkedTaskId) {
    for (const entry of await artifactFiles(directory)) {
      if (!entry.isFile()||!entry.name.startsWith(projectId+'-')) continue;
      const [taskId]=entry.name.slice(projectId.length+1).match(/^[a-f0-9-]{36}(?=\.json$)/)??[];
      if (taskId&&(taskId===linkedTaskId||(await read(projectId,taskId))?.basis?.researchRunId===runId)) {
        await rm(pathFor(projectId,taskId),{force:true});
      }
    }
  }
  return {removeArtifacts,
    async readingNotes(projectId,taskId,planHash) {
      const entry=await read(projectId,taskId);
      return entry?.planHash===planHash?entry.readingNotes??[]:[];
    },
    async read(projectId,taskId) {
      const entry = await read(projectId,taskId);
      return entry?{planHash:entry.planHash,...readAutoCodingCheckpoint(entry),basis:entry.basis,
        reportRequest:entry.reportRequest,reportParts:entry.reportParts}:null;
    },
    advance(projectId,taskId,step) {
      const run = pending.then(()=>save(projectId,taskId,step));
      pending = run.catch(()=>{});
      return run;
    },
  };
}
