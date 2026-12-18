import {createHash, randomUUID} from 'node:crypto';
import {z} from 'zod';

export const SCENE_ACTIONS = ['save_scene', 'remove_scene', 'save_scene_comparison', 'remove_scene_comparison', 'set_document_role'];
export const SCENE_COLLECTIONS = ['scenes', 'sceneComparisons'];
export const DOCUMENT_ROLES = ['transcript', 'field-note', 'other'];

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const text = max => z.string().max(max).refine(value => !value.includes('\0'));
const requiredText = max => text(max).transform(value => value.trim()).refine(Boolean);
const written = z.enum(['confirmed', 'draft']).default('confirmed');
const stored = z.enum(['confirmed', 'draft', 'stale']);
const scope = z.enum(['segment', 'interview']).default('segment');
const audit = {
  actor: requiredText(200), createdBy: requiredText(200), confirmedBy: requiredText(200).optional(),
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
};
const anchor = z.strictObject({
  documentId: uuid, start: z.number().int().nonnegative(), end: z.number().int().positive(),
  quote: z.string().min(1).max(5_000_000), sha256,
});
const condition = z.strictObject({name: requiredText(100), value: requiredText(200), noteId: uuid.optional()});
const noteMetadata = {
  kind: z.enum(['observation', 'reported', 'interpretation', 'unclassified']),
  target: z.enum(['interview', 'recalled', 'other', 'unknown']),
  scope: z.enum(['segment', 'background', 'theme', 'unlocated']),
  origin: z.enum(['independent', 'derived', 'unknown']),
  observedAt: text(200).optional(), recordedAt: text(200).optional(), recordedBy:text(200).optional(),
};
const pin = {
  memoTitle: text(200), memoText: text(100000), memoSha256: sha256,
  memoRevision: sha256, memoAuthor: text(200), memoRecordedAt: z.iso.datetime(),
};
const storedNote = z.union([
  z.strictObject({...noteMetadata, id: uuid, anchor, stale: z.literal(true).optional()}),
  z.strictObject({...noteMetadata, id: uuid, memoId: uuid, ...pin}),
]);
const noteInput = z.strictObject({
  ...noteMetadata, id: uuid.optional(), anchor: anchor.optional(), memoId: uuid.optional(),
  ...Object.fromEntries(Object.entries(pin).map(([key, schema]) => [key, schema.optional()])),
  refreshMemo: z.boolean().optional(), stale: z.boolean().optional(),
});
const sceneFields = {
  title: requiredText(200), anchor, description: text(5000).default(''), scope,
  conditions: z.array(condition).max(40).default([]),
};
const sceneInput = z.strictObject({
  ...sceneFields, id: uuid.optional(), notes: z.array(noteInput).max(100).default([]),
  status: written, version: sha256.optional(),
});
const storedScene = z.strictObject({
  ...sceneFields, id: uuid, notes: z.array(storedNote).max(100), status: stored, version: sha256, ...audit,
});
const unpinnedSide = z.strictObject({sceneId: uuid, noteId: uuid, noteVersion: sha256.optional()});
const pinnedSide = unpinnedSide.extend({noteVersion: sha256});
const comparisonFields = {
  question: requiredText(2000), sceneIds: z.array(uuid).min(1).max(20),
  outcome: z.enum(['agreement', 'partial', 'tension', 'conflict', 'unmentioned', 'missing', 'pending']).default('pending'),
  reason: text(5000).default(''), followUp: text(5000).default(''),
};
const comparisonInput = z.strictObject({
  ...comparisonFields, id: uuid.optional(), status: written, expectedUpdatedAt:z.iso.datetime().optional(),
  left: z.union([anchor, unpinnedSide]).nullish(), right: z.union([anchor, unpinnedSide]).nullish(),
});
const storedComparison = z.strictObject({
  ...comparisonFields, id: uuid, status: stored, ...audit,
  left: z.union([anchor, pinnedSide]).nullable(), right: z.union([anchor, pinnedSide]).nullable(),
});
const proposedBasis = z.strictObject({sceneId: uuid, sceneVersion: sha256.optional(), noteIds: z.array(uuid).max(100).default([])});
const storedBasis = proposedBasis.extend({sceneVersion: sha256});
const removal = z.strictObject({id: uuid});

const fail = (code, message, status = 422) => { throw Object.assign(new Error(message), {code, status}); };
function parse(schema, input) {
  const result = schema.safeParse(input);
  if (!result.success) fail('INVALID_SCENE_DATA', '场景、对读或依据字段不完整或无效。' + result.error.issues.map(item => item.path.join('.')).filter(Boolean).join('、'));
  return result.data;
}
const digestText = value => createHash('sha256').update(value).digest('hex');
function digest(value) {
  return digestText(JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item));
}
const noteVersion = note => digest(note);
function versionScene(scene) {
  const {version, actor, createdBy, confirmedBy, createdAt, updatedAt, ...content} = scene;
  return digest(content);
}

export function documentRole(value) {
  return parse(z.enum(DOCUMENT_ROLES), value);
}
function auditFields(prior, actor, status) {
  const updatedAt = new Date().toISOString();
  return {actor, createdBy: prior?.createdBy ?? actor, createdAt: prior?.createdAt ?? updatedAt, updatedAt,
    ...(status === 'confirmed' ? {confirmedBy: actor} : {})};
}
function isInternalMemo(memo) {
  try { return JSON.parse(memo.body)?.format === 'cytisus-research-run'; }
  catch { return false; }
}
function sceneById(value, id) {
  const scene = value.scenes.find(item => item.id === id);
  if (!scene) fail('SCENE_NOT_FOUND', '找不到该场景。', 404);
  return scene;
}
function comparisonById(value, id) {
  const comparison = value.sceneComparisons.find(item => item.id === id);
  if (!comparison) fail('SCENE_COMPARISON_NOT_FOUND', '找不到该对读记录。', 404);
  return comparison;
}
function assertConditions(scene, live) {
  const names = new Set(), notes = new Map(scene.notes.map(note => [note.id, note]));
  for (const item of scene.conditions) {
    const key = item.name.normalize('NFKC').toLocaleLowerCase();
    if (names.has(key)) fail('DUPLICATE_SCENE_CONDITION', '同一场景中，条件名称不能重复。');
    names.add(key);
    if (!item.noteId) continue;
    const note = notes.get(item.noteId);
    if (!note || note.kind !== 'observation' || note.target !== 'interview' ||
        !['segment','background'].includes(note.scope) || (live && note.stale)) {
      fail('INVALID_SCENE_CONDITION_EVIDENCE', '场景条件需要一条覆盖本次访谈的观察记录。');
    }
  }
}
function saveNote(input, prior, value, validateAnchor) {
  const {id, anchor: source, memoId, refreshMemo, stale, memoTitle, memoText,
    memoSha256, memoRevision, memoAuthor, memoRecordedAt, ...metadata} = input;
  if (Boolean(source) === Boolean(memoId)) fail('INVALID_SCENE_NOTE', '一条备注应选择一段资料原文或一篇备忘录。');
  if (id && !prior) fail('SCENE_NOTE_NOT_FOUND', '找不到该场景原有的备注。', 404);
  const base = {id: id ?? randomUUID(), ...metadata};
  if (source) {
    if (prior?.stale && stale && digest(prior.anchor) === digest(source)) return {...base, anchor:source, stale:true};
    return {...base, anchor: validateAnchor(source)};
  }
  if (!refreshMemo && prior?.memoId === memoId) {
    const pins = Object.fromEntries(Object.keys(pin).map(key => [key, prior[key]]));
    return {...base, memoId, ...pins};
  }
  const memo = value.memos.find(item => item.id === memoId);
  if (!memo || isInternalMemo(memo)) fail('MEMO_NOT_FOUND', '请选择可读的分析备忘录或现场资料。', 404);
  const pins = {memoTitle:memo.title, memoText:memo.body, memoSha256:digestText(memo.body), memoAuthor:memo.actor, memoRecordedAt:memo.updatedAt};
  return {...base, memoId, ...pins, memoRevision:digest({memoId,...pins})};
}
function assertComparison(comparison) {
  if (new Set(comparison.sceneIds).size !== comparison.sceneIds.length) fail('DUPLICATE_SCENE', '对读不能重复列出同一个场景。');
  const {left,right,outcome} = comparison;
  if (!left && !right) fail('COMPARISON_EVIDENCE_REQUIRED', '请至少选一条引文保存对读。');
  if ((!left || !right) && !['missing','pending'].includes(outcome)) fail('COMPARISON_EVIDENCE_REQUIRED', '此判断需要可以比较的两份证据。');
  if (left && right && digest(left) === digest(right)) fail('DUPLICATE_COMPARISON_EVIDENCE','请选择两个不同的证据。');
}
function comparisonSide(value, side, sceneIds, validateAnchor) {
  if (!side) return null;
  if (side.documentId) return validateAnchor(side);
  const scene = sceneById(value, side.sceneId);
  if (!sceneIds.includes(scene.id)) fail('INVALID_COMPARISON_SCENE', '请将备注所在场景加入对读。');
  const note = scene.notes.find(item => item.id === side.noteId);
  if (!note || note.stale) fail('SCENE_NOTE_STALE','此备注已失效或待复核，请先重读。',409);
  return {sceneId:scene.id, noteId:note.id, noteVersion:noteVersion(note)};
}
function staleComparisons(value) {
  const scenes = new Map(value.scenes.map(scene => [scene.id, scene]));
  const staleSide = side => {
    if (!side?.sceneId) return false;
    const note = scenes.get(side.sceneId)?.notes.find(item => item.id === side.noteId);
    return !note || note.stale || noteVersion(note) !== side.noteVersion;
  };
  for (const item of value.sceneComparisons) {
    if (item.sceneIds.some(id => scenes.get(id)?.status === 'stale') || staleSide(item.left) || staleSide(item.right)) item.status = 'stale';
  }
}

export function performSceneAction(value, action, raw, actor, validateAnchor) {
  if (action === 'remove_scene') {
    const {id} = parse(removal, raw);
    sceneById(value, id);
    if (value.sceneComparisons.some(item => item.sceneIds.includes(id))) fail('SCENE_IN_USE', '请先移除此场景相关的对读。', 409);
    value.scenes = value.scenes.filter(item => item.id !== id);
    return {removed:id};
  }
  if (action === 'remove_scene_comparison') {
    const {id} = parse(removal, raw);
    comparisonById(value, id);
    value.sceneComparisons = value.sceneComparisons.filter(item => item.id !== id);
    return {removed:id};
  }
  if (action === 'save_scene') {
    const {id, notes, version, ...fields} = parse(sceneInput, raw);
    const prior = id ? sceneById(value, id) : null;
    if (version && prior?.version !== version) fail('SCENE_VERSION_MISMATCH','场景已修改，请刷新后保存。',409);
    const document = value.documents.find(item => item.id === fields.anchor.documentId);
    if (document?.role === 'field-note') fail('INVALID_SCENE_SOURCE', '请使用访谈文字作为场景正文。');
    const verified = validateAnchor(fields.anchor);
    if (fields.scope === 'interview' && (verified.start !== 0 || verified.end !== document.length)) fail('INVALID_INTERVIEW_RANGE', '整场访谈需覆盖当前整份逐字稿。');
    const scene = {...fields, id:id ?? randomUUID(), anchor:verified, ...auditFields(prior, actor, fields.status),
      notes:notes.map(item => saveNote(item, prior?.notes.find(previous => previous.id === item.id), value, validateAnchor))};
    if (new Set(scene.notes.map(note => note.id)).size !== scene.notes.length) fail('DUPLICATE_SCENE_NOTE', '同一场景中的备注 ID 重复。');
    assertConditions(scene, fields.status === 'confirmed');
    scene.version = versionScene(scene);
    if (prior) value.scenes[value.scenes.indexOf(prior)] = scene;
    else value.scenes.push(scene);
    staleComparisons(value);
    return scene;
  }
  const {id, left, right, expectedUpdatedAt, ...fields} = parse(comparisonInput, raw);
  const prior = id ? comparisonById(value, id) : null;
  if(expectedUpdatedAt && prior?.updatedAt!==expectedUpdatedAt) fail('SCENE_COMPARISON_CHANGED','对读已修改，请刷新后保存。',409);
  const scenes = fields.sceneIds.map(sceneId => sceneById(value, sceneId));
  if (fields.status === 'confirmed' && scenes.some(scene => scene.status !== 'confirmed')) fail('SCENE_NEEDS_REVIEW','请先确认对读涉及的场景。',409);
  const comparison = {
    ...fields, id:id ?? randomUUID(), ...auditFields(prior, actor, fields.status),
    left:comparisonSide(value, left, fields.sceneIds, validateAnchor), right:comparisonSide(value, right, fields.sceneIds, validateAnchor),
  };
  assertComparison(comparison);
  if (prior) value.sceneComparisons[value.sceneComparisons.indexOf(prior)] = comparison;
  else value.sceneComparisons.push(comparison);
  return comparison;
}

export function reviseSceneEvidence(value, documentId, rebase, {deleted = false} = {}) {
  const removedSceneIds = new Set(), removedNotes = new Set();
  let affectedScenes = 0, affectedSceneComparisons = 0;
  const remap = item => item?.documentId === documentId ? rebase(item) : item;
  value.scenes = value.scenes.filter(scene => {
    if (deleted && scene.anchor.documentId === documentId) {
      removedSceneIds.add(scene.id); affectedScenes++; return false;
    }
    const before = scene.version, primary = remap(scene.anchor);
    if (!primary) scene.status = 'stale';
    else scene.anchor = primary;
    scene.notes = scene.notes.flatMap(note => {
      if (note.anchor?.documentId !== documentId) return [note];
      const replacement = remap(note.anchor);
      if (!replacement && deleted) {removedNotes.add(note.id); return [];}
      if (!replacement) return [{...note, stale:true}];
      return [{...note, anchor:replacement}];
    });
    scene.conditions = scene.conditions.filter(item => !removedNotes.has(item.noteId));
    if (scene.conditions.some(item => scene.notes.find(note => note.id === item.noteId)?.stale)) scene.status = 'stale';
    scene.version = versionScene(scene);
    if (before !== scene.version) affectedScenes++;
    return true;
  });
  value.sceneComparisons = value.sceneComparisons.filter(item => {
    const {left, right, status} = item;
    const dropped = item.sceneIds.some(id => removedSceneIds.has(id)) || [left,right].some(side => side?.documentId === documentId || removedNotes.has(side?.noteId));
    if (deleted && dropped) {affectedSceneComparisons++; return false;}
    const next = [remap(left),remap(right)];
    if (left && !next[0] || right && !next[1]) item.status = 'stale';
    item.left = next[0] ?? left;
    item.right = next[1] ?? right;
    if (item.left !== left || item.right !== right || status !== item.status) affectedSceneComparisons++;
    return true;
  });
  const staleBefore = value.sceneComparisons.filter(item => item.status === 'stale').length;
  staleComparisons(value);
  affectedSceneComparisons += value.sceneComparisons.filter(item => item.status === 'stale').length - staleBefore;
  return {affectedScenes, affectedSceneComparisons};
}

export function validatePortableScenes(value, input, entityId, validateAnchor) {
  value.scenes = (input.scenes ?? []).map(item => parse(storedScene,item));
  value.sceneComparisons = (input.sceneComparisons ?? []).map(item => parse(storedComparison,item));
  function checkCitation(citation, stale) {
    if (citation.end - citation.start !== citation.quote.length) fail('INVALID_SCENE_EVIDENCE','场景引文长度与坐标不一致。');
    if (!value.documents.some(item => item.id === citation.documentId)) fail('INVALID_SCENE_EVIDENCE','场景引用的资料不存在。');
    if (!stale) validateAnchor(citation);
  }
  for (const scene of value.scenes) {
    entityId(scene.id, '场景 ID');
    checkCitation(scene.anchor, scene.status === 'stale');
    if (scene.version !== versionScene(scene)) fail('INVALID_SCENE_VERSION','场景内容与记录版本不一致。');
    for (const note of scene.notes) {
      entityId(note.id, '场景备注 ID');
      if (note.anchor) checkCitation(note.anchor, note.stale);
      else {
        const {memoId,memoTitle,memoText,memoSha256,memoRevision,memoAuthor,memoRecordedAt} = note;
        if (digestText(memoText) !== memoSha256 || digest({memoId,memoTitle,memoText,memoSha256,memoAuthor,memoRecordedAt}) !== memoRevision) fail('INVALID_SCENE_MEMO_REVISION','场景备注正文与固定版本不一致。');
      }
    }
    assertConditions(scene, scene.status === 'confirmed');
  }
  for (const comparison of value.sceneComparisons) {
    entityId(comparison.id, '场景对读 ID');
    assertComparison(comparison);
    const scenes = comparison.sceneIds.map(id => sceneById(value,id));
    if (comparison.status === 'confirmed' && scenes.some(scene => scene.status !== 'confirmed')) fail('INVALID_COMPARISON_SCENE','已确认对读包含待复核场景。');
    for (const side of [comparison.left, comparison.right]) {
      if (!side) continue;
      if (side.documentId) checkCitation(side, comparison.status === 'stale');
      else {
        if (!comparison.sceneIds.includes(side.sceneId)) fail('INVALID_COMPARISON_SCENE','对读遗漏备注所属场景。');
        if (comparison.status !== 'stale' && digest(comparisonSide(value,side,comparison.sceneIds,validateAnchor)) !== digest(side)) fail('INVALID_SCENE_NOTE_VERSION','对读与备注版本不一致。');
      }
    }
  }
}

export function parseStoredCodingBasis(value) { return parse(storedBasis, value); }
export function codingSceneBasis(value, raw, reference) {
  if (raw === undefined) return undefined;
  const basis = parse(proposedBasis, raw);
  const scene = sceneById(value, basis.sceneId);
  if (scene.status !== 'confirmed' || basis.sceneVersion && scene.version !== basis.sceneVersion) fail('SCENE_BASIS_STALE','编码依据的场景已修改或待复核。',409);
  const selected = [...new Set(basis.noteIds)].map(id => scene.notes.find(note => note.id === id));
  if (selected.some(item => !item || item.stale)) fail('SCENE_BASIS_STALE','编码依据的备注已失效或待复核。',409);
  const contains = item => item?.documentId === reference.documentId && item.start <= reference.start && item.end >= reference.end;
  if (!contains(scene.anchor) && !selected.some(note => contains(note.anchor))) fail('INVALID_SCENE_BASIS','编码范围必须在场景或所选资料备注中。');
  return {sceneId:scene.id, sceneVersion:scene.version, noteIds:selected.map(item => item.id)};
}
