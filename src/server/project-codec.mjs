import {createHash} from 'node:crypto';
import {validateFormatting} from '../shared/document-formatting.mjs';
import {PROJECT_FORMAT,isProjectEnvelope} from '../shared/project-format.mjs';
import {validateDocumentText,IMPORT_LIMITS} from './imports.mjs';
import {citationSchema,validateArchivedMatrices} from './case-references.mjs';
import {SCENE_COLLECTIONS,documentRole,parseStoredCodingBasis,validatePortableScenes} from './scenes.mjs';
import {validateStoredCodebookReview} from './codebook-review.mjs';
import {parseResearchRunBody} from './research-schema.mjs';
import {layersWithHistory,validateTaskBindings} from './research-layer.mjs';
import {codeFor,color,fail,memoBody,referenceKey,string,MAX_SUGGESTION_RATIONALE} from './project-fields.mjs';
import {fingerprint} from './fingerprint.mjs';

export const PROJECT_IMPORT_LIMIT = 64 * 1024 * 1024;
export const PORTABLE_ENTITY_LIMITS = Object.freeze({ documents: 5000, codes: 10000, codings: 100000, suggestions: 100000, cases: 10000, memos: 10000, audit: 1000000, frameworkMatrices:100, scenes:10000, sceneComparisons:10000 });

const clone=structuredClone;

// Read source bytes through the domain. Import validates the supplied documents
// and their coordinates without committing or modifying the current project.
export function createProjectCodec({textFor,originalFor,validateRange,citationsFor,byteLimit}) {
  function portableFor(value, contents, audit) {
    const allLayers = layersWithHistory(value);
    for (const [key, maximum] of Object.entries(PORTABLE_ENTITY_LIMITS)) {
      const items = key === 'audit' ? audit : value[key];
      if (items.length+allLayers.reduce((sum,layer)=>sum+(layer[key]?.length??0),0) > maximum) fail('PROJECT_ENTITY_LIMIT', `项目的 ${key} 不能超过 ${maximum} 条，否则导出后无法重新打开。`, 413);
    }
    const haveScenes = SCENE_COLLECTIONS.some(key => value[key].length) || value.documents.some(item => item.role) ||
      value.codings.some(item => item.sceneBasis) || value.suggestions.some(item => item.sceneBasis);
    const hasLayers=Boolean(value.researchLayers?.length);
    const hasHistory=value.researchLayers?.some(layer=>layer.versions?.length);
    const documents=value.documents.map(document=>{
      const bytes=originalFor(document,contents);
      const {formattingHash,...portableDocument}=document;
      return {
        ...clone(portableDocument),
        text:textFor(document.id,contents,value),
        originalAvailability:bytes?'available':'legacy-unavailable',
        ...(bytes?{originalBase64:bytes.toString('base64')}:{}),
      };
    });
    return {
      format:PROJECT_FORMAT,
      schemaVersion:hasHistory?7:hasLayers?6:haveScenes?5:4,
      coordinateSystem:{unit:'utf16-code-unit',interval:'half-open',documentImmutable:true},
      exportedAt:new Date().toISOString(),
      project:clone(value.project),
      documents,
      codes:clone(value.codes),
      codings:clone(value.codings),
      suggestions:clone(value.suggestions),
      cases:clone(value.cases),
      frameworkMatrices:value.frameworkMatrices??[],
      memos:clone(value.memos??[]),
      audit,
      ...(value.codebookReview?{codebookReview:clone(value.codebookReview)}:{}),
      ...(haveScenes||hasLayers?{scenes:clone(value.scenes),sceneComparisons:clone(value.sceneComparisons)}:{}),
      ...(hasLayers?{researchLayers:clone(value.researchLayers)}:{}),
      limitations: ['Cytisus 自有研究工作区格式，请使用 Cytisus 打开。', '正文坐标绑定该版本的工作区文本；编辑后的正文及 PDF/DOCX 引文不映射到原件坐标。', '旧项目缺失的原件标记为 legacy-unavailable，不会根据提取文本伪造原文件。'],
    };
  }
  function assertPortableBudget(portable) {
    // Count exactly the compact JSON representation without constructing a
    // project-sized string. Stop as soon as the budget is exceeded; a legal
    // transaction can otherwise repeat a long quotation up to 100 times.
    let bytes = 2;
    const add = (size) => {
      bytes += size;
      if (bytes > byteLimit) fail('PROJECT_TOO_LARGE', `项目超过便携导出大小上限（${byteLimit} 字节）。请拆分项目后重试；当前操作未保存。`, 413);
    };
    let firstProperty = true;
    for (const [key, value] of Object.entries(portable)) {
      add((firstProperty ? 0 : 1) + Buffer.byteLength(JSON.stringify(key), 'utf8') + 1);
      firstProperty = false;
      if (Array.isArray(value)) {
        add(2);
        for (let index = 0; index < value.length; index++) add((index ? 1 : 0) + Buffer.byteLength(JSON.stringify(value[index]) ?? 'null', 'utf8'));
      } else add(Buffer.byteLength(JSON.stringify(value), 'utf8'));
    }
    return bytes;
  }
  function validatePortableProject(input, validatedSources) {
    const bad = (message) => fail('INVALID_PORTABLE_PROJECT', message, 422);
    const object = (item, fields, label) => {
      if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some((key) => !fields.includes(key))) bad(`${label} 的结构无效或包含未知字段。`);
      return item;
    };
    const uuid = (id, label) => { if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) bad(`${label} 必须是规范的小写 UUID。`); return id; };
    const date = (value, label) => { if (typeof value !== 'string' || value.length > 40 || Number.isNaN(Date.parse(value))) bad(`${label} 必须是有效时间。`); return value; };
    const hash = (value, label) => { if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) bad(`${label} 必须是 SHA-256。`); return value; };
    let json;
    try { json = JSON.stringify(input); } catch { bad('项目必须是可序列化的 JSON 对象。'); }
    if (!json || Buffer.byteLength(json, 'utf8') > PROJECT_IMPORT_LIMIT) fail('PROJECT_TOO_LARGE', '便携项目 JSON 不能超过 64 MiB。', 413);
    const sceneFields = input?.schemaVersion >= 5 ? SCENE_COLLECTIONS : [];
    // Retired per-range speaker attribution keys are accepted from legacy files and ignored below.
    object(input, ['format', 'schemaVersion', 'coordinateSystem', 'exportedAt', 'project', 'documents', 'codes', 'codings', 'suggestions', 'cases', 'memos', 'audit', 'limitations','caseReferences','caseReferenceReviews','frameworkMatrices', 'codebookReview', ...(input?.schemaVersion>=6?['researchLayers']:[]), ...sceneFields], '项目');
    if (!isProjectEnvelope(input)) bad('仅支持结构完整、格式版本 1 至 7 的 Cytisus 项目。');
    object(input.coordinateSystem, ['unit', 'interval', 'documentImmutable'], '坐标协议');
    if (input.coordinateSystem.unit !== 'utf16-code-unit' || input.coordinateSystem.interval !== 'half-open' || input.coordinateSystem.documentImmutable !== true) bad('项目的坐标协议不兼容。');
    for (const [key, maximum] of Object.entries(PORTABLE_ENTITY_LIMITS)) {
      if (key === 'frameworkMatrices' && input.schemaVersion < 4 && input[key] === undefined) continue;
      if (SCENE_COLLECTIONS.includes(key) && input.schemaVersion < 5) continue;
      if (key === 'cases' && input.schemaVersion === 1 && input[key] === undefined) continue;
      if (key === 'memos' && input.schemaVersion < 3 && input[key] === undefined) continue;
      if (!Array.isArray(input[key]) || input[key].length > maximum) bad(`${key} 必须是数组，且最多 ${maximum} 条。`);
    }
    object(input.project, ['id', 'name', 'revision', 'createdAt'], '项目元数据');
    if (!Number.isSafeInteger(input.project.revision) || input.project.revision < 0) bad('来源项目版本无效。');
    const allIds = new Set();
    const entityId = (id, label) => { uuid(id, label); if (allIds.has(id)) bad(`项目中 ID 重复：${id}`); allIds.add(id); return id; };
    const portable = {
      project: { id: entityId(input.project.id, '项目 ID'), name: string(input.project.name, '项目名称', { max: 200 }), revision: input.project.revision, createdAt: date(input.project.createdAt, '项目创建时间') },
      documents: [], codes: [], codings: [], suggestions: [], cases: [], memos: [], texts: [],
    };
    const allowedMimeTypes = new Set(['text/plain', 'text/markdown', 'text/csv', 'application/json', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/pdf']);
    if (validatedSources) {
      portable.documents=validatedSources.documents;
      portable.texts=validatedSources.texts;
      for (const doc of portable.documents) allIds.add(doc.id);
    }
    for (const original of validatedSources?[]:input.documents) {
      object(original, ['id', 'name', 'mimeType', 'length', 'sha256', 'createdAt', 'originalSha256', 'originalSize', 'importMode', 'importedTextSha256', 'formatting', 'text', 'originalBase64', 'originalAvailability', 'extraction', ...(sceneFields.length ? ['role'] : [])], '文档');
      const id = entityId(original.id, '文档 ID');
      const text = validateDocumentText(original.text);
      const sha256 = hash(original.sha256, '文档正文哈希');
      if (createHash('sha256').update(text, 'utf8').digest('hex') !== sha256) bad('文档 SHA-256 与正文不一致。');
      if (!Number.isSafeInteger(original.length) || original.length !== text.length) bad('文档长度与 UTF-16 正文不一致。');
      if (!allowedMimeTypes.has(original.mimeType)) bad('文档 MIME 类型不受支持。');
      if (typeof original.name !== 'string' || /[\r\n]/.test(original.name)) bad('文档名称无效。');
      const document = { id, name: string(original.name, '文档名称', { max: 255 }), mimeType: original.mimeType, length: text.length, sha256, createdAt: date(original.createdAt, '文档导入时间') };
      if (original.role !== undefined) document.role = documentRole(original.role);
      if (original.originalSha256 !== undefined) document.originalSha256 = hash(original.originalSha256, '原始文件哈希');
      if (original.originalSize !== undefined) {
        if (!Number.isSafeInteger(original.originalSize) || original.originalSize < 0 || original.originalSize > IMPORT_LIMITS.bytes) bad('原始文件大小元数据超出限制。');
        document.originalSize = original.originalSize;
      }
      if (original.importMode !== undefined) { if (!['docx-main-text', 'pdf-text', 'utf8-text'].includes(original.importMode)) bad('文档导入模式无效。'); document.importMode = original.importMode; }
      let originalBytes;
      if (original.originalBase64 !== undefined) {
        if (typeof original.originalBase64 !== 'string' || !original.originalBase64.length || original.originalBase64.length > Math.ceil(IMPORT_LIMITS.bytes / 3) * 4 || original.originalBase64.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(original.originalBase64)) bad('原件必须是规范的非空 Base64。');
        const padding = original.originalBase64.endsWith('==') ? 2 : original.originalBase64.endsWith('=') ? 1 : 0;
        const firstPadding = original.originalBase64.indexOf('=');
        if (firstPadding !== -1 && firstPadding !== original.originalBase64.length - padding) bad('原件必须是规范 Base64，填充只能位于末尾。');
        originalBytes = Buffer.from(original.originalBase64, 'base64');
        if (originalBytes.length > IMPORT_LIMITS.bytes || originalBytes.toString('base64') !== original.originalBase64) bad('原件 Base64 或大小无效。');
        if (originalBytes.length !== document.originalSize || createHash('sha256').update(originalBytes).digest('hex') !== document.originalSha256) bad('原件大小或 SHA-256 与内容不一致。');
        if (original.originalAvailability !== 'available') bad('含原件的资料必须标记 originalAvailability=available。');
        document.originalAvailability = 'available';
      } else {
        if (input.schemaVersion >= 3 && original.originalAvailability !== 'legacy-unavailable') bad('v3 资料缺少原件，必须明确标记 legacy-unavailable。');
        document.originalAvailability = 'legacy-unavailable';
      }
      if (original.importedTextSha256 !== undefined) {
        document.importedTextSha256 = hash(original.importedTextSha256, '导入时正文哈希');
        if (document.importedTextSha256 === sha256) bad('编辑标记需要不同的导入时正文哈希。');
      }
      if (original.extraction !== undefined) {
        object(original.extraction, ['version', 'engine', 'mode', 'coordinateUnit', 'mapping', 'sourceCoordinateUnit'], '提取元数据');
        const expected = original.importMode === 'utf8-text' ? { engine: 'utf8', ...(document.importedTextSha256 ? {mapping:'text-only',sourceCoordinateUnit:'unavailable'} : {mapping:'identity',sourceCoordinateUnit:'utf16-code-unit'}) } : original.importMode === 'docx-main-text' ? { engine: 'docx-main-text', mapping: 'text-only', sourceCoordinateUnit: 'unavailable' } : original.importMode === 'pdf-text' ? { engine: 'pdfkit', mapping: 'text-only', sourceCoordinateUnit: 'unavailable' } : null;
        if (!expected || original.extraction.version !== '1' || original.extraction.mode !== original.importMode || original.extraction.coordinateUnit !== 'utf16-code-unit' || original.extraction.engine !== expected.engine || original.extraction.mapping !== expected.mapping || (original.extraction.sourceCoordinateUnit !== undefined && original.extraction.sourceCoordinateUnit !== expected.sourceCoordinateUnit)) bad('提取元数据与受支持的引擎、模式或坐标协议不一致。');
        document.extraction = clone(original.extraction);
      }
      if (input.schemaVersion >= 3 && originalBytes && !document.extraction) bad('v3 原件资料必须记录提取模式和坐标元数据。');
      if (originalBytes && document.importMode === 'utf8-text') {
        let decoded;
        try { decoded = new TextDecoder('utf-8', { fatal: true }).decode(originalBytes); } catch { bad('UTF-8 原件无法解码。'); }
        if (createHash('sha256').update(decoded).digest('hex') !== (document.importedTextSha256 ?? sha256)) bad('导入时正文与 UTF-8 原件不一致。');
      }
      const formatting = validateFormatting(original.formatting,text);
      if (formatting) Object.assign(document,{formatting,formattingHash:fingerprint(formatting)});
      portable.documents.push(document);
      portable.texts.push({ id, text, sha256, ...(originalBytes ? { originalBytes, originalSha256: document.originalSha256 } : {}) });
    }
    for (const original of input.codes) {
      object(original, ['id', 'name', 'color', 'parentId', 'aggregate', 'description', 'createdAt'], '编码');
      if (original.aggregate !== undefined && typeof original.aggregate !== 'boolean') bad('编码 aggregate 必须是布尔值。');
      const code = { id: entityId(original.id, '编码 ID'), name: string(original.name, '编码名称', { max: 200 }), color: color(original.color), parentId: original.parentId === null ? null : uuid(original.parentId, '父编码 ID'), aggregate: original.aggregate ?? false, description: string(original.description, '编码说明', { max: 5000, empty: true }), createdAt: date(original.createdAt, '编码创建时间') };
      portable.codes.push(code);
    }
    const codeMap = new Map(portable.codes.map((item) => [item.id, item]));
    const knownAcyclic = new Set();
    const codeNames = new Set();
    for (const code of portable.codes) {
      const key = `${code.parentId}:${code.name.normalize('NFKC').toLowerCase()}`;
      if (codeNames.has(key)) bad('同层级存在重复编码名称。');
      codeNames.add(key);
      const path = new Set();
      let node = code;
      while (node && !knownAcyclic.has(node.id)) {
        if (path.has(node.id)) bad('编码层级存在循环。');
        path.add(node.id);
        if (node.parentId && !codeMap.has(node.parentId)) bad('父编码引用不存在。');
        node = node.parentId ? codeMap.get(node.parentId) : null;
      }
      for (const id of path) knownAcyclic.add(id);
    }
    const codingKeys = new Set();
    const reference = (original) => {
      uuid(original.documentId, '引用文档 ID');
      uuid(original.codeId, '引用编码 ID');
      codeFor(portable, original.codeId);
      if (typeof original.text !== 'string') bad('编码引用缺少原文 text。');
      return { ...validateRange(portable, { ...original, quote: original.text }, portable.texts), codeId: original.codeId };
    };
    for (const original of input.codings) {
      object(original, ['id', 'documentId', 'codeId', 'start', 'end', 'text', 'actor', 'origin', 'createdAt', 'memo', ...(sceneFields.length ? ['sceneBasis'] : [])], '正式编码引用');
      if (!['manual', 'accepted-suggestion'].includes(original.origin)) bad('正式编码来源无效。');
      const coding = { id: entityId(original.id, '编码引用 ID'), ...reference(original), actor: string(original.actor, '编码操作者', { max: 200 }), origin: original.origin, createdAt: date(original.createdAt, '编码时间'), memo: original.memo === undefined ? '' : string(original.memo, '编码备注', { max: 5000, empty: true }) };
      if (original.sceneBasis !== undefined) coding.sceneBasis = parseStoredCodingBasis(original.sceneBasis);
      const key = referenceKey(coding);
      if (codingKeys.has(key)) bad('存在重复的正式编码引用。');
      codingKeys.add(key);
      portable.codings.push(coding);
    }
    const codingMap = new Map(portable.codings.map((item) => [item.id, item]));
    const pendingKeys = new Set();
    for (const original of input.suggestions) {
      object(original, ['id', 'documentId', 'codeId', 'start', 'end', 'text', 'actor', 'origin', 'createdAt', 'status', 'rationale', 'confidence', 'reviewedBy', 'reviewedAt', 'codingId', 'codebookReviewId', 'codebookFingerprint', 'previousEvidence', ...(sceneFields.length ? ['sceneBasis'] : [])], '编码建议');
      if (!['pending', 'accepted', 'rejected'].includes(original.status) || !['ai', 'ui'].includes(original.origin)) bad('建议状态或来源无效。');
      if (original.confidence !== null && (typeof original.confidence !== 'number' || !Number.isFinite(original.confidence) || original.confidence < 0 || original.confidence > 1)) bad('建议置信度无效。');
      const suggestion = { id: entityId(original.id, '编码建议 ID'), ...reference(original), actor: string(original.actor, '建议操作者', { max: 200 }), origin: original.origin, createdAt: date(original.createdAt, '建议创建时间'), status: original.status, rationale: string(original.rationale, '建议依据', { max: MAX_SUGGESTION_RATIONALE, empty: true }), confidence: original.confidence };
      if (original.sceneBasis !== undefined) suggestion.sceneBasis = parseStoredCodingBasis(original.sceneBasis);
      if (original.previousEvidence !== undefined) {
        const history = citationSchema.safeParse(original.previousEvidence);
        if (!history.success || original.origin !== 'ui' || history.data.documentId !== original.documentId || history.data.end-history.data.start !== history.data.quote.length) bad('编码建议的历史引文无效。');
        suggestion.previousEvidence = history.data;
      }
      if (original.codebookReviewId !== undefined || original.codebookFingerprint !== undefined) {
        if (input.schemaVersion < 4 || original.origin !== 'ai') bad('编码建议不能包含此码本记录。');
        suggestion.codebookReviewId = uuid(original.codebookReviewId, '建议所属码本 ID');
        suggestion.codebookFingerprint = hash(original.codebookFingerprint, '建议所属码本的编码定义');
      }
      if (original.status === 'pending') {
        const key = `${referenceKey(suggestion)}:${suggestion.codebookReviewId ?? ''}:${suggestion.codebookFingerprint ?? ''}:${suggestion.sceneBasis?.sceneVersion ?? ''}`;
        if (pendingKeys.has(key)) bad('存在重复的待确认建议。');
        pendingKeys.add(key);
        if (original.reviewedAt !== undefined || original.reviewedBy !== undefined || original.codingId !== undefined) bad('待确认建议不能包含审核结果。');
      } else {
        suggestion.reviewedBy = string(original.reviewedBy, '审核者', { max: 200 });
        suggestion.reviewedAt = date(original.reviewedAt, '审核时间');
        if (original.status === 'accepted') {
          const coding = codingMap.get(uuid(original.codingId, '已接受建议的编码引用 ID'));
          if (!coding || referenceKey(coding) !== referenceKey(suggestion)) bad('已接受建议的正式编码引用不存在或不匹配。');
          suggestion.codingId = coding.id;
        } else if (original.codingId !== undefined) bad('已拒绝建议不能指定正式编码引用。');
      }
      portable.suggestions.push(suggestion);
    }
    const documentIds = new Set(portable.documents.map((item) => item.id));
    for (const original of input.cases ?? []) {
      object(original, ['id', 'name', 'attributes', 'sourceIds', 'createdAt'], '案例');
      const caseId = entityId(original.id, '案例 ID');
      if (!Array.isArray(original.sourceIds) || original.sourceIds.length > 5000) bad('案例 sourceIds 必须是最多 5000 个资料 ID 的数组。');
      const sourceIds = [...new Set(original.sourceIds.map((id) => uuid(id, '案例资料 ID')))].sort();
      for (const id of sourceIds) if (!documentIds.has(id)) bad('案例关联的资料不存在。');
      const attributes = original.attributes ?? {};
      if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) bad('案例属性必须是对象。');
      const normalized = {};
      for (const [key, value] of Object.entries(attributes)) {
        if (!key.trim() || key.length > 200 || key.includes('\0')) bad('案例属性名必须是非空文本，且最多 200 个字符。');
        if (!(value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)))) bad('案例属性只支持标量或 null。');
        if (typeof value === 'string' && value.length > 10000) bad('案例属性文本过长。');
        normalized[key] = value;
      }
      portable.cases.push({ id: caseId, name: string(original.name, '案例名称', { max: 200 }), attributes: normalized, sourceIds, createdAt: date(original.createdAt, '案例创建时间') });
    }
    const memoFields = ['title', 'body', 'status', 'citations', 'actor', 'updatedAt'];
    function memoContent(original) {
      if (!['draft', 'approved'].includes(original.status)) bad('备忘录 status 必须是 draft 或 approved。');
      return { title: string(original.title, '备忘录标题', { max: 200 }), body: memoBody(original.body), status: original.status, citations: citationsFor(portable, original.citations, portable.texts), actor: string(original.actor, '备忘录作者', { max: 200 }), updatedAt: date(original.updatedAt, '备忘录更新时间') };
    }
    for (const original of input.memos ?? []) {
      object(original, ['id', ...memoFields, 'createdAt', 'versions'], '分析备忘录');
      if (!Array.isArray(original.versions) || original.versions.length > 50) bad('备忘录修订历史必须是最多 50 条的数组。');
      const versions = original.versions.map((version) => { object(version, memoFields, '备忘录历史版本'); return memoContent(version); });
      portable.memos.push({ id: entityId(original.id, '备忘录 ID'), ...memoContent(original), createdAt: date(original.createdAt, '备忘录创建时间'), versions });
    }
    portable.frameworkMatrices = clone(input.frameworkMatrices ?? []);
    const texts = new Map(portable.texts.map(item => [item.id,item]));
    validateArchivedMatrices(portable.frameworkMatrices);
    for (const item of portable.frameworkMatrices) entityId(item.id,'旧版矩阵存档 ID');
    validatePortableScenes(portable, input, entityId, item => citationsFor(portable,[item],portable.texts)[0]);
    if (input.codebookReview !== undefined) {
      if (input.schemaVersion < 4) bad('码本确认记录需要格式版本 4。');
      portable.codebookReview = validateStoredCodebookReview(input.codebookReview);
      entityId(portable.codebookReview.id, '码本申请 ID');
    }
    if (input.schemaVersion>=6) {
      if (!Array.isArray(input.researchLayers)||input.researchLayers.length>PORTABLE_ENTITY_LIMITS.memos) bad('研究任务编码层格式无效。');
      const seen=new Set();
      const runById=new Map(portable.memos.map(memo=>[memo.id,parseResearchRunBody(memo.body)]));
      const totals={codes:portable.codes.length,codings:portable.codings.length,suggestions:portable.suggestions.length};
      function parseLayer(layer,runId,run) {
        const {researchLayers: _nested,...envelope}=input;
        const checked=validatePortableProject({...envelope,schemaVersion:5,documents:[],
          codes:layer.codes,codings:layer.codings,suggestions:layer.suggestions,codebookReview:layer.codebookReview,
          cases:[],caseReferences:[],frameworkMatrices:[],sceneComparisons:[],memos:[],audit:[]},portable);
        const sources=new Set(run.protocol.sourceIds);
        if ([...checked.codings,...checked.suggestions].some(item=>!sources.has(item.documentId))) bad('编码引用超出所属研究任务的资料范围。');
        validateTaskBindings(checked,runId,bad);
        if (checked.codebookReview) entityId(checked.codebookReview.id,'任务码本申请 ID');
        for (const key of Object.keys(totals)) {
          totals[key]+=checked[key].length;
          if (totals[key]>PORTABLE_ENTITY_LIMITS[key]) bad('任务与项目编码记录合计超过便携上限。');
          for (const item of checked[key]) entityId(item.id,'任务编码条目 ID');
        }
        return {codes:checked.codes,codings:checked.codings,suggestions:checked.suggestions,codebookReview:checked.codebookReview};
      }
      portable.researchLayers=input.researchLayers.map(layer=>{
        object(layer,['runId','codes','codings','suggestions','codebookReview',...(input.schemaVersion===7?['versions']:[])],'研究任务编码层');
        const run=runById.get(layer.runId);
        if (!run?.isolatedCodebook||seen.has(layer.runId)) bad('研究任务编码层没有唯一的所属任务。');
        seen.add(layer.runId);
        const result={runId:layer.runId,...parseLayer(layer,layer.runId,run)};
        if (layer.versions!==undefined) {
          if (!Array.isArray(layer.versions)||layer.versions.length>49) bad('研究任务历史版本过多。');
          result.versions=layer.versions.map(version=>{
            object(version,['codes','codings','suggestions','codebookReview','body','status','citations'],'历史研究版本');
            const body=memoBody(version.body), prior=parseResearchRunBody(body);
            if (!prior?.isolatedCodebook||!['draft','approved'].includes(version.status)) bad('历史报告格式无效。');
            const parsed=parseLayer(version,layer.runId,prior);
            if (parsed.codebookReview?.status!=='approved') bad('历史版本须为已批准码本。');
            return {...parsed,body,status:version.status,citations:citationsFor(portable,version.citations,portable.texts)};
          });
        }
        if (run.draftFromVersionId&&!result.versions?.some(version=>version.codebookReview.id===run.draftFromVersionId)&&!result.codebookReview) bad('草案来源版本不存在。');
        return result;
      });
    }
    // Foreign audit records are untrusted provenance, not authenticated local
    // actions. The existing local audit remains intact and records this import.
    return portable;
  }

  return {portableFor,assertPortableBudget,validatePortableProject};
}
