import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createDomain, fingerprint, APPROVAL_REQUIRED_ACTIONS } from '../src/server/domain.mjs';

const ui = { channel: 'ui', actor: '研究者' };
const ai = { channel: 'agent', actor: '合成 Agent' };
function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'cytisus-critical-domain-'));
  const domain = createDomain({ dataDir });
  t.after(() => { domain.close(); rmSync(dataDir, { recursive: true, force: true }); });
  return domain;
}
async function setup(domain, text = '甲乙丙丁戊己') {
  const document = (await domain.dispatch('import_document', { name: '合成访谈.txt', text }, ui)).result;
  const a = (await domain.dispatch('create_code', { name: '源主题' }, ui)).result;
  const b = (await domain.dispatch('create_code', { name: '目标主题' }, ui)).result;
  return { document, a, b };
}
async function suggest(domain, documentId, codeId, start = 0, end = 2) {
  return (await domain.dispatch('propose_coding', { documentId, codeId, start, end }, ai)).result;
}
function approved(domain, action, payload, requestId = 'approved-fixture') {
  const state = domain.getState();
  return { channel: 'agent-approved', actor: '合成 Agent', requestId, approval: { projectId: state.project.id, revision: state.project.revision, operationsSha256: fingerprint(action === 'transaction' ? payload.actions : [{ action, payload }]) } };
}

test('合并编码迁移已采纳/拒绝建议及重复正式引用，导出可重开并可撤销', async (t) => {
  const domain = fixture(t), reopened = fixture(t);
  const { document, a, b } = await setup(domain);
  const accepted = await suggest(domain, document.id, a.id);
  const rejected = await suggest(domain, document.id, a.id, 2, 4);
  await domain.dispatch('accept_suggestions', { ids: [accepted.id] }, ui);
  await domain.dispatch('reject_suggestion', { id: rejected.id }, ui);
  const targetRef = (await domain.dispatch('apply_coding', { documentId: document.id, codeId: b.id, start: 0, end: 2 }, ui)).result;
  await domain.dispatch('merge_codes', { id: a.id, intoId: b.id }, ui);
  const state = domain.getState();
  assert.equal(state.codings.length, 1);
  assert.ok(state.suggestions.every((item) => item.codeId === b.id));
  assert.equal(state.suggestions.find((item) => item.id === accepted.id).codingId, targetRef.id);
  await reopened.dispatch('import_project', { project: domain.exportProject() }, ui);
  assert.equal(reopened.getState().suggestions.length, 2);
  await domain.dispatch('undo', {}, ui);
  assert.equal(domain.getState().codes.length, 2);
  assert.equal(domain.getState().suggestions.find((item) => item.id === accepted.id).codeId, a.id);
  assert.equal(domain.validateProject(domain.exportProject()), true);
});

test('跨文档同坐标建议不会因合并编码被误去重', async (t) => {
  const domain = fixture(t), reopened = fixture(t);
  const { document, a, b } = await setup(domain);
  const second = (await domain.dispatch('import_document', { name: '第二访谈.txt', text: '子丑寅卯' }, ui)).result;
  await suggest(domain, document.id, a.id);
  await suggest(domain, second.id, b.id);
  const result = (await domain.dispatch('merge_codes', { id: a.id, intoId: b.id }, ui)).result;
  assert.equal(result.droppedSuggestions, 0);
  assert.equal(domain.getState().suggestions.length, 2);
  await reopened.dispatch('import_project', { project: domain.exportProject() }, ui);
  assert.equal(reopened.getState().suggestions.length, 2);
});

test('引用合并与修订已移除，旧入口明确拒绝且不改变项目且可重开', async (t) => {
  const domain = fixture(t), reopened = fixture(t);
  const { document, a } = await setup(domain);
  const suggestion = await suggest(domain, document.id, a.id);
  await domain.dispatch('accept_suggestions', { ids: [suggestion.id] }, ui);
  const reference = (await domain.dispatch('apply_coding', { documentId: document.id, codeId: a.id, start: 2, end: 4 }, ui)).result;
  const before = domain.getState();
  await assert.rejects(domain.dispatch('merge_codings', { documentId: document.id, codeId: a.id }, ui), { code: 'UNKNOWN_ACTION' });
  await assert.rejects(domain.dispatch('update_coding', { id: reference.id, end: 5, quote: '甲乙丙' }, ui), { code: 'UNKNOWN_ACTION' });
  assert.deepEqual(domain.getState(), before);
  await reopened.dispatch('import_project', { project: domain.exportProject() }, ui);
  assert.equal(reopened.getState().codings.length, 2);
});

test('DSH 正式写入全部受批，审批绑定项目/版本/精确参数，重试优先命中缓存', async (t) => {
  const domain = fixture(t);
  for (const action of APPROVAL_REQUIRED_ACTIONS) await assert.rejects(domain.dispatch(action, {}, ai), { code: 'HUMAN_CONFIRMATION_REQUIRED' });
  const { document, a } = await setup(domain);
  const payload = { documentId: document.id, codeId: a.id, start: 0, end: 2 };
  await assert.rejects(domain.dispatch('apply_coding', payload, { channel: 'agent-approved', actor: ai.actor }), { code: 'APPROVAL_MISMATCH' });
  const context = approved(domain, 'apply_coding', payload);
  await assert.rejects(domain.dispatch('apply_coding', { ...payload, end: 3 }, context), { code: 'APPROVAL_MISMATCH' });
  await domain.dispatch('apply_coding', payload, context);
  assert.equal(domain.getState().codings.length, 1);
  const replay = await domain.dispatch('apply_coding', payload, context);
  assert.equal(replay.replayed, true);
  assert.equal(domain.getState().codings.length, 1);
  assert.ok(domain.getRequestResult('agent-approved', context.requestId));
  assert.equal(domain.getAudit({ limit: 1, offset: 3 }).items[0].channel, 'agent-approved');
  await assert.rejects(domain.dispatch('apply_coding', payload, { ...context, requestId: 'stale-approval' }), { code: 'APPROVAL_MISMATCH' });
});

test('批准批次只有一个撤销点，预览无写入，撤销防止版本变化', async (t) => {
  const domain = fixture(t);
  const { document, a } = await setup(domain);
  const actions = [0, 2].map((start) => ({ action: 'apply_coding', payload: { documentId: document.id, codeId: a.id, start, end: start + 1 } }));
  const before = domain.getState();
  const preview = await domain.previewActions(actions);
  assert.equal(preview.changes.codings.added, 2);
  assert.deepEqual(domain.getState(), before);
  const payload = { actions };
  await domain.dispatch('transaction', payload, approved(domain, 'transaction', payload));
  const undo = domain.getUndoInfo();
  assert.equal(undo.action, 'transaction');
  await assert.rejects(domain.dispatch('undo', { expectedRevision: undo.revision - 1 }, ui), { code: 'UNDO_CONFLICT' });
  const undoPayload = { expectedRevision: undo.revision, expectedAction: undo.action, projectId: undo.projectId };
  await domain.dispatch('undo', undoPayload, approved(domain, 'undo', undoPayload, 'approved-undo'));
  assert.equal(domain.getState().codings.length, 0);
});

test('Memo 保存精确证据及历史；DSH 更新已审核内容必退回草稿，伪造证据被拒', async (t) => {
  const domain = fixture(t), reopened = fixture(t);
  const { document } = await setup(domain);
  const citation = { documentId: document.id, start: 0, end: 2, quote: '甲乙', sha256: document.sha256 };
  const memo = (await domain.dispatch('create_memo', { title: '主题说明', body: '材料支持该主题。', citations: [citation], status: 'approved' }, ai)).result;
  assert.equal(memo.status, 'draft');
  for (const forged of [{ ...citation, quote: '伪文' }, { ...citation, sha256: '0'.repeat(64) }, { ...citation, documentId: '不存在' }]) {
    await assert.rejects(domain.dispatch('create_memo', { title: '伪造', citations: [forged] }, ai));
  }
  await domain.dispatch('approve_memo', { id: memo.id }, ui);
  const updated = (await domain.dispatch('update_memo', { id: memo.id, body: '新增反例，待审核。' }, ai)).result;
  assert.equal(updated.status, 'draft');
  assert.equal(updated.versions.length, 2);
  assert.equal(updated.versions.at(-1).status, 'approved');
  await reopened.dispatch('import_project', { project: domain.exportProject() }, ui);
  assert.deepEqual(reopened.getState().memos, domain.getState().memos);
  const forged = domain.exportProject(); forged.memos[0].versions[0].citations[0].quote = '篡改';
  assert.throws(() => domain.validateProject(forged), { code: 'QUOTE_MISMATCH' });
});

test('人工引用的范围与备注不再支持事后修订，旧入口明确拒绝且已保存引用保持原样', async (t) => {
  const domain = fixture(t);
  const { document, a } = await setup(domain);
  const reference = (await domain.dispatch('apply_coding', { documentId: document.id, codeId: a.id, start: 0, end: 1 }, ui)).result;
  const before = domain.getState();
  await assert.rejects(domain.dispatch('update_coding', { id: reference.id, end: 2, quote: '甲乙', memo: '人工复核说明' }, ui), { code: 'UNKNOWN_ACTION' });
  assert.deepEqual(domain.getState(), before);
  assert.equal(domain.getState().codings[0].end, 1);
  const suggestion = await suggest(domain, document.id, a.id, 2, 4);
  await domain.dispatch('accept_suggestions', { ids: [suggestion.id] }, ui);
  assert.equal(domain.getState().codings.length, 2);
  assert.equal(domain.validateProject(domain.exportProject()), true);
});

test('v3 原件哈希校验与往返保真，v1/v2 无原件明确迁移为 legacy-unavailable', async (t) => {
  const domain = fixture(t), reopened = fixture(t);
  const { document } = await setup(domain, '带原件的中文材料😀');
  const project = domain.exportProject();
  assert.equal(project.schemaVersion, 4);
  const bytes = domain.getOriginalDocument(document.id).bytes;
  assert.equal(bytes.toString('utf8'), '带原件的中文材料😀');
  assert.equal(createHash('sha256').update(bytes).digest('hex'), document.originalSha256);
  await reopened.dispatch('import_project', { project }, ui);
  assert.deepEqual(reopened.getOriginalDocument(document.id).bytes, bytes);
  for (const mutate of [(p) => { p.documents[0].originalBase64 = 'abcd='; }, (p) => { p.documents[0].originalSha256 = '0'.repeat(64); }, (p) => { delete p.documents[0].originalBase64; }]) {
    const bad = structuredClone(project); mutate(bad); assert.throws(() => domain.validateProject(bad), { code: 'INVALID_PORTABLE_PROJECT' });
  }
  for (const version of [1, 2]) {
    const legacy = structuredClone(project); legacy.schemaVersion = version; delete legacy.memos;
    if (version === 1) delete legacy.cases;
    for (const doc of legacy.documents) { delete doc.originalBase64; delete doc.originalAvailability; delete doc.extraction; }
    const old = fixture(t);
    await old.dispatch('import_project', { project: legacy }, ui);
    assert.deepEqual(old.getState().memos, []);
    assert.equal(old.exportProject().documents[0].originalAvailability, 'legacy-unavailable');
    assert.throws(() => old.getOriginalDocument(document.id), { code: 'ORIGINAL_NOT_AVAILABLE' });
    assert.equal(old.validateProject(old.exportProject()), true);
  }
});

test('删除编码不会留下已采纳/拒绝建议的无效编码外键，reassign保留审核关联', async (t) => {
  for (const mode of ['delete', 'reassign']) {
    const domain = fixture(t), reopened = fixture(t);
    const { document, a, b } = await setup(domain);
    const suggestion = await suggest(domain, document.id, a.id);
    await domain.dispatch('accept_suggestions', { ids: [suggestion.id] }, ui);
    const rejected = await suggest(domain, document.id, a.id, 3, 4);
    await domain.dispatch('reject_suggestion', { id: rejected.id }, ui);
    await domain.dispatch('delete_code', { id: a.id, confirmName: a.name, references: mode, ...(mode === 'reassign' ? { targetId: b.id } : {}) }, ui);
    await reopened.dispatch('import_project', { project: domain.exportProject() }, ui);
    assert.ok(reopened.getState().suggestions.every((item) => item.codeId === b.id));
    if (mode === 'reassign') assert.equal(reopened.getState().suggestions[0].status, 'accepted');
  }
});

test('删除父编码造成同层级重名时拒绝，保持项目可恢复', async (t) => {
  const domain = fixture(t);
  const { a, b } = await setup(domain);
  await domain.dispatch('create_code', { name: b.name, parentId: a.id }, ui);
  const before = domain.getState();
  await assert.rejects(domain.dispatch('delete_code', { id: a.id, confirmName: a.name }, ui), { code: 'CODE_NAME_CONFLICT' });
  assert.deepEqual(domain.getState(), before);
  assert.equal(domain.validateProject(domain.exportProject()), true);
});

test('核对原文不改变内容版本或撤销目标，批准仍有效；选择批次持久化与幂等', async (t) => {
  const domain = fixture(t);
  const { document, a } = await setup(domain);
  const payload = { documentId: document.id, codeId: a.id, start: 0, end: 2 };
  const context = approved(domain, 'apply_coding', payload);
  const before = domain.getState(), undoBefore = domain.getUndoInfo();
  await domain.dispatch('select_document', { documentId: document.id }, { ...ai, requestId: 'open-source' });
  await domain.dispatch('select_range', { documentId: document.id, start: 2, end: 4 }, { ...ai, requestId: 'inspect-source' });
  const actions = [
    { action: 'select_document', payload: { documentId: document.id } },
    { action: 'select_range', payload: { documentId: document.id, start: 1, end: 3 } },
  ];
  const transaction = { actions };
  const selectionContext = { ...ui, requestId: 'selection-only-batch' };
  await domain.dispatch('transaction', transaction, selectionContext);
  assert.equal(domain.getState().project.revision, before.project.revision);
  assert.deepEqual(domain.getUndoInfo(), undoBefore);
  assert.deepEqual(domain.getState().selection, { documentId: document.id, start: 1, end: 3 });
  assert.equal(domain.getAudit().total, before.project.revision + 3);
  assert.equal((await domain.dispatch('transaction', transaction, selectionContext)).replayed, true);
  assert.equal(domain.getAudit().total, before.project.revision + 3);
  await domain.dispatch('apply_coding', payload, context);
  assert.equal(domain.getState().project.revision, before.project.revision + 1);
  assert.equal(domain.getState().codings.length, 1);
  await domain.dispatch('undo', {}, ui);
  assert.equal(domain.getState().codings.length, 0);
});
