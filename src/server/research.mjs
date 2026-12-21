import {MAX_UNRESOLVED} from '../shared/report-limits.mjs';
import {fingerprint} from './fingerprint.mjs';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {checkResearchMethodReview} from './research-method-review.mjs';
import {buildAutoCodingMethodDraft} from './auto-coding-method-draft.mjs';
import {planAutoCodingCodebook} from './auto-coding-codebook.mjs';
import {validateAutoCodingScope,preflightMaterials} from './auto-coding-scope.mjs';
import {acceptedAutoCodingEvidence, fingerprintApprovedCodebook, fingerprintAutoCodingReportInputs} from './auto-coding-report-inputs.mjs';
import {
  RESEARCH_FORMAT, RESEARCH_BODY_LIMIT, parseResearchRunBody,
  createResearchRunSchema, updateResearchRunSchema, repairResearchScopeSchema, researchReportSchema,
  readingSchema, distinctFindingCodes, researchProtocolSchema, appendResearchSourcesSchema, currentBatchSourceIds, batchSourcesChanged,
} from './research-schema.mjs';

export { RESEARCH_FORMAT };
const fail = (code, message, status = 400) => Object.assign(new Error(message), {code, status});
const taskIdSchema = z.uuid();

export function serializeResearchRunBody(data, input) {
  return JSON.stringify({...data,requestSignature:fingerprint(input)});
}

function parse(schema, input) {
  const value = schema.safeParse(input);
  if (!value.success) throw fail('INVALID_RESEARCH_INPUT', value.error.issues.map(i=>i.path.join('.')+': '+i.message).join('; '));
  return value.data;
}

function bodyFor(memo) {
  return parseResearchRunBody(memo.body);
}

export function researchInputsHash(state, researchMemoIds) {
  return fingerprint({
    documents:state.documents.map(({formattingHash,...item})=>item),
    codes:state.codes.map(({referenceCount,...item})=>item),
    codings:state.codings,
    suggestions:state.suggestions,
    cases:state.cases,
    frameworkMatrices:[],
    ...(state.scenes?.length ? {scenes:state.scenes} : {}),
    ...(state.sceneComparisons?.length ? {sceneComparisons:state.sceneComparisons} : {}),
    memos:state.memos.filter(memo=>!(researchMemoIds ? researchMemoIds.has(memo.id) : bodyFor(memo)))
      .map(({id,body,citations,status})=>({id,body,citations,status})),
  });
}

function sourceScopedInputsHash(state, protocol, report) {
  const sourceIds = protocol.sourceIds;
  const selected = new Set(sourceIds);
  const documents = state.documents.filter(item=>selected.has(item.id)).map(({formattingHash,...item})=>item);
  const codings = state.codings.filter(item=>selected.has(item.documentId));
  const suggestions = state.suggestions.filter(item=>selected.has(item.documentId));
  const codeIds = new Set([
    ...codings.map(item=>item.codeId),...suggestions.map(item=>item.codeId),
    ...report.findings.flatMap(item=>item.codeIds??[]),
  ]);
  const codes = state.codes.filter(item=>codeIds.has(item.id)).map(({referenceCount,...item})=>item);
  const approved = fingerprintApprovedCodebook(state);
  return fingerprint({documents,codes,codings,suggestions,approved});
}

function boundary(text, n) {
  return !(n>0 && n<text.length && /[\uD800-\uDBFF]/.test(text[n-1]) && /[\uDC00-\uDFFF]/.test(text[n]));
}

function merge(ranges) {
  const output = [];
  for (const [start,end] of [...ranges].sort((a,b)=>a[0]-b[0]||a[1]-b[1])) {
    const last = output.at(-1);
    if (last && start<=last[1]) last[1] = Math.max(last[1],end);
    else output.push([start,end]);
  }
  return output;
}

function currentReading(reading, documents) {
  return reading.filter(item=>documents.get(item.documentId)?.sha256===item.sha256);
}

function completion(protocol, reading, documents) {
  const read = new Map(reading.map(item=>[item.documentId,item]));
  const missingDocumentIds = protocol.sourceIds.filter(id=>{
    const doc = documents.get(id), record = read.get(id);
    return !doc || !record || record.sha256!==doc.sha256
      || (doc.length!==0 && !merge(record.ranges).some(([a,b])=>a===0&&b===doc.length));
  });
  const scopedDocuments = protocol.sourceIds.length;
  return {scopedDocuments,reviewedDocuments:scopedDocuments-missingDocumentIds.length,missingDocumentIds};
}

function assertReady(protocol, reading, report, documents) {
  if (completion(protocol,reading,documents).missingDocumentIds.length) {
    throw fail('RESEARCH_READING_INCOMPLETE','仍有研究范围内的正文未记录完整处理区间。');
  }
  if (!report.overview.trim() || !report.methodDescription.trim() || (!report.findings.length && !report.unresolved.length && !report.sceneComparisonIds?.length)) {
    throw fail('RESEARCH_REPORT_INCOMPLETE','导出前须填写概述、实际方法，以及一项发现、未决问题或场景对读。');
  }
}

const documentsIn = state => new Map(state.documents.map(doc=>[doc.id,doc]));
const reportCitations = report => [
  ...[...report.findings,...report.unresolved].flatMap(item=>[...item.evidence,...(item.counterEvidence??[])]),
  ...(report.methodReview?.cells??[]).flatMap(cell=>cell.question?[cell.question]:[]),
];

/** Research tasks are stored in versioned Memos so project export and undo preserve them. */
export function createResearchManager({domain,workflow}) {
  function scopedDocuments(protocol, documents) {
    const ids = new Set(protocol.sourceIds);
    if (ids.size!==protocol.sourceIds.length) throw fail('INVALID_RESEARCH_SCOPE','研究范围含重复资料ID。');
    for (const id of ids) {
      if (!documents.has(id)) throw fail('DOCUMENT_NOT_FOUND','研究范围中的资料不存在。',404);
    }
    const loaded = new Map();
    return id=>{
      if (!ids.has(id)) return undefined;
      if (!loaded.has(id)) loaded.set(id,domain.getDocument(id));
      return loaded.get(id);
    };
  }

  function checkReading(items, getDocument) {
    const seen = new Set();
    return items.map(raw=>{
      const item = parse(readingSchema,raw), doc = getDocument(item.documentId);
      if (!doc || seen.has(item.documentId)) throw fail('INVALID_READING','阅读记录必须唯一且属于研究范围。');
      seen.add(item.documentId);
      if (item.sha256!==doc.sha256) throw fail('EVIDENCE_VERSION_MISMATCH','阅读记录的资料版本不一致。',409);
      for (const [start,end] of item.ranges) {
        if (start>end || end>doc.text.length || !boundary(doc.text,start) || !boundary(doc.text,end)) {
          throw fail('INVALID_RANGE','阅读区间必须位于 UTF-16 正文范围内，且不能切开代理对。');
        }
      }
      return {...item,ranges:merge(item.ranges)};
    });
  }

  function checkReport(raw, getDocument, state) {
    const report = parse(researchReportSchema,raw);
    const ids = new Set(), codeIds = new Set(state.codes.map(code=>code.id)), citations = new Set();
    for (const item of [...report.findings,...report.unresolved]) {
      if (ids.has(item.id)) throw fail('INVALID_RESEARCH_REPORT','发现及未决问题 ID 不能重复。');
      ids.add(item.id);
      if (item.codeIds) {
        item.codeIds = distinctFindingCodes(item.codeIds);
        if (item.codeIds.some(id=>!codeIds.has(id))) throw fail('CODE_NOT_FOUND','分析发现引用了不存在的编码。',404);
      }
    }
    for (const evidence of reportCitations(report)) {
      const {documentId,sha256,start,end,quote} = evidence, doc = getDocument(documentId);
      if (!doc || sha256!==doc.sha256 || start>=end || end>doc.text.length || !boundary(doc.text,start)
          || !boundary(doc.text,end) || doc.text.slice(start,end)!==quote) {
        throw fail('INVALID_RESEARCH_EVIDENCE','分析证据必须逐字匹配研究范围内的原文、坐标与版本。');
      }
      citations.add(fingerprint(evidence));
    }
    if (citations.size>500) throw fail('INVALID_RESEARCH_REPORT','单个研究任务最多 500 条独立证据，请拆分任务。');
    if (report.sceneComparisonIds?.length) {
      const comparisons = new Map(state.sceneComparisons.map(item => [item.id,item]));
      const scenes = new Map(state.scenes.map(item => [item.id,item]));
      if (new Set(report.sceneComparisonIds).size !== report.sceneComparisonIds.length) throw fail('INVALID_RESEARCH_REPORT','报告引用的场景对读不能重复。');
      for (const id of report.sceneComparisonIds) {
        const item = comparisons.get(id);
        if (!item || item.status !== 'confirmed') throw fail('SCENE_COMPARISON_NEEDS_REVIEW','请重新确认或移除报告中找不到或待复核的场景对读。',409);
        const documentIds = item.sceneIds.map(sceneId => scenes.get(sceneId)?.anchor.documentId);
        for (const side of [item.left,item.right]) {
          if (!side) continue;
          if (side.documentId) documentIds.push(side.documentId);
          else {
            const note = scenes.get(side.sceneId)?.notes.find(note => note.id === side.noteId);
            if (!note || note.stale) throw fail('SCENE_COMPARISON_NEEDS_REVIEW','对读使用的备忘录已变化，请重新确认。',409);
            if (note.anchor) documentIds.push(note.anchor.documentId);
          }
        }
        if (documentIds.some(id => !getDocument(id))) throw fail('INVALID_RESEARCH_EVIDENCE','场景对读的资料超出本研究任务的材料范围。');
      }
    }
    return report;
  }

  function present(memo, data, state, documents, inputsSha256) {
    if (!data) throw fail('RESEARCH_RUN_NOT_FOUND','找不到研究任务。',404);
    const reading = currentReading(data.reading,documents);
    const layer=data.isolatedCodebook?domain.getResearchLayer(memo.id):null;
    return {
      ...data,...(layer?{codebookApproved:layer.codebookReview?.status==='approved'}:{}),reading,id:memo.id,title:memo.title.replace(/^研究任务 · /,''),
      memoStatus:memo.status,createdAt:memo.createdAt,updatedAt:memo.updatedAt,revision:state.project.revision,
      stale:data.codebookDraftSession&&data.stage==='prepared'&&!layer?.codebookReview&&!data.autoCodingTaskId
        ?data.protocol.sourceIds.some(id=>!documents.has(id))
        :data.inputsSha256!==(data.isolatedCodebook?sourceScopedInputsHash({...state,...layer,codebookReview:layer.codebookReview},data.protocol,data.report):data.inputsScope==='sources'?
          sourceScopedInputsHash(state,data.protocol,data.report):inputsSha256),
      completion:completion(data.protocol,reading,documents),
    };
  }

  function presentCurrent(memo) {
    const state = domain.getState();
    return present(memo,bodyFor(memo),state,documentsIn(state),researchInputsHash(state));
  }

  function read(id, state = domain.getState()) {
    const memo = state.memos.find(item=>item.id===id), data = memo && bodyFor(memo);
    return present(memo,data,state,documentsIn(state),researchInputsHash(state));
  }

  function list({offset=0,limit=30}={}, state=domain.getState()) {
    if (!Number.isSafeInteger(limit)||limit<1||!Number.isSafeInteger(offset)||offset<0) {
      throw fail('INVALID_PAGE','研究任务分页参数无效。');
    }
    const researchMemoIds = new Set(), page = [];
    for (let i=state.memos.length-1;i>=0;i--) {
      const memo = state.memos[i], data = bodyFor(memo);
      if (!data) continue;
      if (researchMemoIds.size>=offset && page.length<limit) page.push({memo,data});
      researchMemoIds.add(memo.id);
    }
    const documents = documentsIn(state), hash = researchInputsHash(state,researchMemoIds), total = researchMemoIds.size;
    const items = page.map(({memo,data})=>{
      const {report,reading,...item} = present(memo,data,state,documents,hash);
      return {...item,findings:report.findings.length,unresolved:report.unresolved.length};
    });
    return {items,total,offset,limit,hasMore:offset+limit<total,nextOffset:offset+limit<total?offset+limit:null};
  }

  function replay(kind,input,context) {
    if (!input.requestId) return null;
    const cached = domain.getRequestResult(context.channel,`research:${kind}:${input.requestId}`);
    if (!cached) return null;
    const memo = Array.isArray(cached.result)?cached.result.at(-1):cached.result;
    if (bodyFor(memo)?.requestSignature!==fingerprint(input)) throw fail('REQUEST_ID_CONFLICT','研究任务请求 ID 已用于其他参数。',409);
    return {...presentCurrent(memo),replayed:true};
  }

  async function save(kind,input,data,context,state,documents) {
    const body = serializeResearchRunBody(data, input);
    if (body.length>RESEARCH_BODY_LIMIT) throw fail('RESEARCH_RUN_TOO_LARGE','报告和引文超过 250,000 字符，请缩短报告或拆分研究任务。',413);
    const citations = new Map();
    for (const item of reportCitations(data.report)) {
      if (documents.get(item.documentId)?.sha256===item.sha256) citations.set(fingerprint(item),item);
    }
    const creating = kind==='create';
    const mutation = {
      ...(creating?{title:'研究任务 · '+input.title}:{id:input.id}),
      body,citations:[...citations.values()],
    };
    const reviewed = kind==='update' && data.stage==='ready' && Boolean(data.report.methodReview||data.autoCodingTaskId||context.confirmChatReport);
    const action = reviewed?'transaction':creating?'create_memo':'update_memo';
    const payload = reviewed?{actions:[
      {action:'update_memo',payload:mutation},{action:'approve_memo',payload:{id:input.id}},
    ]}:mutation;
    const result = await workflow.runMutation(action,payload,{
      ...context,researchWrite:true,
      expectedRevision:input.expectedRevision??state.project.revision,
      requestId:input.requestId?`research:${kind}:${input.requestId}`:undefined,
    });
    return presentCurrent(reviewed?result.result.at(-1):result.result);
  }

  async function create(raw,context) {
    if(raw?.protocol?.approach==='hybrid')throw fail('INVALID_RESEARCH_APPROACH','新任务请选择归纳或演绎编码。',422);
    const input = parse(createResearchRunSchema,raw), cached = replay('create',input,context);
    if (input.isolatedCodebook&&context.channel!=='ui') throw fail('FORBIDDEN_CHANNEL','独立码本任务需在本机工作台创建。',403);
    if (cached) return cached;
    const state = domain.getState(), documents = documentsIn(state), protocol = input.protocol;
    if(protocol.assistant==='literature'&&protocol.approach!=='inductive'){
      throw fail('INVALID_RESEARCH_APPROACH','新建文献综述任务只支持归纳编码。',422);
    }
    scopedDocuments(protocol,documents);
    const sourceVersions = protocol.sourceIds.map(documentId=>({documentId,sha256:documents.get(documentId).sha256}));
    return save('create',input,{
      format:RESEARCH_FORMAT,version:1,protocol,stage:'prepared',reading:[],report:researchReportSchema.parse({}),
      inputsSha256:input.isolatedCodebook?sourceScopedInputsHash({...state,codebookReview:null,codes:[],codings:[],suggestions:[]},protocol,{findings:[]}):researchInputsHash(state),sourceVersions,
      ...(input.isolatedCodebook?{isolatedCodebook:true}:{}),
    },context,state,documents);
  }

  async function update(raw,context,{scopeAutoReport=false,confirmChatReport=false}={}) {
    const input = parse(updateResearchRunSchema,raw), cached = replay('update',input,context);
    if (cached) return cached;
    const state = domain.getState(input.id), documents = documentsIn(state), previous = read(input.id,state);
    if (previous.isolatedCodebook&&context.channel!=='ui'&&!scopeAutoReport) {
      throw fail('FORBIDDEN_CHANNEL','任务报告需通过本机工作台修改。',403);
    }
    const protocol = previous.protocol, getDocument = scopedDocuments(protocol,documents);
    const reading = checkReading(input.reading??previous.reading,getDocument);
    const stage = input.stage??previous.stage;
    const report = input.report?checkReport(input.report,getDocument,state):previous.report;
    if(input.report&&report.unresolved.length>MAX_UNRESOLVED){
      throw fail('RESEARCH_UNRESOLVED_LIMIT','当前有 '+report.unresolved.length+' 条未决问题，请整理至 20 条以内再保存。',422);
    }
    const previousScope=previous.reportSourceIds;
    const reportRevised=Boolean(input.report&&fingerprint(previous.report)!==fingerprint(report));
    if (stage==='ready'&&previousScope&&!reportRevised) {
      throw fail('RESEARCH_REPORT_SCOPE_CHANGED','资料范围已经扩展，请结合新增资料修订报告，或在报告中记录复核后沿用原结论的理由。',409);
    }
    if (previous.report.methodReview && !report.methodReview) {
      throw fail('RESEARCH_METHOD_REVIEW_REQUIRED','请保留报告的方法复核记录。',409);
    }
    if (stage==='ready') {
      if ((report.methodReview||previous.autoCodingTaskId||confirmChatReport) && context.channel!=='ui') {
        throw fail('HUMAN_CONFIRMATION_REQUIRED','请由研究者在工作台审核这份方法报告。',403);
      }
      assertReady(protocol,reading,report,documents);
      checkResearchMethodReview(protocol,report,state);
      if (previous.stale && !input.report) throw fail('STALE_RESEARCH_RUN','项目资料或编码已变化，须复核并重新提交分析报告后导出。',409);
      if (!input.report) checkReport(report,getDocument,state);
    }
    const sourceVersions = input.report
      ? protocol.sourceIds.map(documentId=>({documentId,sha256:documents.get(documentId).sha256}))
      : previous.sourceVersions;
    const scoped = previous.isolatedCodebook || (input.report
      ? !report.sceneComparisonIds?.length && (scopeAutoReport || Boolean(previous.autoCodingTaskId) || previous.inputsScope==='sources')
      : previous.inputsScope==='sources');
    return save('update',input,{
      format:RESEARCH_FORMAT,version:1,protocol,stage,reading,report,sourceVersions,
      isolatedCodebook:previous.isolatedCodebook,codebookDraftSession:previous.codebookDraftSession,draftFromVersionId:previous.draftFromVersionId,
      autoCodingTaskId:previous.autoCodingTaskId,
      sourceBatches:previous.sourceBatches,reportSourceIds:reportRevised?undefined:previousScope,
      ...(scoped?{inputsScope:'sources'}:{}),
      inputsSha256:input.report?(scoped?sourceScopedInputsHash(state,protocol,report):researchInputsHash(state)):previous.inputsSha256,
    },{...context,confirmChatReport},state,documents);
  }

  async function appendSources(raw,context,checkCompleted) {
    if (context.channel!=='ui') throw fail('FORBIDDEN_CHANNEL','追加资料需要研究者在工作台选择。',403);
    const input=parse(appendResearchSourcesSchema,raw);
    const cached=replay('append-sources',input,context);
    if (cached) return cached;
    const state=domain.getState(input.id), documents=documentsIn(state), run=read(input.id,state);
    const previous=bodyFor(state.memos.find(item=>item.id===input.id));
    if (run.archived||!run.protocol.assistant||!run.isolatedCodebook||!run.autoCodingTaskId||state.codebookReview?.status!=='approved') {
      throw fail('RESEARCH_APPEND_UNAVAILABLE','请先完成当前独立任务的编码和审核，再追加资料。',409);
    }
    const reviewId=state.codebookReview.id;
    planAutoCodingCodebook(state,reviewId);
    const sourceIds=[...run.protocol.sourceIds,...input.sourceIds];
    const protocol=parse(researchProtocolSchema,{...run.protocol,sourceIds});
    const getDocument=scopedDocuments(protocol,documents);
    const additions=input.sourceIds.map(getDocument);
    preflightMaterials(additions);
    const finished=await checkCompleted(run);
    if (!finished||finished.basis.reviewId!==reviewId||batchSourcesChanged(run,state.documents)) {
      throw fail('RESEARCH_APPEND_UNAVAILABLE','请先完成当前批次并处理全部建议。如旧资料已变化，请建立新版码本回查。',409);
    }
    const completedSources=new Map(finished.basis.sources.map(({id,sha256})=>[id,sha256]));
    if (currentBatchSourceIds(run).some(id=>completedSources.get(id)!==documents.get(id)?.sha256)) {
      throw fail('STALE_AUTO_CODING_PLAN','旧批次的编码依据发生变化，请先回查原文。',409);
    }
    if (domain.getState().project.id!==state.project.id) throw fail('AUTO_CODING_PROJECT_CHANGED','项目已切换。',409);
    const snapshot=(id,ids)=>({id,reviewId,sourceIds:ids,hashes:ids.map(key=>documents.get(key).sha256)});
    const history=run.sourceBatches?.map((batch,i)=>i===run.sourceBatches.length-1?{...batch,id:run.autoCodingTaskId}:batch);
    const sourceBatches=[...(history??[snapshot(run.autoCodingTaskId,run.protocol.sourceIds)]),snapshot(randomUUID(),input.sourceIds)];
    const hasReport=run.report.overview||run.report.methodDescription||run.report.findings.length||run.report.unresolved.length||
      run.report.reflections||run.report.qualityNotes.length||run.report.sceneComparisonIds?.length||run.report.methodReview;
    return save('append-sources',input,{...previous,protocol,stage:'coding',sourceBatches,autoCodingTaskId:undefined,
      reportSourceIds:hasReport?(run.reportSourceIds??run.protocol.sourceIds):undefined},
      {...context,appendFromTask:run.autoCodingTaskId},state,documents);
  }

  async function repairScope(raw,context) {
    if (context.channel!=='ui') throw fail('FORBIDDEN_CHANNEL','修订研究资料范围需要研究者在界面确认。',403);
    const input = parse(repairResearchScopeSchema,raw), cached = replay('scope',input,context);
    if (cached) return cached;
    const state = domain.getState(input.id), documents = documentsIn(state), previous = read(input.id,state);
    const sourceIds = previous.protocol.sourceIds.filter(id=>documents.has(id));
    if (!sourceIds.length) throw fail('RESEARCH_SCOPE_EMPTY','此任务已没有剩余资料，请新建研究任务。',409);
    if (sourceIds.length===previous.protocol.sourceIds.length) throw fail('RESEARCH_SCOPE_UNCHANGED','此任务的资料仍全部可用。',409);
    const scope = new Set(sourceIds), protocol = {...previous.protocol,sourceIds};
    const sourceBatches=previous.sourceBatches?.map(batch=>{
      const keep=batch.sourceIds.map((id,i)=>scope.has(id)?i:-1).filter(i=>i>=0);
      return {...batch,sourceIds:keep.map(i=>batch.sourceIds[i]),hashes:keep.map(i=>batch.hashes[i])};
    }).filter(batch=>batch.sourceIds.length);
    const methodReview = previous.report.methodReview;
    const report = methodReview?.method==='framework' ? {...previous.report,methodReview:{
      ...methodReview,cells:methodReview.cells.filter(cell=>scope.has(cell.documentId)),
    }} : previous.report;
    return save('scope',input,{
      format:RESEARCH_FORMAT,version:1,protocol,stage:'synthesizing',
      reading:previous.reading.filter(item=>scope.has(item.documentId)),report,
      isolatedCodebook:previous.isolatedCodebook,codebookDraftSession:previous.codebookDraftSession,draftFromVersionId:previous.draftFromVersionId,
      autoCodingTaskId:previous.autoCodingTaskId,
      sourceBatches,reportSourceIds:previous.reportSourceIds,
      inputsScope:previous.inputsScope,
      inputsSha256:previous.inputsSha256,sourceVersions:previous.sourceVersions?.filter(item=>scope.has(item.documentId)),
    },context,state,documents);
  }

  async function attachAutoCodingTask({id,taskId,projectId,parameters}) {
    if (!taskIdSchema.safeParse(taskId).success) throw fail('INVALID_RESEARCH_INPUT','自动任务 ID 无效。');
    const state = domain.getState(), documents = documentsIn(state);
    if (state.project.id!==projectId) throw fail('AUTO_CODING_PROJECT_CHANGED','项目已切换，未关联报告。',409);
    const memo = state.memos.find(item=>item.id===id);
    const data = memo && bodyFor(memo);
    if (!data) throw fail('RESEARCH_RUN_NOT_FOUND','找不到研究任务。',404);
    const {method,question,analysisUnit} = data.protocol;
    const sourceIds=currentBatchSourceIds(data);
    if (batchSourcesChanged(data,state.documents)) throw fail('STALE_AUTO_CODING_PLAN','分批编码记录中的资料已变化，请建立新版回查。',409);
    if (method!==(parameters.method??'content-analysis') || question!==parameters.question ||
        analysisUnit!==parameters.analysisUnit || fingerprint(sourceIds)!==fingerprint(parameters.sources.map(source=>source.id))) {
      throw fail('AUTO_CODING_RESEARCH_MISMATCH','研究问题、方法、分析单元或资料范围与自动任务不一致。',409);
    }
    if (data.isolatedCodebook&&domain.getResearchLayer(id)?.codebookReview?.id!==parameters.confirmedReviewId) {
      throw fail('AUTO_CODING_CODEBOOK_CHANGED','当前任务的批准码本已变化，未关联自动编码。',409);
    }
    if (data.autoCodingTaskId===taskId) return read(id,state);
    if (data.stage==='ready'||(data.autoCodingTaskId&&
        (!data.isolatedCodebook||parameters.recoverFrom!==data.autoCodingTaskId))) {
      throw fail('AUTO_CODING_RESEARCH_ALREADY_LINKED','该报告已确认或已关联其他自动任务。',409);
    }
    return save('link',{id,taskId},{...data,autoCodingTaskId:taskId},
      {channel:'agent',actor:'应用内自动编码',recoverAutoCodingFrom:parameters.recoverFrom},state,documents);
  }

  function capture(runId,expectedRevision) {
    const state = domain.getState(runId);
    if (expectedRevision!==state.project.revision) throw fail('REVISION_CONFLICT','项目版本变化，请读取当前版本后导出。',409);
    const run = read(runId,state), documents = documentsIn(state);
    if (run.stage!=='ready'||run.stale) throw fail('STALE_RESEARCH_RUN','任务未就绪或资料/编码已变化，请继续分析并复核。',409);
    const getDocument = scopedDocuments(run.protocol,documents);
    checkReading(run.reading,getDocument);
    const report = checkReport(run.report,getDocument,state);
    assertReady(run.protocol,run.reading,report,documents);
    checkResearchMethodReview(run.protocol,report,state);
    if ((report.methodReview||run.autoCodingTaskId) && run.memoStatus!=='approved') {
      throw fail('HUMAN_CONFIRMATION_REQUIRED','报告内容已变更，请在工作台复核后再导出。',403);
    }
    return {portable:domain.exportProject(),snapshot:domain.getAnalysisSnapshot(runId),run:{...run,report},expectedRevision};
  }

  function methodDraftInputs(id,reviewId,suggestionIds,state) {
    const run = read(id,state);
    const documents = documentsIn(state);
    const getDocument = scopedDocuments(run.protocol,documents);
    validateAutoCodingScope(run.protocol.sourceIds.map(id=>({id,text:getDocument(id).text})));
    if (run.stage==='ready') throw fail('AUTO_CODING_REPORT_ALREADY_CONFIRMED','请先在工作台退回草稿，再重新生成报告。',409);
    if (completion(run.protocol,run.reading,documents).missingDocumentIds.length) {
      throw fail('RESEARCH_READING_INCOMPLETE','还有资料未处理完整，请先补跑。',409);
    }
    const codebook = planAutoCodingCodebook(state,reviewId);
    if (codebook.mode!=='reuse') throw fail('AUTO_CODING_CODEBOOK_CONFIRMATION','报告须绑定已确认的码本。',409);
    if (!Array.isArray(suggestionIds) || new Set(suggestionIds).size!==suggestionIds.length) {
      throw fail('INVALID_RESEARCH_INPUT','任务建议 ID 必须是去重后的列表。');
    }
    const scope = {sourceIds:run.protocol.sourceIds,suggestionIds};
    const ids = new Set(suggestionIds);
    const sources = new Set(scope.sourceIds);
    const decisions = state.suggestions.filter(item=>ids.has(item.id)&&sources.has(item.documentId)&&
      (item.status==='accepted'||item.status==='rejected'));
    if (decisions.length!==ids.size) throw fail('AUTO_CODING_REVIEW_INCOMPLETE','任务建议有待审、已移除或超出所选资料的记录。',409);
    const accepted = acceptedAutoCodingEvidence(state,scope);
    if (decisions.filter(item=>item.status==='accepted').length!==accepted.size) {
      throw fail('AUTO_CODING_REVIEW_INCOMPLETE','已采纳建议的引用发生变化，请重新核对。',409);
    }
    if ([...accepted.values()].some(coding=>!codebook.bindings.has(coding.codeId))) {
      throw fail('AUTO_CODING_CODEBOOK_CHANGED','已采纳建议引用的编码不再属于确认码本。',409);
    }
    const basis = {task:fingerprint([id,run.protocol,[...suggestionIds].sort()]),
      ...fingerprintAutoCodingReportInputs(state,scope,run.report)};
    return {run,getDocument,accepted,basis,approvedCodes:codebook.bindings};
  }

  // Used by the local automatic task runner; this is not an HTTP or DSH action.
  function prepareAutoCodingMethodDraft(id,reviewId,suggestionIds) {
    const state = domain.getState(id);
    const {run,accepted,basis,approvedCodes} = methodDraftInputs(id,reviewId,suggestionIds,state);
    return {basis,protocol:run.protocol,evidence:[...accepted].map(([id,{documentId,codeId,text:quote}])=>({
      id,documentId,codeId,quote,
    })),codes:state.codes.filter(code=>approvedCodes.has(code.id)).map(({id,name,description})=>({id,name,description}))};
  }

  function readAutoCodingMethodDraftReceipt(id,requestId) {
    const cached = domain.getRequestResult('agent','research:update:'+requestId);
    return cached?.result?.id===id ? read(id) : null;
  }

  async function saveAutoCodingMethodDraft({id,reviewId,suggestionIds,basis,dimensions,candidate,requestId,batched}) {
    const state = domain.getState(id);
    const current = methodDraftInputs(id,reviewId,suggestionIds,state);
    if (fingerprint(current.basis)!==fingerprint(basis??null)) {
      throw fail('STALE_AUTO_CODING_REPORT_DRAFT','资料、码本、采纳结果或报告已变化，请重新汇总。',409);
    }
    const report = buildAutoCodingMethodDraft({
      accepted:current.accepted,approvedCodes:current.approvedCodes,
      protocol:current.run.protocol,dimensions,candidate,getDocument:current.getDocument,batched,
    });
    return update({id,stage:'synthesizing',report,expectedRevision:state.project.revision,...(requestId?{requestId}:{})},
      {channel:'agent',actor:'应用内自动编码草稿'},{scopeAutoReport:true});
  }

  return {create,update,repairScope,appendSources,list,read,capture,attachAutoCodingTask,prepareAutoCodingMethodDraft,saveAutoCodingMethodDraft,
    readAutoCodingMethodDraftReceipt};
}
