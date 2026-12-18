import {generatedCodebookStructureIssues} from '../shared/codebook-structure.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {parseResearchRunBody} from './research-schema.mjs';

const fail = (code, message, status = 409) => { throw Object.assign(new Error(message), { code, status }); };
const text = (max, required = false) => z.string().trim().min(required ? 1 : 0).max(max).refine(value => !value.includes('\0'));
const id = z.uuid();
const key = text(100, true);
const name = text(200, true);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);

const draftItem = z.strictObject({
  key,
  name,
  description: text(5000),
  example: text(1000).optional(),
  parentKey: key.nullable().optional(),
  existingCodeId: id.optional(),
  definition:text(5000).optional(),
  inclusion:text(1000).optional(),
  exclusion:text(1000).optional(),
  examples:z.array(z.strictObject({documentId:id,start:z.int().nonnegative(),end:z.int().positive(),
    sha256:digest,quote:z.string().min(1).max(700),kind:z.enum(['typical','boundary'])})).max(4).optional(),
});
const researchBasis=z.strictObject({runId:id,draftId:id,protocolHash:digest,targetDepth:z.int().min(1).max(100).optional(),
  minimumRoots:z.literal(1).optional(),
  sources:z.array(z.strictObject({id,sha256:digest})).min(1).max(500),derivedFrom:z.strictObject({runId:id,versionId:id}).optional()});
export const codebookDraftSchema = z.strictObject({
  title: text(200, true),
  items: z.array(draftItem).min(1).max(100),
  replacesReviewId: id.optional(),
});
const resolutionSchema = z.strictObject({
  id,
  keep: z.array(z.strictObject({key, name:name.optional()})).max(100),
});
const reviewSchema = z.strictObject({
  id,
  title: text(200, true),
  status: z.enum(['pending', 'approved', 'rejected']),
  items: z.array(draftItem.extend({
    existingFingerprint: digest.optional(),
    codeId: id.optional(),
    approvedFingerprint: digest.optional(),
  })).min(1).max(100),
  createdBy: text(200, true),
  createdAt: z.iso.datetime(),
  resolvedBy: text(200, true).optional(),
  resolvedAt: z.iso.datetime().optional(),
  researchBasis:researchBasis.optional(),
  source:z.enum(['generated','existing']).optional(),
});

export const codebookProtocolHash = protocol=>createHash('sha256').update(JSON.stringify(protocol)).digest('hex');

export function codebookBasisIsCurrent(state, basis) {
  const protocol=parseResearchRunBody(state.memos.find(memo=>memo.id===basis.runId)?.body)?.protocol;
  return Boolean(protocol&&codebookProtocolHash(protocol)===basis.protocolHash&&
    basis.sources.every(({id,sha256})=>state.documents.some(doc=>doc.id===id&&doc.sha256===sha256)));
}

function parse(schema, value, message) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) fail('INVALID_CODEBOOK_REVIEW', message, 422);
  return parsed.data;
}

function parentFirst(items) {
  const byKey = new Map(items.map(item => [item.key, item]));
  if (byKey.size !== items.length) fail('INVALID_CODEBOOK_REVIEW', '编码主题的 key 不能重复。', 422);
  const ordered = [];
  const visited = new Set();
  const visiting = new Set();
  function visit(item) {
    if (visited.has(item.key)) return;
    if (visiting.has(item.key)) fail('INVALID_CODEBOOK_REVIEW', '编码主题的层级不能形成循环。', 422);
    visiting.add(item.key);
    if (item.parentKey != null) {
      const parent = byKey.get(item.parentKey);
      if (!parent) fail('INVALID_CODEBOOK_REVIEW', `找不到「${item.name}」的上级主题。`, 422);
      visit(parent);
    }
    visiting.delete(item.key);
    visited.add(item.key);
    ordered.push(item);
  }
  for (const item of items) visit(item);
  return ordered;
}

function codeFingerprint(byId, codeId) {
  const path = [];
  const seen = new Set();
  let nextId = codeId;
  while (nextId != null) {
    const code = byId.get(nextId);
    if (!code || seen.has(nextId)) return null;
    seen.add(nextId);
    path.push([code.id, code.name, code.description ?? '']);
    nextId = code.parentId;
  }
  return createHash('sha256').update(JSON.stringify(path)).digest('hex');
}

export function draftCodebookReview(current, codes, payload, actor) {
  const draft = parse(codebookDraftSchema, payload, '须提供标题及 1 至 100 个编码主题。请检查名称、定义与层级字段。');
  if (draft.replacesReviewId !== current?.id) fail('CODEBOOK_REVIEW_CHANGED', '当前码本申请已变化。请重新读取码本状态并提供当前申请 ID 后提交。');
  const ordered = parentFirst(draft.items);
  const byKey = new Map(ordered.map(item => [item.key, item]));
  const byId = new Map(codes.map(code => [code.id, code]));
  const reused = new Set();
  const items = ordered.map(item => {
    if (!item.existingCodeId) return item;
    const code = byId.get(item.existingCodeId);
    if (!code || item.name !== code.name || item.description !== (code.description ?? '')) {
      fail('CODEBOOK_CODE_CHANGED', `请重新读取「${item.name}」对应的既有编码，原样提交名称与定义。`);
    }
    if (reused.has(code.id)) fail('INVALID_CODEBOOK_REVIEW', '同一既有编码只能使用一次。', 422);
    reused.add(code.id);
    const proposedParentId = byKey.get(item.parentKey)?.existingCodeId ?? null;
    if (proposedParentId !== (code.parentId ?? null) || (item.parentKey != null && !proposedParentId)) {
      fail('INVALID_CODEBOOK_REVIEW', `既有编码「${code.name}」须保留原有层级。`, 422);
    }
    return { ...item, existingFingerprint: codeFingerprint(byId, code.id) };
  });
  return { id: randomUUID(), title: draft.title, status: 'pending', items, createdBy: actor, createdAt: new Date().toISOString() };
}

export async function resolveCodebookReview(review, codes, payload, actor, createCode) {
  const resolution = parse(resolutionSchema, payload, '须提供码本申请 ID 与保留的主题列表。');
  if (review?.id !== resolution.id || review.status !== 'pending') fail('CODEBOOK_REVIEW_CHANGED', '码本申请已变化或已经处理。请重新读取当前版本。');
  const metadata = { resolvedBy: actor, resolvedAt: new Date().toISOString() };
  if (!resolution.keep.length) return { ...review, ...metadata, status: 'rejected' };

  const choices = new Map(resolution.keep.map(choice => [choice.key, choice]));
  const original = new Map(review.items.map(item => [item.key, item]));
  if (choices.size !== resolution.keep.length || [...choices.keys()].some(itemKey => !original.has(itemKey))) {
    fail('INVALID_CODEBOOK_REVIEW', '保留列表含有不存在或重复的主题。', 422);
  }
  const retained = review.items.filter(item => choices.has(item.key));
  if (review.researchBasis?.targetDepth) {
    const retainedDepth=new Map();
    for(const item of parentFirst(retained)) retainedDepth.set(item.key,1+(retainedDepth.get(item.parentKey)??0));
    if (Math.max(...retainedDepth.values())<review.researchBasis.targetDepth) {
      fail('AUTO_CODEBOOK_DEPTH_REQUIRED','保留的条目尚未达到目标层级。请保留有证据的下级编码，或退回并调整研究方案。',422);
    }
  }
  if (review.source==='generated') {
    const issues=generatedCodebookStructureIssues(retained,review.researchBasis?.targetDepth,review.researchBasis?.minimumRoots);
    if (issues.length) fail('AUTO_CODEBOOK_STRUCTURE_REQUIRED',issues.join(' '),422);
  }
  for (const item of retained) {
    if (item.parentKey != null && !choices.has(item.parentKey)) {
      fail('INVALID_CODEBOOK_REVIEW', `请同时保留「${item.name}」的上级主题。`, 422);
    }
    const replacementName = choices.get(item.key).name;
    if (item.existingCodeId && replacementName !== undefined && replacementName !== item.name) {
      fail('INVALID_CODEBOOK_REVIEW', '既有编码的名称须在编码管理中修改，再重新提交码本。', 422);
    }
  }
  const byId = new Map(codes.map(code => [code.id, code]));
  const approvedByKey = new Map();
  const items = [];
  for (const item of parentFirst(retained)) {
    const approvedName = choices.get(item.key).name ?? item.name;
    let code;
    if (item.existingCodeId) {
      code = byId.get(item.existingCodeId);
      if (!code || codeFingerprint(byId, code.id) !== item.existingFingerprint) {
        fail('CODEBOOK_CODE_CHANGED', `既有编码「${item.name}」已变化。请重新提交码本再确认。`);
      }
    } else {
      code = await createCode({ name: approvedName, description: item.description, parentId: approvedByKey.get(item.parentKey) ?? null });
      byId.set(code.id, code);
    }
    approvedByKey.set(item.key, code.id);
    items.push({ ...item, name: code.name, codeId: code.id, approvedFingerprint: codeFingerprint(byId, code.id) });
  }
  return { ...review, ...metadata, status: 'approved', items };
}

export function validateStoredCodebookReview(value) {
  const review = parse(reviewSchema, value, '项目中的码本申请格式无效。');
  const ids = new Set();
  const reused = new Set();
  const items = parentFirst(review.items);
  if ((review.status === 'pending' && (review.resolvedAt || review.resolvedBy)) ||
      (review.status !== 'pending' && (!review.resolvedAt || !review.resolvedBy))) {
    fail('INVALID_CODEBOOK_REVIEW', '码本申请状态与处理记录不一致。', 422);
  }
  for (const item of items) {
    if (Boolean(item.existingCodeId) !== Boolean(item.existingFingerprint) ||
        (item.existingCodeId && reused.has(item.existingCodeId)) ||
        (review.status === 'approved'
          ? !item.codeId || !item.approvedFingerprint || ids.has(item.codeId) || (item.existingCodeId && item.codeId !== item.existingCodeId)
          : item.codeId || item.approvedFingerprint)) {
      fail('INVALID_CODEBOOK_REVIEW', '码本申请中的编码关联无效。', 422);
    }
    if (item.existingCodeId) reused.add(item.existingCodeId);
    if (item.codeId) ids.add(item.codeId);
  }
  return { ...review, items };
}

export function assertCodebookCoding(review, codes, codeId) {
  if (!review) return;
  if (review.status === 'pending') fail('CODEBOOK_REVIEW_PENDING', '等待研究者在「待确认」审核码本，再提交编码建议。');
  if (review.status === 'rejected') fail('CODEBOOK_REVIEW_REJECTED', '码本申请已退回。请修订并重新提交码本。');
  const item = review.items.find(entry => entry.codeId === codeId);
  if (!item) fail('CODEBOOK_CODE_NOT_APPROVED', '该编码不在当前已确认码本中，请使用核准的编码 ID。');
  const byId = new Map(codes.map(code => [code.id, code]));
  if (codeFingerprint(byId, codeId) !== item.approvedFingerprint) {
    fail('CODEBOOK_CODE_CHANGED', '已核准的编码定义或层级已变化，请重新确认码本。');
  }
  return item.approvedFingerprint;
}

export function approvedCodebookBindings(review, codes) {
  const bindings = new Map();
  if (review?.status !== 'approved') return bindings;
  const byId = new Map(codes.map(code => [code.id, code]));
  for (const {codeId, approvedFingerprint} of review.items) {
    if (codeFingerprint(byId, codeId) === approvedFingerprint) bindings.set(codeId, approvedFingerprint);
  }
  return bindings;
}

export function isStaleCodebookSuggestion(suggestion, review, bindings) {
  return Boolean(suggestion.codebookReviewId && (suggestion.codebookReviewId !== review?.id ||
    bindings.get(suggestion.codeId) !== suggestion.codebookFingerprint));
}

export function assertCodebookCodeMutation(review) {
  if (review) fail('CODEBOOK_REVIEW_REQUIRED', '当前项目已使用码本确认流程。请通过码本草案申请新增编码，由研究者处理现有编码修改。');
}
