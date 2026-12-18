import {validateFormatting} from '../shared/document-formatting.mjs';
import {prepareDocumentEdit} from './document-edits.mjs';
import {reviseResearchEvidence} from './research-evidence.mjs';
import {parseResearchRunBody} from './research-schema.mjs';
import {fingerprint} from './fingerprint.mjs';
import {researchLayer,layersWithHistory,projectResearchLayer,codingScope} from './research-layer.mjs';
import {createProjectCodec,PROJECT_IMPORT_LIMIT,PORTABLE_ENTITY_LIMITS} from './project-codec.mjs';
import {codeFor,color,fail,memoBody,referenceKey,string,MAX_SUGGESTION_RATIONALE} from './project-fields.mjs';
import { randomUUID, createHash } from 'node:crypto';
import { createStore } from './store.mjs';
import { parseDocument, IMPORT_LIMITS } from './imports.mjs';
import { approvedCodebookBindings, assertCodebookCodeMutation, assertCodebookCoding, codebookBasisIsCurrent, draftCodebookReview, isStaleCodebookSuggestion, resolveCodebookReview, validateStoredCodebookReview } from './codebook-review.mjs';
import {SCENE_ACTIONS, SCENE_COLLECTIONS, codingSceneBasis, documentRole, performSceneAction, reviseSceneEvidence} from './scenes.mjs';

export {fingerprint,PROJECT_IMPORT_LIMIT,IMPORT_LIMITS};
const clone = (value) => structuredClone(value);
function copyForMutation({frameworkMatrices = [], ...activeState}) {
  // Historical matrices only round-trip in project files, so writes can share them.
  return {...clone(activeState),frameworkMatrices};
}
const now = () => new Date().toISOString();
const UI_ONLY = new Set(['load_demo', 'approve_chat_codebook', 'resolve_codebook_review', 'delete_document', 'edit_document_text','archive_research_run','delete_research_run','switch_research_codebook']);
export const APPROVAL_REQUIRED_ACTIONS = new Set(['apply_coding', 'accept_suggestions', 'reject_suggestion', 'remove_coding', 'remove_codings', 'merge_codes', 'delete_code', 'transaction', 'undo', 'delete_memo', 'approve_memo', 'delete_case', 'new_project', 'import_project', ...SCENE_ACTIONS]);
const SELECTION_ONLY = new Set(['select_document', 'select_range']);
function initializeCollections(state) {
  for (const key of ['cases','memos','frameworkMatrices',...SCENE_COLLECTIONS]) state[key] ??= [];
  // Exact per-range speaker attribution has been removed. Older local stores
  // may still carry the retired collection; load succeeds and drops it.
  delete state.caseReferences;
  delete state.caseReferenceReviews;
  return state;
}
const scopedActions=new Set(['claim_history','submit_codebook_review','resolve_codebook_review','propose_coding',
  'create_code','update_code','delete_code',
  'apply_coding','accept_suggestions','reject_suggestion','remove_coding','remove_codings']);
function spanKey(value) { return `${value.documentId}:${value.start}:${value.end}`; }
/**
 * All offsets are UTF-16 code units, half-open [start,end). Documents are
 * immutable after import. Coordinates use UTF-16 half-open ranges.
 * dispatch serializes async imports as well as ordinary writes, so revision
 * checks cover a whole transaction and UI/DSH always share one state machine.
 */
export function createDomain({dataDir,testPortableBudgetBytes=PROJECT_IMPORT_LIMIT,assertMutationAllowed}) {
  // A lower budget is injectable only for bounded regression fixtures. The
  // application and its exported files always obey the real 64 MiB ceiling.
  if (!Number.isSafeInteger(testPortableBudgetBytes) || testPortableBudgetBytes < 1 || testPortableBudgetBytes > PROJECT_IMPORT_LIMIT) throw new Error('便携项目测试预算必须是 1 至 64 MiB 内的整数字节数。');
  const store = createStore(dataDir);
  let state = store.load();
  if (!state) {
    state = initializeCollections({schemaVersion: 1, project: {id:randomUUID(),name:'未命名项目',revision:0,createdAt:now()},documents:[],codes:[],codings:[],suggestions:[],selection:{documentId:null,start:0,end:0},activity:[]});
    store.commit(state);
  }
  // Older stores predate case entities. Add the empty collection in memory;
  // the next real commit persists it. Nothing is inferred from documents.
  initializeCollections(state);
  if (state.schemaVersion !== 1 || !state.project || !Number.isSafeInteger(state.project.revision) || !['documents', 'codes', 'codings', 'suggestions', 'cases', 'memos', 'activity', ...SCENE_COLLECTIONS].every((key) => Array.isArray(state[key]))) fail('INVALID_PROJECT_STORE', '本地工作区的数据格式不受支持。', 500);
  let queue = Promise.resolve();
  let closed = false;
  let portableBudget;
  const sceneBasisIsStale = (value, basis) => Boolean(basis &&
    !value.scenes.some(item => item.id === basis.sceneId && item.version === basis.sceneVersion && item.status === 'confirmed'));
  function publicState(value = state) {
    const {frameworkMatrices: _archive, researchLayers: _layers, ...activeState} = value;
    const activity = activeState.activity.filter(event => event.projectId === value.project.id);
    const result = clone({...activeState,activity,documents:activeState.documents.map(({formatting,...document})=>document)});
    delete result.schemaVersion;
    delete result.caseReferences;
    delete result.caseReferenceReviews;
    const counts = new Map();
    for (const {codeId} of result.codings) counts.set(codeId, (counts.get(codeId) ?? 0) + 1);
    result.codes = result.codes.map(code => ({ ...code, referenceCount: counts.get(code.id) ?? 0 }));
    const bindings = approvedCodebookBindings(result.codebookReview, result.codes);
    for (const suggestion of result.suggestions) {
      if (suggestion.status === 'pending' && isStaleCodebookSuggestion(suggestion, result.codebookReview, bindings)) suggestion.codebookStale = true;
      if (suggestion.status === 'pending' && sceneBasisIsStale(result,suggestion.sceneBasis)) suggestion.sceneBasisStale = true;
    }
    result.statistics = { documents: result.documents.length, codes: result.codes.length, codings: result.codings.length, cases: result.cases.length, pending: result.suggestions.filter((suggestion) => suggestion.status === 'pending').length };
    return result;
  }
  function textFor(id, contents, value = state) {
    const pending = contents?.find((item) => item.id === id);
    const metadata = value.documents.find((item) => item.id === id);
    const text = pending ? pending.text : store.getText(id, metadata?.sha256);
    if (typeof text !== 'string') fail('MISSING_DOCUMENT_CONTENT', '文档正文缺失，无法编码。', 500);
    return text;
  }
  function documentFor(value, id) {
    const document = value.documents.find((item) => item.id === id);
    if (!document) fail('DOCUMENT_NOT_FOUND', '找不到文档。', 404);
    return document;
  }
  function caseFor(value, id) {
    const item = value.cases.find((entry) => entry.id === id);
    if (!item) fail('CASE_NOT_FOUND', '找不到案例。', 404);
    return item;
  }
  function normalizeCaseAttributes(payload) {
    const attributes = payload.attributes ?? {};
    if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) fail('INVALID_ATTRIBUTES', '案例属性必须是对象，值只能是文本、数字、布尔值或 null。');
    const result = {};
    for (const [key, value] of Object.entries(attributes)) {
      if (!key.trim() || key.length > 200 || key.includes('\0')) fail('INVALID_ATTRIBUTES', '案例属性名必须是非空文本，且最多 200 个字符。');
      if (!(value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)))) fail('INVALID_ATTRIBUTES', '案例属性只支持标量或 null；多值属性请拆成多列。');
      if (typeof value === 'string' && value.length > 10000) fail('INVALID_ATTRIBUTES', '案例属性文本过长。');
      result[key] = value;
    }
    return result;
  }
  function isDescendant(value, candidateId, ancestorId) {
    let current = value.codes.find((item) => item.id === candidateId);
    const seen = new Set();
    while (current) {
      if (current.id === ancestorId) return true;
      if (seen.has(current.id)) fail('CODE_CYCLE', '编码层级存在循环。');
      seen.add(current.id);
      current = current.parentId ? value.codes.find((item) => item.id === current.parentId) : null;
    }
    return false;
  }
  function normalizeSourceIds(value, sourceIds) {
    if (!Array.isArray(sourceIds) || sourceIds.length > 5000 || sourceIds.some((id) => typeof id !== 'string')) fail('INVALID_CASE_SOURCES', 'sourceIds 必须是最多 5000 个资料 ID 的数组。');
    const unique = [...new Set(sourceIds)].sort();
    for (const id of unique) documentFor(value, id);
    return unique;
  }
  function validateRange(value, payload, contents, allowEmpty = false) {
    const document = documentFor(value, payload.documentId);
    const text = textFor(document.id, contents, value);
    const { start, end } = payload;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end > text.length || (allowEmpty ? start > end : start >= end)) fail('INVALID_RANGE', `选择范围无效；范围必须是文档内 UTF-16 半开区间 [start,end)，文档长度 ${text.length}。`);
    for (const offset of [start, end]) {
      if (offset > 0 && offset < text.length && /[\uD800-\uDBFF]/u.test(text[offset - 1]) && /[\uDC00-\uDFFF]/u.test(text[offset])) fail('SPLIT_SURROGATE', '选择边界拆开了 emoji 或其他 Unicode 代理对。');
    }
    const selected = text.slice(start, end);
    if (payload.quote !== undefined && (typeof payload.quote !== 'string' || payload.quote !== selected)) fail('QUOTE_MISMATCH', 'quote 与指定范围的原文不一致，请重新获取文档和范围。', 409);
    return { documentId: document.id, start, end, text: selected };
  }
  function validateParent(value, parentId, selfId) {
    if (parentId === null || parentId === undefined || parentId === '') return null;
    let parent = codeFor(value, parentId);
    const seen = new Set();
    while (parent) {
      if (parent.id === selfId || seen.has(parent.id)) fail('CODE_CYCLE', '编码层级不能形成循环。');
      seen.add(parent.id);
      parent = parent.parentId ? codeFor(value, parent.parentId) : null;
    }
    return parentId;
  }
  function uniqueCodeName(value, name, parentId, selfId) {
    if (value.codes.some((item) => item.id !== selfId && item.parentId === parentId && item.name.normalize('NFKC').toLowerCase() === name.normalize('NFKC').toLowerCase())) fail('DUPLICATE_CODE', '同一层级已存在同名编码。', 409);
  }
  function addCoding(value, reference, payload, context, origin, allowExisting = false) {
    const existing = value.codings.find((item) => referenceKey(item) === referenceKey(reference));
    if (existing) { if (allowExisting) return existing; fail('DUPLICATE_CODING', '该文本范围已经编码到此编码。', 409); }
    const coding = { ...reference, id: randomUUID(), actor: context.actor, origin, createdAt: now(), memo: payload.memo ? string(payload.memo, '编码备注', { max: 5000, empty: true }) : '' };
    if (payload.sceneBasis) coding.sceneBasis = payload.sceneBasis;
    value.codings.push(coding);
    return coding;
  }
  function citationsFor(value, citations = [], contents) {
    if (!Array.isArray(citations) || citations.length > 500) fail('INVALID_CITATIONS', '备忘录引用必须是最多 500 条的数组。');
    return citations.map((citation) => {
      if (!citation || typeof citation !== 'object' || Array.isArray(citation) || Object.keys(citation).some((key) => !['documentId', 'start', 'end', 'quote', 'sha256'].includes(key))) fail('INVALID_CITATIONS', '备忘录引用结构无效。');
      const document = documentFor(value, citation.documentId);
      if (citation.sha256 !== document.sha256) fail('EVIDENCE_VERSION_MISMATCH', '引用正文哈希与当前不可变资料不一致，请重新读取证据。', 409);
      if (typeof citation.quote !== 'string') fail('INVALID_CITATIONS', '每条引用必须提供精确 quote。');
      const reference = validateRange(value, citation, contents);
      return { documentId: document.id, start: reference.start, end: reference.end, quote: reference.text, sha256: document.sha256 };
    });
  }
  function memoFor(value, id) {
    const memo = value.memos.find((item) => item.id === id);
    if (!memo) fail('MEMO_NOT_FOUND', '找不到分析备忘录。', 404);
    return memo;
  }
  function originalFor(document, contents) {
    const pending = contents?.find((item) => item.id === document.id && item.originalBytes !== undefined);
    if (!pending && document.originalAvailability === 'legacy-unavailable') return null;
    const bytes = pending?.originalBytes ?? (document.originalSha256 && store.getOriginal?.(document.originalSha256));
    if (bytes === undefined || bytes === null) return null;
    return Buffer.from(bytes);
  }
  const {portableFor,assertPortableBudget,validatePortableProject}=createProjectCodec({
    textFor,originalFor,validateRange,citationsFor,byteLimit:testPortableBudgetBytes,
  });

  function editDocument(value, payload, contents) {
    const document = documentFor(value, payload.documentId);
    if (payload.expectedSha256 !== document.sha256) fail('DOCUMENT_CHANGED', '正文已变化。请复制未保存的修改后重新打开编辑。', 409);
    if (payload.expectedFormattingHash !== undefined && payload.expectedFormattingHash !== (document.formattingHash ?? null)) {
      fail('DOCUMENT_CHANGED','资料格式已变化，请重新打开编辑。',409);
    }
    const original = textFor(document.id,contents,value);
    const {text,sha256,remap} = Array.isArray(payload.edits)&&payload.edits.length===0
      ? {text:original,sha256:document.sha256}
      : prepareDocumentEdit(original,payload.edits);
    const textChanged = sha256 !== document.sha256;
    const impact = {updatedCodings:0,removedCodings:0,removedSuggestions:0,removedCitations:0,affectedResearchRuns:0};
    if (payload.formatting !== undefined) {
      const formatting = validateFormatting(payload.formatting,text);
      const formattingHash = formatting ? fingerprint(formatting) : undefined;
      if (!textChanged&&formattingHash===document.formattingHash) fail('DOCUMENT_UNCHANGED','正文与格式没有改动。',409);
      if (formatting) Object.assign(document,{formatting,formattingHash});
      else {delete document.formatting;delete document.formattingHash;}
    } else if (!textChanged) fail('DOCUMENT_UNCHANGED','正文没有改动。',409);
    else if (document.formatting) fail('DOCUMENT_FORMATTING_REQUIRED','请使用新版编辑器保存已排版的正文。',409);
    if (!textChanged) return {documentId:document.id,sha256,impact};
    const sameDocument = item => item.documentId === document.id;
    const previousEvidence = (item, quote) => ({documentId:item.documentId,start:item.start,end:item.end,quote,sha256:document.sha256});
    for (const layer of [value,...layersWithHistory(value)]) {
      const codingKeys = new Set(), needsReview = new Map();
      const priorReason = new Map();
      for (const item of layer.suggestions) if (item.status === 'accepted' && item.codingId) priorReason.set(item.codingId,item.rationale);
      layer.codings = layer.codings.flatMap(item => {
        if (!sameDocument(item)) return [item];
        const range = remap(item,true);
        if (!range) { impact.removedCodings++; return []; }
        const {start,end,touched} = range;
        const mapped = {...item,start,end,text:text.slice(start,end)};
        const key = referenceKey(mapped);
        if (codingKeys.has(key)) fail('EDIT_DUPLICATE_CODINGS','这处改动会使同一编码的两条引用重合。请先整理这两条引用，或缩小修改范围。',409);
        codingKeys.add(key);
        if (touched && mapped.text !== item.text) {
          if (Math.max(mapped.text.length,item.text.length) > 100000) fail('EDIT_CODING_REVIEW_TOO_LONG','引文超过逐段复核上限，请先缩小编码范围。',409);
          const reason = item.memo || priorReason.get(item.id);
          needsReview.set(key,{documentId:item.documentId,codeId:item.codeId,start,end,text:mapped.text,id:randomUUID(),status:'pending',
            rationale:('正文内容已更改，请核对原编码是否仍适用。'+(reason?'\n此前依据：'+reason:'')).slice(0,10000).trim(),
            actor:item.actor,origin:'ui',confidence:null,createdAt:now(),previousEvidence:previousEvidence(item,item.text)});
          impact.updatedCodings++;
          return [];
        }
        return [mapped];
      });
      const retainedCodings = new Set(layer.codings.map(item => item.id));
      layer.suggestions = layer.suggestions.flatMap(item => {
        if (!sameDocument(item)) return [item];
        const range = remap(item);
        if (!range || (item.codingId && !retainedCodings.has(item.codingId)) || (item.status === 'pending' && needsReview.has(referenceKey({...item,...range})))) {
          impact.removedSuggestions++;
          return [];
        }
        return [{...item,start:range.start,end:range.end}];
      });
      layer.suggestions.push(...needsReview.values());
    }
    const rebaseCitation = item => {
      if (item.sha256 !== document.sha256) return null;
      const range = remap(item,true);
      if (!range || text.slice(range.start,range.end) !== item.quote) return null;
      return {...item,start:range.start,end:range.end,sha256};
    };
    const sceneImpact = reviseSceneEvidence(value,document.id,rebaseCitation,{documentLength:text.length});
    for (const [key,count] of Object.entries(sceneImpact)) if (count) impact[key] = count;
    const remapEvidence = (items,field) => items.flatMap(item => {
      if (!sameDocument(item)) return [item];
      const rebased = rebaseCitation(item);
      if (!rebased) { impact[field]++; return []; }
      return [rebased];
    });
    for (const layer of value.researchLayers??[]) for (const version of layer.versions??[]) {
      version.citations=remapEvidence(version.citations,'removedCitations');
    }
    for (const memo of value.memos) {
      const citations = remapEvidence(memo.citations,'removedCitations');
      const body = reviseResearchEvidence(memo.body,document.id,item=>rebaseCitation(item) ?? item);
      if (body !== null) {
        impact.affectedResearchRuns++;
        memo.body = body;
      }
      if (body !== null || citations.length !== memo.citations.length) {
        memo.status = 'draft';
        memo.updatedAt = now();
      }
      memo.citations = citations;
      for (const version of memo.versions) {
        version.citations = remapEvidence(version.citations,'removedCitations');
        version.body = reviseResearchEvidence(version.body,document.id,item=>rebaseCitation(item) ?? item) ?? version.body;
      }
    }
    const importedTextSha256 = document.importedTextSha256 ?? document.sha256;
    Object.assign(document,{sha256,length:text.length});
    if (sha256 === importedTextSha256) delete document.importedTextSha256;
    else document.importedTextSha256 = importedTextSha256;
    if (document.extraction?.engine === 'utf8') {
      document.extraction.mapping = document.importedTextSha256 ? 'text-only' : 'identity';
      document.extraction.sourceCoordinateUnit = document.importedTextSha256 ? 'unavailable' : 'utf16-code-unit';
    }
    if (value.selection.documentId === document.id) value.selection = {documentId:document.id,start:0,end:0};
    contents.push({id:document.id,text,sha256});
    return {documentId:document.id,sha256,impact};
  }
  async function perform(value, action, payload, context, contents) {
    if (UI_ONLY.has(action) && context.channel !== 'ui') fail('HUMAN_CONFIRMATION_REQUIRED', '此操作需要研究者在 Cytisus 界面确认。', 403);
    if (APPROVAL_REQUIRED_ACTIONS.has(action) && !['ui', 'agent-approved'].includes(context.channel)) fail('HUMAN_CONFIRMATION_REQUIRED', '此操作会改变正式研究内容，需要先请求精确操作批次，并由用户在 Cytisus 界面批准。', 403);
    switch (action) {
      case 'save_scene':
      case 'remove_scene':
      case 'save_scene_comparison':
      case 'remove_scene_comparison':
        return performSceneAction(value,action,payload,context.actor,item=>citationsFor(value,[item],contents)[0]);
      case 'set_document_role': {
        const document = documentFor(value,payload.id), role = documentRole(payload.role);
        if (role === 'field-note' && value.scenes.some(item=>item.anchor.documentId===document.id)) {
          fail('SCENE_SOURCE_IN_USE','这份资料已有访谈场景，请先调整相关场景。',409);
        }
        document.role = role;
        return {id:document.id,role};
      }
      case 'rename_project': {
        value.project.name = string(payload.name, '项目名称', { max: 200 });
        return { name: value.project.name };
      }
      case 'chat_propose_batch': {
        if (!context.chatResearchWrite || context.channel!=='agent' || !Array.isArray(payload.actions) || !payload.actions.length || payload.actions.length>100 || payload.actions.some(item=>item?.action!=='propose_coding')) {
          fail('INVALID_CHAT_CODING','批次只接受 Agent 提交的编码建议。',403);
        }
        const results = [];
        for (const item of payload.actions) results.push(await perform(value,'propose_coding',item.payload,context,contents));
        return results;
      }
      case 'approve_chat_codebook': {
        if (!context.chatResearchWrite || value.documents.length || value.codes.length || value.memos.length) {
          fail('CHAT_PROJECT_ALREADY_STARTED', '聊天研究项目已建立。', 409);
        }
        await perform(value, 'rename_project', {name:payload.name}, context, contents);
        const document = await perform(value, 'import_document', payload.source, context, contents);
        const review = await perform(value, 'submit_codebook_review', payload.draft, context, contents);
        await perform(value, 'resolve_codebook_review', {id:review.id,keep:review.items.map(({key})=>({key}))}, context, contents);
        return document;
      }
      case 'import_document': {
        const parsed = await parseDocument(payload, { dataDir: store.directory });
        const { text, originalBytes, ...metadata } = parsed;
        const document = { id: randomUUID(), ...metadata, originalAvailability: originalBytes ? 'available' : 'legacy-unavailable', createdAt: now() };
        if (payload.role !== undefined) document.role = documentRole(payload.role);
        value.documents.push(document);
        contents.push({ id: document.id, text, sha256: document.sha256, ...(originalBytes ? { originalBytes, originalSha256: document.originalSha256 } : {}) });
        value.selection = { documentId: document.id, start: 0, end: 0 };
        return document;
      }
      case 'edit_document_text': {
        const result = editDocument(value,payload,contents);
        if (Object.values(result.impact).some(Boolean) && payload.confirmImpact !== true) {
          fail('CONFIRMATION_REQUIRED','正文修改会影响已有引用或建议，请先确认修改影响。',409);
        }
        return result;
      }
      case 'delete_document': {
        const document = documentFor(value, payload.id);
        const sceneImpact = reviseSceneEvidence(value,document.id,()=>null,{deleted:true});
        const keep = item => item.documentId !== document.id;
        value.documents = value.documents.filter(item => item.id !== document.id);
        value.codings = value.codings.filter(keep);
        value.suggestions = value.suggestions.filter(keep);
        for (const layer of layersWithHistory(value)) {
          layer.codings=layer.codings.filter(keep);
          layer.suggestions=layer.suggestions.filter(keep);
        }
        for (const layer of value.researchLayers??[]) for (const version of layer.versions??[]) {
          version.citations=version.citations.filter(keep);
        }
        for (const item of value.cases) item.sourceIds = item.sourceIds.filter(id => id !== document.id);
        for (const memo of value.memos) {
          const body = reviseResearchEvidence(memo.body,document.id,()=>null,true);
          if (body !== null) memo.body = body;
          if (body !== null || memo.citations.some(item => !keep(item))) {
            memo.citations = memo.citations.filter(keep);
            memo.status = 'draft';
            memo.updatedAt = now();
          }
          for (const version of memo.versions) {
            version.citations = version.citations.filter(keep);
            version.body = reviseResearchEvidence(version.body,document.id,()=>null,true) ?? version.body;
          }
        }
        if (value.selection.documentId === document.id) {
          value.selection = { documentId: value.documents[0]?.id ?? null, start: 0, end: 0 };
        }
        return { id: document.id, ...(Object.values(sceneImpact).some(Boolean) ? {sceneImpact} : {}) };
      }
      case 'submit_codebook_review': {
        const review = draftCodebookReview(value.codebookReview, value.codes, payload, context.actor);
        value.codebookReview = context.autoCodebookBasis
          ? validateStoredCodebookReview({...review,researchBasis:context.autoCodebookBasis,source:context.autoCodebookSource})
          : review;
        return value.codebookReview;
      }
      case 'resolve_codebook_review': {
        if (Array.isArray(payload.keep)&&payload.keep.length&&value.codebookReview?.researchBasis&&
            !codebookBasisIsCurrent(value,value.codebookReview.researchBasis)) {
          fail('STALE_AUTO_CODING_PLAN','资料或研究协议已变化，请退回旧码本并重新拟稿。',409);
        }
        value.codebookReview = await resolveCodebookReview(value.codebookReview, value.codes, payload, context.actor,
          code => perform(value, 'create_code', code, context, contents));
        return value.codebookReview;
      }
      case 'create_code': {
        if (context.channel !== 'ui') assertCodebookCodeMutation(value.codebookReview);
        const name = string(payload.name, '编码名称', { max: 200 });
        const parentId = validateParent(value, payload.parentId);
        uniqueCodeName(value, name, parentId);
        const code = { id: randomUUID(), name, color: color(payload.color), parentId, aggregate: false, description: payload.description === undefined ? '' : string(payload.description, '编码说明', { max: 5000, empty: true }), createdAt: now() };
        value.codes.push(code);
        return code;
      }
      case 'update_code': {
        if (context.channel !== 'ui') assertCodebookCodeMutation(value.codebookReview);
        const code = codeFor(value, payload.id);
        const name = payload.name === undefined ? code.name : string(payload.name, '编码名称', { max: 200 });
        const parentId = payload.parentId === undefined ? code.parentId : validateParent(value, payload.parentId, code.id);
        uniqueCodeName(value, name, parentId, code.id);
        Object.assign(code, { name, parentId });
        if (payload.color !== undefined) code.color = color(payload.color);
        if (payload.description !== undefined) code.description = string(payload.description, '编码说明', { max: 5000, empty: true });
        if (payload.aggregate !== undefined) {
          if (typeof payload.aggregate !== 'boolean') fail('INVALID_FIELD', 'aggregate 必须是布尔值：true 表示统计时包含全部子编码，false 表示只统计直接编码。');
          code.aggregate = payload.aggregate;
        }
        if (code.aggregate === undefined) code.aggregate = false;
        return code;
      }
      case 'merge_codes': {
        const source = codeFor(value, payload.id);
        const target = codeFor(value, payload.intoId);
        if (source.id === target.id) fail('INVALID_MERGE', '不能把编码合并到自身。', 409);
        if (isDescendant(value, target.id, source.id)) fail('INVALID_MERGE', '目标编码是源编码的子编码；合并会形成循环层级。请先移动目标编码。', 409);
        const movingChildren = value.codes.filter((item) => item.parentId === source.id);
        const targetNames = new Set(value.codes.filter((item) => item.parentId === target.id).map((item) => item.name.normalize('NFKC').toLowerCase()));
        const conflict = movingChildren.find((item) => targetNames.has(item.name.normalize('NFKC').toLowerCase()));
        if (conflict) fail('CODE_NAME_CONFLICT', `目标编码下已存在同名子编码“${conflict.name}”；请先改名，再合并。`, 409);
        const targetKeys = new Set(value.codings.filter((item) => item.codeId === target.id).map(spanKey));
        const removedCodingIds = new Map();
        let movedReferences = 0, deduplicatedReferences = 0;
        for (const coding of value.codings.filter((item) => item.codeId === source.id)) {
          const key = spanKey(coding);
          if (targetKeys.has(key)) {
            const existing = value.codings.find((item) => item.codeId === target.id && spanKey(item) === key);
            removedCodingIds.set(coding.id, existing.id);
            value.codings.splice(value.codings.indexOf(coding), 1);
            deduplicatedReferences++;
          } else {
            coding.codeId = target.id;
            targetKeys.add(key);
            movedReferences++;
          }
        }
        const pendingKeys = new Set(value.suggestions.filter((item) => item.status === 'pending' && item.codeId === target.id).map(spanKey));
        let droppedSuggestions = 0;
        const keptSuggestions = [];
        for (const suggestion of value.suggestions) {
          if (suggestion.codeId === source.id) {
            const key = spanKey(suggestion);
            suggestion.codeId = target.id;
            if (suggestion.status === 'pending') {
              if (pendingKeys.has(key)) { droppedSuggestions++; continue; }
              pendingKeys.add(key);
            }
          }
          if (suggestion.codingId && removedCodingIds.has(suggestion.codingId)) suggestion.codingId = removedCodingIds.get(suggestion.codingId);
          keptSuggestions.push(suggestion);
        }
        value.suggestions = keptSuggestions;
        for (const child of movingChildren) child.parentId = target.id;
        value.codes = value.codes.filter((item) => item.id !== source.id);
        return { merged: source.id, into: target.id, movedReferences, deduplicatedReferences, movedChildren: movingChildren.length, droppedSuggestions };
      }
      case 'delete_code': {
        const code = codeFor(value, payload.id);
        if (payload.confirmName !== code.name) fail('CONFIRMATION_REQUIRED', `删除编码需要在 confirmName 中重复编码名称“${code.name}”。`, 409);
        const strategy = payload.strategy ?? 'reparent-children';
        if (!['reparent-children', 'cascade'].includes(strategy)) fail('INVALID_DELETE', 'strategy 只能是 reparent-children 或 cascade。');
        const referenceStrategy = payload.references ?? 'delete';
        if (!['delete', 'reassign'].includes(referenceStrategy)) fail('INVALID_DELETE', 'references 只能是 delete 或 reassign。');
        const removed = new Set([code.id]);
        let target = null;
        if (referenceStrategy === 'reassign') {
          if (!payload.targetId) fail('INVALID_DELETE', 'reassign 模式需要 targetId。');
          target = codeFor(value, payload.targetId);
          if (target.id === code.id) fail('INVALID_DELETE', '不能把引用重新分配给正在删除的编码。');
          if (strategy === 'cascade' && removed.has(target.id)) fail('INVALID_DELETE', '目标编码也被本次级联删除包含，请选择保留的编码。');
        }
        const targetKeys = target ? new Set(value.codings.filter((item) => item.codeId === target.id).map(spanKey)) : null;
        if (strategy === 'cascade') {
          let changed = true;
          while (changed) {
            changed = false;
            for (const item of value.codes) if (item.parentId && removed.has(item.parentId) && !removed.has(item.id)) { removed.add(item.id); changed = true; }
          }
          if (target && removed.has(target.id)) fail('INVALID_DELETE', '目标编码也被本次级联删除包含，请选择保留的编码。');
        } else {
          const siblingNames = new Set(value.codes.filter((item) => item.id !== code.id && item.parentId === code.parentId).map((item) => item.name.normalize('NFKC').toLowerCase()));
          const conflict = value.codes.find((item) => item.parentId === code.id && siblingNames.has(item.name.normalize('NFKC').toLowerCase()));
          if (conflict) fail('CODE_NAME_CONFLICT', `删除后将出现同层级重名编码“${conflict.name}”；请先改名，或选择级联删除。`, 409);
          for (const item of value.codes) if (item.parentId === code.id) item.parentId = code.parentId;
        }
        const keep = [];
        const deletedCodingIds = new Set();
        const remappedCodingIds = new Map();
        let deletedReferences = 0, reassignedReferences = 0;
        for (const coding of value.codings) {
          if (!removed.has(coding.codeId)) { keep.push(coding); continue; }
          if (referenceStrategy === 'reassign') {
            const candidate = { ...coding, codeId: target.id };
            if (targetKeys.has(spanKey(candidate))) {
              const existing = value.codings.find((item) => item.codeId === target.id && spanKey(item) === spanKey(candidate)) ?? keep.find((item) => item.codeId === target.id && spanKey(item) === spanKey(candidate));
              if (existing) remappedCodingIds.set(coding.id, existing.id);
              deletedCodingIds.add(coding.id);
              deletedReferences++;
            } else {
              coding.codeId = target.id;
              targetKeys.add(spanKey(candidate));
              keep.push(coding);
              reassignedReferences++;
            }
          } else {
            deletedCodingIds.add(coding.id);
            deletedReferences++;
          }
        }
        value.codings = keep;
        let droppedSuggestions = 0;
        const pendingKeys = new Set(value.suggestions.filter((suggestion) => suggestion.status === 'pending' && !removed.has(suggestion.codeId)).map(referenceKey));
        const keptSuggestions = [];
        for (const suggestion of value.suggestions) {
          if (removed.has(suggestion.codeId)) {
            // A portable reference must never point at a deleted code. The
            // audit records the destructive action; reassign retains history.
            if (referenceStrategy === 'delete') { droppedSuggestions++; continue; }
            suggestion.codeId = target.id;
            if (suggestion.status === 'pending') {
              const key = referenceKey(suggestion);
              if (pendingKeys.has(key)) { droppedSuggestions++; continue; }
              pendingKeys.add(key);
            }
          }
          if (suggestion.codingId && remappedCodingIds.has(suggestion.codingId)) suggestion.codingId = remappedCodingIds.get(suggestion.codingId);
          if (suggestion.status === 'accepted' && deletedCodingIds.has(suggestion.codingId) && !remappedCodingIds.has(suggestion.codingId)) {
            suggestion.status = 'rejected'; suggestion.reviewedBy = context.actor; suggestion.reviewedAt = now(); delete suggestion.codingId;
          }
          keptSuggestions.push(suggestion);
        }
        value.suggestions = keptSuggestions;
        value.codes = value.codes.filter((item) => !removed.has(item.id));
        return { deletedCodes: removed.size, deletedReferences, reassignedReferences, droppedSuggestions };
      }
      case 'remove_codings': {
        if (!Array.isArray(payload.ids) || payload.ids.length === 0 || payload.ids.length > 500 || payload.ids.some((id) => typeof id !== 'string')) fail('INVALID_CODINGS', '请提供 1 至 500 个编码引用 ID。');
        const ids = [...new Set(payload.ids)];
        if (payload.confirmCount !== ids.length) fail('CONFIRMATION_REQUIRED', `批量移除需要在 confirmCount 中确认数量 ${ids.length}。`, 409);
        const known = new Set(value.codings.map((item) => item.id));
        if (ids.some((id) => !known.has(id))) fail('CODING_NOT_FOUND', '至少一个编码引用不存在。', 404);
        const removedIds = new Set(ids);
        value.codings = value.codings.filter((item) => !removedIds.has(item.id));
        for (const suggestion of value.suggestions.filter((item) => item.codingId && removedIds.has(item.codingId))) {
          suggestion.status = 'rejected';
          suggestion.reviewedBy = context.actor;
          suggestion.reviewedAt = now();
          delete suggestion.codingId;
        }
        return { removed: ids.length };
      }
      case 'create_case': {
        const item = { id: randomUUID(), name: string(payload.name, '案例名称', { max: 200 }), attributes: normalizeCaseAttributes(payload), sourceIds: normalizeSourceIds(value, payload.sourceIds ?? []), createdAt: now() };
        value.cases.push(item);
        return item;
      }
      case 'update_case': {
        const item = caseFor(value, payload.id);
        if (payload.name !== undefined) item.name = string(payload.name, '案例名称', { max: 200 });
        if (payload.attributes !== undefined) item.attributes = normalizeCaseAttributes(payload);
        if (payload.sourceIds !== undefined) item.sourceIds = normalizeSourceIds(value, payload.sourceIds);
        return item;
      }
      case 'assign_case_sources': {
        const item = caseFor(value, payload.id);
        item.sourceIds = normalizeSourceIds(value, payload.sourceIds);
        return item;
      }
      case 'delete_case': {
        const item = caseFor(value, payload.id);
        if (payload.confirmName !== item.name) fail('CONFIRMATION_REQUIRED', `删除案例需要在 confirmName 中重复案例名称“${item.name}”。`, 409);
        value.cases = value.cases.filter((entry) => entry.id !== item.id);
        return { deleted: item.id };
      }
      case 'select_document': {
        documentFor(value, payload.documentId);
        value.selection = { documentId: payload.documentId, start: 0, end: 0 };
        return value.selection;
      }
      case 'select_range': {
        const { documentId, start, end } = validateRange(value, payload, contents, true);
        value.selection = { documentId, start, end };
        return value.selection;
      }
      case 'apply_coding': {
        if (context.channel !== 'ui') assertCodebookCoding(value.codebookReview, value.codes, payload.codeId);
        codeFor(value, payload.codeId);
        const reference = { ...validateRange(value, payload, contents), codeId: payload.codeId };
        return addCoding(value, reference, {...payload,sceneBasis:codingSceneBasis(value,payload.sceneBasis,reference)}, context, 'manual');
      }
      case 'propose_coding': {
        const codebookFingerprint = context.channel === 'ui' ? undefined : assertCodebookCoding(value.codebookReview, value.codes, payload.codeId);
        codeFor(value, payload.codeId);
        const reference = { ...validateRange(value, payload, contents), codeId: payload.codeId };
        const basis = codingSceneBasis(value,payload.sceneBasis,reference);
        const matched = value.suggestions.filter(item => item.status === 'pending' && referenceKey(item) === referenceKey(reference));
        if (matched.length) {
          const bindings = approvedCodebookBindings(value.codebookReview, value.codes);
          if (matched.some(item => !isStaleCodebookSuggestion(item, value.codebookReview, bindings) && !sceneBasisIsStale(value,item.sceneBasis))) {
            fail('DUPLICATE_SUGGESTION', '已有相同范围和编码的待确认建议。', 409);
          }
        }
        const confidence = payload.confidence === undefined ? null : payload.confidence;
        if (confidence !== null && (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1)) fail('INVALID_CONFIDENCE', '置信度必须介于 0 和 1 之间。');
        const suggestion = { ...reference, id: randomUUID(), status: 'pending', rationale: payload.rationale === undefined ? '' : string(payload.rationale, '建议依据', { max: MAX_SUGGESTION_RATIONALE, empty: true }), confidence, actor: context.actor, origin: context.channel === 'ui' ? 'ui' : 'ai', createdAt: now() };
        if (basis) suggestion.sceneBasis = basis;
        if (codebookFingerprint) Object.assign(suggestion, { codebookReviewId: value.codebookReview.id, codebookFingerprint });
        value.suggestions.push(suggestion);
        return suggestion;
      }
      case 'accept_suggestions': {
        if (!Array.isArray(payload.ids) || payload.ids.length === 0 || payload.ids.length > 500 || payload.ids.some((id) => typeof id !== 'string')) fail('INVALID_SUGGESTIONS', '请提供 1 至 500 个待确认建议 ID。');
        const bindings = approvedCodebookBindings(value.codebookReview, value.codes);
        const suggestions = [...new Set(payload.ids)].map((id) => {
          const suggestion = value.suggestions.find((item) => item.id === id);
          if (!suggestion) fail('SUGGESTION_NOT_FOUND', '找不到建议。', 404);
          if (suggestion.status !== 'pending') fail('SUGGESTION_ALREADY_REVIEWED', '建议已经处理。', 409);
          if (isStaleCodebookSuggestion(suggestion, value.codebookReview, bindings)) {
            fail('CODEBOOK_SUGGESTION_STALE', '建议所依据的码本已变化。请让 Agent 重新提交建议，或手动编码。', 409);
          }
          codeFor(value, suggestion.codeId);
          validateRange(value, { ...suggestion, quote: suggestion.text }, contents);
          codingSceneBasis(value,suggestion.sceneBasis,suggestion);
          return suggestion;
        });
        const codings = [];
        for (const suggestion of suggestions) {
          const reference = { documentId: suggestion.documentId, codeId: suggestion.codeId, start: suggestion.start, end: suggestion.end, text: suggestion.text };
          const coding = addCoding(value, reference, {sceneBasis:suggestion.sceneBasis}, context, 'accepted-suggestion', true);
          suggestion.status = 'accepted';
          suggestion.reviewedBy = context.actor;
          suggestion.reviewedAt = now();
          suggestion.codingId = coding.id;
          codings.push(coding);
        }
        return { accepted: suggestions.map((item) => item.id), codings };
      }
      case 'reject_suggestion': {
        const suggestion = value.suggestions.find((item) => item.id === payload.id);
        if (!suggestion) fail('SUGGESTION_NOT_FOUND', '找不到建议。', 404);
        if (suggestion.status !== 'pending') fail('SUGGESTION_ALREADY_REVIEWED', '建议已经处理。', 409);
        Object.assign(suggestion, { status: 'rejected', reviewedBy: context.actor, reviewedAt: now() });
        return suggestion;
      }
      case 'remove_coding': {
        const index = value.codings.findIndex((item) => item.id === payload.id);
        if (index === -1) fail('CODING_NOT_FOUND', '找不到编码引用。', 404);
        for (const suggestion of value.suggestions.filter((item) => item.codingId === payload.id)) {
          suggestion.status = 'rejected';
          suggestion.reviewedBy = context.actor;
          suggestion.reviewedAt = now();
          delete suggestion.codingId;
        }
        return value.codings.splice(index, 1)[0];
      }
      case 'create_memo': {
        const timestamp = now();
        const memo = { id: randomUUID(), title: string(payload.title, '备忘录标题', { max: 200 }), body: string(payload.body ?? '', '备忘录正文', { max: 100000, empty: true }), status: 'draft', citations: citationsFor(value, payload.citations ?? [], contents), actor: context.actor, createdAt: timestamp, updatedAt: timestamp, versions: [] };
        value.memos.push(memo);
        return memo;
      }
      case 'switch_research_codebook': {
        if (!context.researchWrite) fail('RESEARCH_SCOPE_INVALID','只能从工作台切换码本版本。',403);
        const memo=memoFor(value,payload.id), run=parseResearchRunBody(memo.body);
        const layer=researchLayer(value,payload.id);
        if (!layer||run.archived||layer.codebookReview?.status==='pending') fail('RESEARCH_SCOPE_INVALID','请先处理当前码本审批或归档状态。',409);
        const versions=layer.versions??=[];
        const target=payload.versionId===undefined?null:versions.find(item=>item.codebookReview.id===payload.versionId);
        if (payload.versionId!==undefined&&!target) fail('RESEARCH_SCOPE_INVALID','找不到当前任务的指定历史版本。',404);
        if (!target&&(layer.codebookReview?.status!=='approved'||versions.length>=49)) fail('RESEARCH_SCOPE_INVALID','当前没有可派生的批准版本，或已达到版本上限。',409);
        const {codes,codings,suggestions,codebookReview}=layer;
        if (target) versions.splice(versions.indexOf(target),1);
        if (codebookReview?.status==='approved') versions.push({codes,codings,suggestions,codebookReview,
          body:memo.body,status:memo.status,citations:memo.citations});
        if (target) {
          for (const key of ['codes','codings','suggestions','codebookReview']) layer[key]=target[key];
          Object.assign(memo,{body:target.body,status:target.status,citations:target.citations});
        } else {
          Object.assign(layer,{codes:[],codings:[],suggestions:[],codebookReview:undefined});
          const fresh={...run,sourceBatches:undefined,reportSourceIds:undefined,sourceVersions:undefined,stage:'prepared',report:{},reading:[],autoCodingTaskId:undefined,requestSignature:undefined,
            codebookDraftSession:randomUUID(),draftFromVersionId:codebookReview.id};
          Object.assign(memo,{body:memoBody(JSON.stringify(fresh)),status:'draft',citations:[]});
        }
        memo.updatedAt=now();
        return {id:memo.id,versionId:layer.codebookReview?.id??null};
      }
      case 'delete_research_run': {
        const memo=memoFor(value,payload.id);
        const run=parseResearchRunBody(memo.body);
        if (!context.researchWrite||!run) fail('RESEARCH_SCOPE_INVALID','只能从工作台删除研究任务。',403);
        value.memos=value.memos.filter(item=>item.id!==memo.id);
        if (value.researchLayers) value.researchLayers=value.researchLayers.filter(layer=>layer.runId!==memo.id);
        return {deleted:memo.id, ...(run.autoCodingTaskId?{autoCodingTaskId:run.autoCodingTaskId}:{})};
      }
      case 'archive_research_run': {
        const memo=memoFor(value,payload.id);
        const run=parseResearchRunBody(memo.body);
        if (!context.researchWrite||!run?.isolatedCodebook) fail('RESEARCH_SCOPE_INVALID','只能从工作台归档独立研究任务。',409);
        memo.body=memoBody(JSON.stringify({...run,archived:true}));
        return {id:memo.id,archived:true};
      }
      case 'update_memo': {
        const memo = memoFor(value, payload.id);
        const scopedRun=parseResearchRunBody(memo.body);
        if (scopedRun?.isolatedCodebook&&(!context.researchWrite||scopedRun.archived)) {
          fail('RESEARCH_SCOPE_INVALID','请通过当前研究任务的报告入口处理。',409);
        }
        const previous = Object.fromEntries(['title', 'body', 'status', 'citations', 'actor', 'updatedAt'].map((key) => [key, clone(memo[key])]));
        if (payload.status !== undefined && payload.status !== 'draft') fail('HUMAN_CONFIRMATION_REQUIRED', '请使用独立的 approve_memo 操作审核备忘录；内容更新始终退回草稿。', 403);
        if (payload.title !== undefined) memo.title = string(payload.title, '备忘录标题', { max: 200 });
        if (payload.body !== undefined) {
          const body = memoBody(payload.body);
          const researchReportFields = value => {
            try {
              const task = JSON.parse(value);
              return task?.format==='cytisus-research-run' && task.version===1 ? task : null;
            } catch { return null; }
          };
          const currentTask = researchReportFields(memo.body), nextTask = researchReportFields(body);
          if (nextTask?.isolatedCodebook&&!context.researchWrite) fail('RESEARCH_SCOPE_INVALID','请通过研究任务保存报告。',409);
          const method = currentTask?.report?.methodReview?.method;
          if (['framework','thematic-reflexive'].includes(method) && nextTask?.report?.methodReview?.method!==method) {
            fail('RESEARCH_METHOD_REVIEW_REQUIRED','请保留报告的方法复核记录。',409);
          }
          const recovering=context.researchWrite&&context.recoverAutoCodingFrom===currentTask?.autoCodingTaskId&&
            currentTask?.isolatedCodebook&&currentTask.stage!=='ready'&&Boolean(nextTask?.autoCodingTaskId);
          const appending = context.researchWrite && context.appendFromTask === currentTask?.autoCodingTaskId &&
            currentTask?.isolatedCodebook && !nextTask?.autoCodingTaskId &&
            nextTask?.sourceBatches?.length === (currentTask.sourceBatches?.length ?? 1) + 1;
          if (currentTask?.autoCodingTaskId && currentTask.autoCodingTaskId !== nextTask?.autoCodingTaskId && !recovering && !appending) {
            fail('AUTO_CODING_RESEARCH_ALREADY_LINKED','请保留报告关联的自动任务。',409);
          }
          memo.body = body;
        }
        if (payload.citations !== undefined) memo.citations = citationsFor(value, payload.citations, contents);
        memo.versions = [...(memo.versions ?? []), previous].slice(-50);
        Object.assign(memo, { status: 'draft', actor: context.actor, updatedAt: now() });
        return memo;
      }
      case 'approve_memo': {
        const memo = memoFor(value, payload.id);
        const scopedRun=parseResearchRunBody(memo.body);
        if (scopedRun?.isolatedCodebook&&(!context.researchWrite||scopedRun.archived)) {
          fail('RESEARCH_SCOPE_INVALID','请通过当前研究任务的报告入口处理。',409);
        }
        if (memo.status === 'approved') fail('MEMO_ALREADY_APPROVED', '该备忘录已经审核。', 409);
        citationsFor(value, memo.citations, contents);
        const previous = Object.fromEntries(['title', 'body', 'status', 'citations', 'actor', 'updatedAt'].map((key) => [key, clone(memo[key])]));
        memo.versions = [...(memo.versions ?? []), previous].slice(-50);
        Object.assign(memo, { status: 'approved', actor: context.actor, updatedAt: now() });
        return memo;
      }
      case 'delete_memo': {
        if (value.researchLayers?.some(layer=>layer.runId===payload.id)) {
          fail('RESEARCH_LAYER_IN_USE','任务已有独立编码，请保留任务及其历史蓝本。',409);
        }
        const memo = memoFor(value, payload.id);
        value.memos = value.memos.filter((item) => item.id !== memo.id);
        return { deleted: memo.id };
      }
      case 'load_demo': {
        if (value.documents.length || value.codes.length || value.codings.length || value.suggestions.length) fail('DEMO_REQUIRES_EMPTY_PROJECT', '示例仅可载入空项目，避免覆盖当前研究材料。', 409);
        value.project.name = '示例 · 城市生活访谈';
        await perform(value, 'import_document', { name: '示例访谈.txt', text: '采访者：你怎样看待社区的变化？\n受访者：新建的公园让我更愿意出门散步，也认识了新的邻居。\n受访者：但生活成本在上升，我有时担心未来的居住压力。\n采访者：有什么可以改进？\n受访者：希望有更多公共活动，让不同年龄的人有机会交流。' }, context, contents);
        for (const code of [{ name: '社区联结', color: '#368b7e', description: '邻里交往、社区参与与归属感。' }, { name: '公共空间', color: '#ca8a3c', description: '公园及其他公共设施的使用体验。' }, { name: '生活压力', color: '#b85c70', description: '生活成本、居住和未来的不确定感。' }]) await perform(value, 'create_code', code, context, contents);
        return { documentId: value.documents[0].id, codeIds: value.codes.map((item) => item.id) };
      }
      case 'new_project': {
        const name = payload.name === undefined ? '未命名项目' : string(payload.name, '项目名称', { max: 200 });
        delete value.codebookReview;
        delete value.researchLayers;
        Object.assign(value, initializeCollections({project:{id:randomUUID(),name,revision:value.project.revision,createdAt:now()},documents:[],codes:[],codings:[],suggestions:[],selection:{documentId:null,start:0,end:0}}));
        return { id: value.project.id, name };
      }
      case 'import_project': {
        const portable = validatePortableProject(payload.project);
        const { texts, ...content } = portable;
        delete value.codebookReview;
        delete value.researchLayers;
        Object.assign(value, content, { selection: { documentId: content.documents[0]?.id ?? null, start: 0, end: 0 } });
        contents.push(...texts);
        return { id: value.project.id, name: value.project.name, documents: value.documents.length, codes: value.codes.length, codings: value.codings.length, suggestions: value.suggestions.length, cases: value.cases.length, memos: value.memos.length };
      }
      case 'transaction': {
        if (!Array.isArray(payload.actions) || !payload.actions.length || payload.actions.length > 100) fail('INVALID_TRANSACTION', '事务必须包含 1 至 100 个操作。');
        const results = [];
        for (const item of payload.actions) {
          if (!item || ['transaction', 'undo', 'load_demo', 'new_project', 'import_project'].includes(item.action)) fail('INVALID_TRANSACTION', '事务不能嵌套或包含撤销、项目替换或载入示例操作。');
          results.push(await perform(value, item.action, item.payload ?? {}, context, contents));
        }
        return results;
      }
      default: fail('UNKNOWN_ACTION', `不支持的操作：${String(action).slice(0, 100)}`);
    }
  }
  const summaries = { delete_research_run: '彻底删除研究任务', rename_project: '修改项目名称', import_document: '导入文档', delete_document: '删除资料', edit_document_text: '编辑资料正文', submit_codebook_review: '提交码本确认草案', resolve_codebook_review: '处理码本确认', create_code: '创建编码', update_code: '修改编码', merge_codes: '合并编码', delete_code: '删除编码', remove_codings: '批量移除编码引用', create_case: '创建案例', update_case: '修改案例', assign_case_sources: '设置案例资料', delete_case: '删除案例', select_document: '打开文档', select_range: '选择文本范围', apply_coding: '手动编码', propose_coding: '提交编码建议', accept_suggestions: '确认编码建议', reject_suggestion: '拒绝编码建议', remove_coding: '移除编码引用', create_memo: '创建分析草稿', update_memo: '修订分析草稿', approve_memo: '审核分析备忘录', delete_memo: '删除分析备忘录', undo: '撤销上一步内容修改', load_demo: '载入合成示例', transaction: '提交批量事务', new_project: '创建空白项目', import_project: '打开便携项目' };
  async function execute(action, payload, rawContext) {
    if (closed) fail('DOMAIN_CLOSED', '工作区已关闭。', 503);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail('INVALID_PAYLOAD', '操作参数必须是对象。');
    const context = { channel: rawContext.channel ?? 'agent', actor: string(rawContext.actor ?? '未命名 AI', '操作者', { max: 200 }), requestId: rawContext.requestId,
      autoCodebookBasis:rawContext.autoCodebookBasis,autoCodebookSource:rawContext.autoCodebookSource,researchRunId:rawContext.researchRunId,researchWrite:rawContext.researchWrite,
      appendFromTask:rawContext.appendFromTask,chatResearchWrite:rawContext.chatResearchWrite,
      recoverAutoCodingFrom:rawContext.recoverAutoCodingFrom };
    if (!['ui', 'agent', 'agent-approved'].includes(context.channel)) fail('INVALID_CHANNEL', '来源通道无效。');
    if (context.requestId !== undefined) context.requestId = string(context.requestId, '请求 ID', { max: 200 });
    const requestFingerprint = context.requestId ? fingerprint({ action, payload, actor: context.actor, researchRunId:context.researchRunId }) : null;
    if (context.requestId) {
      const cached = store.getRequest(context.channel, context.requestId, state.project.id);
      if (cached) {
        if (cached.fingerprint !== requestFingerprint) fail('REQUEST_ID_CONFLICT', '该请求 ID 已用于其他参数，请为新操作生成新的请求 ID。', 409);
        return { state: publicState(), result: clone(cached.result), replayed: true };
      }
    }
    if (context.channel === 'agent-approved') {
      const approval = rawContext.approval;
      const operations = action === 'transaction' ? payload.actions : [{ action, payload }];
      if (!approval || approval.projectId !== state.project.id || approval.revision !== state.project.revision || approval.operationsSha256 !== fingerprint(operations)) fail('APPROVAL_MISMATCH', '已批准操作与当前项目、版本或精确参数不一致；请重新预览并由用户批准。', 409);
    }
    if (rawContext.expectedRevision !== undefined && (!Number.isSafeInteger(rawContext.expectedRevision) || rawContext.expectedRevision !== state.project.revision)) fail('REVISION_CONFLICT', `工作区已更新（当前版本 ${state.project.revision}），请刷新后重试。`, 409);
    if (rawContext.signal?.aborted) fail('AI_CANCELLED', '请求已取消。', 409);
    assertMutationAllowed?.(action,payload);
    const previous = state;
    let next = copyForMutation(state);
    const contents = [];
    let result;
    if (action === 'undo') {
      if (!['ui', 'agent-approved'].includes(context.channel)) fail('HUMAN_CONFIRMATION_REQUIRED', '撤销需要用户在界面批准。', 403);
      const snapshot = store.peekUndo();
      if (!snapshot) fail('NOTHING_TO_UNDO', '没有可撤销的操作。', 409);
      if ((payload.expectedAction !== undefined && payload.expectedAction !== snapshot.action) || (payload.expectedRevision !== undefined && payload.expectedRevision !== state.project.revision) || (payload.projectId !== undefined && payload.projectId !== state.project.id)) fail('UNDO_CONFLICT', '最新可撤销操作已经变化，请刷新并重新预览。', 409);
      next = initializeCollections(snapshot.state);
      result = { undone: snapshot.action };
    } else {
      const layer=context.researchRunId?researchLayer(next,context.researchRunId,true):null;
      if (context.researchRunId&&!layer) fail('RESEARCH_SCOPE_INVALID','当前研究任务没有独立编码范围。',409);
      if (!layer) result=await perform(next,action,payload,context,contents);
      else {
        const operations=action==='transaction'?payload.actions:[{action,payload}];
        const run=parseResearchRunBody(next.memos.find(memo=>memo.id===layer.runId)?.body);
        if (run.archived||!Array.isArray(operations)||!operations.length||operations.some(op=>!scopedActions.has(op.action)||
            (op.payload?.documentId&&!run.protocol.sourceIds.includes(op.payload.documentId)))) {
          fail('RESEARCH_SCOPE_INVALID','这项操作超出当前任务的编码范围。',409);
        }
        const write=rawContext.codingWriteBasis;
        if (write&&(action!=='propose_coding'||write.projectId!==next.project.id||
            write.reviewId!==layer.codebookReview?.id||write.taskId!==run.autoCodingTaskId||
            write.documentId!==payload.documentId||documentFor(next,write.documentId).sha256!==write.sha256)) {
          fail('STALE_AUTO_CODING_PLAN','任务的原文或码本已变化，未保存模型建议。',409);
        }
        if (action==='submit_codebook_review'&&(context.autoCodebookBasis?.runId!==layer.runId||layer.codebookReview?.status==='approved')) {
          fail('RESEARCH_SCOPE_INVALID','已批准的任务码本保持原版本。',409);
        }
        const bindings=approvedCodebookBindings(layer.codebookReview,layer.codes);
        if(operations.some(op=>['create_code','update_code','delete_code'].includes(op.action)&&context.channel!=='ui')){
          fail('HUMAN_CONFIRMATION_REQUIRED','研究码本的手动修改由研究者在界面完成。',403);
        }
        const approvedIds=new Set(layer.codebookReview?.status==='approved'?layer.codebookReview.items.map(item=>item.codeId):[]);
        const scoped=projectResearchLayer(next,layer);
        if(operations.some(op=>['update_code','delete_code'].includes(op.action)&&[...approvedIds].some(id=>
          id===op.payload.id||isDescendant(scoped,id,op.payload.id)))){
          fail('CODEBOOK_REVIEW_REQUIRED','该编码或其下级属于已批准的码本，请在码本版本流程中确认修改。',409);
        }
        if (operations.some(op=>op.action==='propose_coding'&&!bindings.has(op.payload.codeId)||
            op.action==='apply_coding'&&!(context.channel==='ui'?layer.codes.some(code=>code.id===op.payload.codeId):bindings.has(op.payload.codeId)))) {
          fail('RESEARCH_SCOPE_INVALID','请选择当前任务已批准的编码。',409);
        }
        if (action==='claim_history') {
          const original=next.codings.find(item=>item.id===payload.id);
          if (!original||!run.protocol.sourceIds.includes(original.documentId)||
              !approvedCodebookBindings(layer.codebookReview,layer.codes).has(payload.codeId)) {
            fail('RESEARCH_SCOPE_INVALID','历史引文或目标编码超出当前任务。',409);
          }
          const {documentId,start,end,text:quote}=original;
          result=await perform(scoped,'apply_coding',{documentId,start,end,quote,codeId:payload.codeId,
            memo:'从项目历史引用 '+original.id+' 复制'},context,contents);
        } else if (write) {
          const accepted=scoped.suggestions.find(item=>item.status==='accepted'&&!item.sceneBasis&&
            item.codebookReviewId===write.reviewId&&item.documentId===payload.documentId&&item.codeId===payload.codeId&&
            item.start===payload.start&&item.end===payload.end&&item.text===payload.quote&&
            scoped.codings.some(coding=>coding.id===item.codingId));
          result=accepted??await perform(scoped,action,payload,context,contents);
        } else result=await perform(scoped,action,payload,context,contents);
        for (const key of ['codes','codings','suggestions','codebookReview']) layer[key]=scoped[key];
      }
    }
    const selectionOnly = SELECTION_ONLY.has(action) || (action === 'transaction' && payload.actions.every((item) => SELECTION_ONLY.has(item.action)));
    // Revision identifies research content. Navigation persists and is audited,
    // but inspecting source evidence must not invalidate an approved plan.
    next.project.revision = previous.project.revision + (selectionOnly ? 0 : 1);
    let summary = action==='claim_history'?'将项目历史引用 '+payload.id+' 复制到研究任务 '+context.researchRunId:summaries[action] ?? action;
    if (action === 'update_code') {
      const original = codeFor(codingScope(previous,context.researchRunId),result.id);
      const labels = {name: '名称', parentId: '上级编码', color: '颜色', description: '定义与使用边界', aggregate: '子编码统计'};
      const fields = Object.entries(labels).filter(([key]) => (original[key] ?? null) !== (result[key] ?? null)).map(([, label]) => label);
      summary = fields.length ? `修改编码「${result.name}」· ${fields.join('、')}` : `保存编码「${result.name}」· 字段无变化`;
    } else if (action === 'transaction' && payload.actions.length === 2 && payload.actions[0].action === 'apply_coding' && payload.actions[1].action === 'reject_suggestion') {
      summary = '保存人工编码并拒绝原建议';
    }
    const event = { id: randomUUID(), projectId: next.project.id, action, summary, actor: context.actor, channel: context.channel, requestId: context.requestId, createdAt: now(), revision: next.project.revision };
    // Activity is an append-only view; undo restores research state, never erases audit.
    const activity = action === 'undo' && previous.project.id !== next.project.id ? next.activity : previous.activity;
    next.activity = [...activity.filter(entry => entry.projectId === next.project.id), event].slice(-100);
    const request = context.requestId ? { channel: context.channel, requestId: context.requestId, fingerprint: requestFingerprint, result } : undefined;
    const auditRow = { revision: next.project.revision, actor: event.actor, channel: event.channel, action: event.action, requestId: event.requestId ?? null, createdAt: event.createdAt, summary: event.summary };
    let budget;
    if (selectionOnly && portableBudget) {
      const {bytes, auditCount} = portableBudget;
      budget = {bytes:bytes + (auditCount ? 1 : 0) + Buffer.byteLength(JSON.stringify(auditRow)), auditCount:auditCount + 1};
      if (budget.auditCount > PORTABLE_ENTITY_LIMITS.audit) fail('PROJECT_ENTITY_LIMIT','项目操作记录达到导出上限。',413);
      if (budget.bytes > testPortableBudgetBytes) fail('PROJECT_TOO_LARGE', '项目操作记录达到便携导出上限。请保存项目后重试。',413);
    } else {
      const audit = [...store.getAudit(next.project.id), auditRow];
      budget = {bytes:assertPortableBudget(portableFor(next, contents, audit)), auditCount:audit.length};
    }
    if (rawContext.signal?.aborted) fail('AI_CANCELLED', '请求已取消。', 409);
    assertMutationAllowed?.(action,payload);
    const deletedRunId=action==='delete_research_run'?result.deleted:undefined;
    store.commit(next, { previous: action === 'undo' || selectionOnly || deletedRunId ? undefined : previous,
      contents, event, undo: action === 'undo', request, deletedRunId });
    state = next;
    portableBudget = budget;
    return { state: publicState(), result: clone(result) };
  }
  return {
    getResearchLayer(runId) {
      const layer=researchLayer(state,runId);
      if (!layer) return layer;
      const {versions,...current}=layer;
      return clone(current);
    },
    getResearchCodebookHistory(runId) {
      return (researchLayer(state,runId)?.versions??[]).map(({codebookReview,codes,codings,status})=>({
        id:codebookReview.id,approvedAt:codebookReview.resolvedAt,codeCount:codes.length,
        codingCount:codings.length,reportApproved:status==='approved',
      }));
    },
    getHistoricResearchCodebook(runId,versionId) {
      return clone(researchLayer(state,runId)?.versions?.find(entry=>entry.codebookReview.id===versionId)?.codebookReview);
    },
    // Metadata-only reads do not need to materialize every coding and suggestion.
    getProject() { return clone(state.project); },
    getState(runId) { return publicState(codingScope(state,runId)); },
    getCodebookReview() { return { review: clone(state.codebookReview ?? null), revision: state.project.revision }; },
    previewDocumentEdit(payload) {
      return {...editDocument(copyForMutation(state),payload,[]),revision:state.project.revision};
    },
    getDocument(id) { const metadata = documentFor(state, id); return { ...clone(metadata), text: textFor(id) }; },
    getOriginalDocument(id) {
      const document = documentFor(state, id);
      const bytes = originalFor(document);
      if (!bytes) fail('ORIGINAL_NOT_AVAILABLE', '此资料来自未留存原件的旧项目；原件不可用。正文与证据范围仍可读取。', 404);
      if (bytes.length !== document.originalSize || createHash('sha256').update(bytes).digest('hex') !== document.originalSha256) fail('ORIGINAL_INTEGRITY_ERROR', '原件完整性校验失败。', 500);
      return { name: document.name, mimeType: document.mimeType, bytes, sha256: document.originalSha256 };
    },
    validateProject(input) { validatePortableProject(input); return true; },
    getUndoInfo() {
      const snapshot = store.peekUndo();
      return { available: Boolean(snapshot), action: snapshot?.action ?? null, projectId: state.project.id, revision: state.project.revision };
    },
    getRequestResult(channel, requestId) { const result = store.getRequest(channel, requestId, state.project.id); return result ? clone(result) : null; },
    getAudit({ offset = 0, limit = 100 } = {}) {
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) fail('INVALID_PAGINATION', '审计分页 offset 必须非负，limit 必须在 1 至 500 之间。');
      const audit = store.getAudit(state.project.id);
      return { items: clone(audit.slice(offset, offset + limit)), total: audit.length, offset, limit, nextOffset: offset + limit < audit.length ? offset + limit : null };
    },
    previewActions(operations) {
      const operation = queue.then(async () => {
        if (!Array.isArray(operations) || !operations.length || operations.length > 100 || operations.some((item) => !item || typeof item.action !== 'string' || !item.payload || typeof item.payload !== 'object' || Array.isArray(item.payload))) fail('INVALID_TRANSACTION', '预览必须包含 1 至 100 条有效操作。');
        const before = state, next = copyForMutation(state), contents = [];
        if (operations.length === 1 && operations[0].action === 'undo') {
          const snapshot = store.peekUndo();
          if (!snapshot) fail('NOTHING_TO_UNDO', '没有可撤销的操作。', 409);
          const payload = operations[0].payload;
          if ((payload.expectedAction !== undefined && payload.expectedAction !== snapshot.action) || (payload.expectedRevision !== undefined && payload.expectedRevision !== state.project.revision) || (payload.projectId !== undefined && payload.projectId !== state.project.id)) fail('UNDO_CONFLICT', '最新可撤销操作已经变化，请刷新并重新预览。', 409);
          delete next.codebookReview;
          Object.assign(next, initializeCollections(copyForMutation(snapshot.state)));
        } else if (operations.length === 1) {
          if (operations[0].action === 'transaction' || operations[0].action === 'load_demo') fail('INVALID_TRANSACTION', '批准预览不能嵌套事务或载入示例。');
          await perform(next, operations[0].action, operations[0].payload, { channel: 'ui', actor: '操作预览' }, contents);
        } else await perform(next, 'transaction', { actions: operations }, { channel: 'ui', actor: '操作预览' }, contents);
        const collections = ['documents','codes','codings','suggestions','memos','cases',...SCENE_COLLECTIONS];
        const counts = (value) => Object.fromEntries(collections.map((key) => [key, (value[key] ?? []).length]));
        const changes = {};
        for (const key of collections) {
          const previous = new Map((before[key] ?? []).map((item) => [item.id, item]));
          const current = new Map((next[key] ?? []).map((item) => [item.id, item]));
          changes[key] = { added: [...current.keys()].filter((id) => !previous.has(id)).length, removed: [...previous.keys()].filter((id) => !current.has(id)).length, updated: [...current].filter(([id, item]) => previous.has(id) && fingerprint(item) !== fingerprint(previous.get(id))).length };
        }
        assertPortableBudget(portableFor(next, contents, store.getAudit(next.project.id)));
        return { before: counts(before), after: counts(next), changes, warnings: [] };
      });
      queue = operation.catch(() => {});
      return operation;
    },
    /**
     * Explicit immutable snapshot for deterministic analysis. Text is read from
     * the store here; the analysis module still validates every coordinate and
     * version. This does not expose a live database handle or write path.
     */
    getAnalysisSnapshot(runId) {
      const value=codingScope(state,runId);
      const documents = value.documents.map((document) => {
        const text = textFor(document.id);
        return { id: document.id, name: document.name, text, version: document.sha256, sha256: document.sha256, ...(document.role ? {role:document.role} : {}) };
      });
      const versions = new Map(documents.map((document) => [document.id, document.version]));
      return {
        schemaVersion: 1,
        project: { id: state.project.id, name: state.project.name, version: state.project.revision },
        coordinateSystem: { unit: 'utf16-code-unit', interval: 'half-open' },
        origin: { kind: 'independent', adapter: 'cytisus' },
        sources: documents,
        codes: value.codes.map((code) => ({ id: code.id, name: code.name, parentId: code.parentId ?? null, aggregate: code.aggregate ?? false })),
        references: value.codings.map((coding) => ({ id: coding.id, sourceId: coding.documentId, codeId: coding.codeId, start: coding.start, end: coding.end, actor: coding.actor, sourceVersion: versions.get(coding.documentId) })),
        ...(state.scenes.length ? {scenes:clone(state.scenes)} : {}),
        ...(state.sceneComparisons.length ? {sceneComparisons:clone(state.sceneComparisons)} : {}),
        cases: state.cases.map((item) => ({ id: item.id, name: item.name, attributes: clone(item.attributes), sourceIds: clone(item.sourceIds) })),
      };
    },
    dispatch(action, payload = {}, context = {}) {
      const operation = queue.then(() => execute(action, payload, context));
      queue = operation.catch(() => {});
      return operation;
    },
    resetSession() {
      const operation=queue.then(()=>{
        if(closed)fail('STORE_CLOSED','工作台已经关闭。',409);
        const next=initializeCollections({schemaVersion:1,project:{id:randomUUID(),name:'未命名项目',revision:state.project.revision+1,createdAt:now()},documents:[],codes:[],codings:[],suggestions:[],selection:{documentId:null,start:0,end:0},activity:[]});
      store.resetSession(next);state=next;portableBudget=undefined;return publicState();
      });
      queue=operation.catch(()=>{});return operation;
    },
    exportProject() {
      const project = portableFor(state, undefined, store.getAudit(state.project.id));
      assertPortableBudget(project);
      return {...project,frameworkMatrices:clone(project.frameworkMatrices)};
    },
    close() { closed = true; store.close(); },
  };
}
