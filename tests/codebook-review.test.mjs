import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDomain, fingerprint } from '../src/server/domain.mjs';

const ui = { channel: 'ui', actor: '研究者' };
const agent = { channel: 'agent', actor: '访谈 Agent' };
function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'cytisus-codebook-'));
  let domain = createDomain({ dataDir });
  t.after(() => { domain.close(); rmSync(dataDir, { recursive: true, force: true }); });
  return { domain, reopen() { domain.close(); domain = createDomain({ dataDir }); return domain; } };
}
function approved(domain, action, payload) {
  const { project } = domain.getState();
  return { ...agent, channel: 'agent-approved', approval: { projectId: project.id, revision: project.revision, operationsSha256: fingerprint([{ action, payload }]) } };
}
function candidate(key, name, fields = {}) {
  return { key, name, description: `关于${name}的原文`, ...fields };
}
async function submit(domain, items, fields = {}) {
  return (await domain.dispatch('submit_codebook_review', { title: '食堂研究', items, ...fields }, agent)).result;
}
async function resolve(domain, id, keep) {
  return (await domain.dispatch('resolve_codebook_review', { id, keep }, ui)).result;
}
async function importMaterial(domain) {
  return (await domain.dispatch('import_document', { name: '访谈.txt', text: '等了很久。还是会去吃。' }, ui)).result;
}
function evidence(document, codeId) {
  return { documentId: document.id, codeId, start: 0, end: 4, quote: '等了很久' };
}

test('码本确认与片段确认分别经过人工处理，采用时仅使用确认后的编码', async (t) => {
  const { domain } = fixture(t);
  const document = await importMaterial(domain);
  const existing = (await domain.dispatch('create_code', { name: '访问目的' }, ui)).result;
  const outside = (await domain.dispatch('create_code', { name: '背景信息' }, ui)).result;
  const legacy = (await domain.dispatch('propose_coding', evidence(document, outside.id), agent)).result;
  assert.equal(domain.exportProject().codebookReview, undefined);

  const pending = await submit(domain, [
    candidate('decision', '排队后改去校外', { parentKey: 'queue', example: '等了很久。' }),
    candidate('queue', '排队体验'),
    candidate('excluded', '餐具'),
    candidate('existing', existing.name, { existingCodeId: existing.id, description: existing.description }),
  ]);
  assert.equal(pending.status, 'pending');
  assert.deepEqual(domain.getState().codes.map(code => code.id), [existing.id, outside.id]);
  const choice = { id: pending.id, keep: [{ key: 'queue' }, { key: 'decision', name: '排队影响选择' }, { key: 'existing' }] };
  await assert.rejects(domain.dispatch('resolve_codebook_review', choice, agent), { code: 'HUMAN_CONFIRMATION_REQUIRED' });
  await assert.rejects(domain.dispatch('resolve_codebook_review', choice, approved(domain, 'resolve_codebook_review', choice)), { code: 'HUMAN_CONFIRMATION_REQUIRED' });
  await assert.rejects(domain.dispatch('propose_coding', evidence(document, existing.id), agent), { code: 'CODEBOOK_REVIEW_PENDING' });
  const formal = evidence(document, existing.id);
  await assert.rejects(domain.dispatch('apply_coding', formal, approved(domain, 'apply_coding', formal)), { code: 'CODEBOOK_REVIEW_PENDING' });
  await assert.rejects(domain.dispatch('create_code', { name: '插入主题' }, agent), { code: 'CODEBOOK_REVIEW_REQUIRED' });
  const update = { id: existing.id, description: '新的定义' };
  await assert.rejects(domain.dispatch('update_code', update, approved(domain, 'update_code', update)), { code: 'CODEBOOK_REVIEW_REQUIRED' });

  const accepted = await resolve(domain, choice.id, choice.keep);
  assert.equal(accepted.status, 'approved');
  assert.deepEqual(accepted.items.map(item => item.key), ['queue', 'decision', 'existing']);
  const [parent, child, reused] = accepted.items;
  assert.equal(reused.codeId, existing.id);
  assert.equal(domain.getState().codes.find(code => code.id === child.codeId).parentId, parent.codeId);
  assert.equal(child.name, '排队影响选择');
  await assert.rejects(domain.dispatch('propose_coding', evidence(document, outside.id), agent), { code: 'CODEBOOK_CODE_NOT_APPROVED' });
  const suggestion = (await domain.dispatch('propose_coding', evidence(document, child.codeId), agent)).result;
  assert.equal(suggestion.codebookReviewId, accepted.id);
  assert.equal(domain.getState().codings.length, 0);
  await assert.rejects(domain.dispatch('accept_suggestions', { ids: [suggestion.id] }, agent), { code: 'HUMAN_CONFIRMATION_REQUIRED' });
  await domain.dispatch('accept_suggestions', { ids: [suggestion.id, legacy.id] }, ui);
  assert.deepEqual(domain.getState().codings.map(coding => [coding.codeId, coding.text]), [[child.codeId, '等了很久'], [outside.id, '等了很久']]);
  assert.equal(domain.validateProject(domain.exportProject()), true);
});

test('树结构、既有码本和冲突校验均阻止无效写入，修改可以一次撤销', async (t) => {
  const { domain } = fixture(t);
  const root = (await domain.dispatch('create_code', { name: '同名主题', description: '正式定义' }, ui)).result;
  const child = (await domain.dispatch('create_code', { parentId: root.id, name: '原子主题' }, ui)).result;
  for (const items of [
    [candidate('repeat', '甲'), candidate('repeat', '乙')],
    [candidate('cycle1', '甲', { parentKey: 'cycle2' }), candidate('cycle2', '乙', { parentKey: 'cycle1' })],
    [candidate('unknown', '甲', { parentKey: 'unknown-parent' })],
    [candidate('child', child.name, { existingCodeId: child.id, description: child.description })],
  ]) await assert.rejects(submit(domain, items), { code: 'INVALID_CODEBOOK_REVIEW' });
  await assert.rejects(submit(domain, [candidate('root', root.name, { existingCodeId: root.id })]), { code: 'CODEBOOK_CODE_CHANGED' });
  assert.equal(domain.getCodebookReview().review, null);

  const items = [candidate('queue', '等待'), candidate('dependent', '排队时长', { parentKey: 'queue' }), candidate('collision', root.name)];
  const pending = await submit(domain, items);
  const before = domain.getState();
  await assert.rejects(resolve(domain, pending.id, [{ key: 'dependent' }]), { code: 'INVALID_CODEBOOK_REVIEW' });
  await assert.rejects(resolve(domain, pending.id, [{ key: 'queue' }, { key: 'collision' }]), { code: 'DUPLICATE_CODE' });
  assert.deepEqual(domain.getState(), before);
  await resolve(domain, pending.id, [{ key: 'queue' }, { key: 'dependent' }]);
  assert.deepEqual(domain.getState().codes.map(code => code.name), [root.name, child.name, '等待', '排队时长']);
  await domain.dispatch('undo', {}, ui);
  assert.deepEqual(domain.getCodebookReview().review, pending);
  assert.deepEqual(domain.getState().codes.map(code => code.id), [root.id, child.id]);

  const existingTree = await submit(domain, [candidate('root', root.name, { existingCodeId: root.id, description: root.description }),
    candidate('child', child.name, { parentKey: 'root', existingCodeId: child.id, description: child.description })], { replacesReviewId: pending.id });
  await domain.dispatch('update_code', { id: root.id, description: '研究者修订' }, ui);
  await assert.rejects(resolve(domain, existingTree.id, [{ key: 'root' }, { key: 'child' }]), { code: 'CODEBOOK_CODE_CHANGED' });
});

test('新申请和人工编辑使旧阶段二建议待复核，可以重提并在便携项目中保留溯源', async (t) => {
  const original = fixture(t);
  const domain = original.domain;
  const document = await importMaterial(domain);
  const legacyProject = domain.exportProject();
  const round = await submit(domain, [candidate('queue', '等待'), candidate('decision', '用餐去向', { parentKey: 'queue' })]);
  const confirmed = await resolve(domain, round.id, [{ key: 'queue' }, { key: 'decision' }]);
  const [parent, child] = confirmed.items;
  const proposed = (await domain.dispatch('propose_coding', evidence(document, child.codeId), agent)).result;
  await domain.dispatch('update_code', { id: parent.codeId, description: '按体验描述排队' }, ui);
  assert.equal(domain.getState().suggestions[0].codebookStale, true);
  await assert.rejects(domain.dispatch('propose_coding', evidence(document, child.codeId), agent), { code: 'CODEBOOK_CODE_CHANGED' });
  await assert.rejects(domain.dispatch('accept_suggestions', { ids: [proposed.id] }, ui), { code: 'CODEBOOK_SUGGESTION_STALE' });
  await domain.dispatch('undo', {}, ui);
  assert.equal(domain.getState().suggestions[0].codebookStale, undefined);

  const reused = confirmed.items.map(item => candidate(item.key, item.name, {
    parentKey: item.parentKey, description: item.description, existingCodeId: item.codeId,
  }));
  await assert.rejects(submit(domain, reused), { code: 'CODEBOOK_REVIEW_CHANGED' });
  const second = await submit(domain, reused, { replacesReviewId: round.id });
  assert.equal(domain.getState().suggestions[0].codebookStale, true);
  await assert.rejects(resolve(domain, round.id, []), { code: 'CODEBOOK_REVIEW_CHANGED' });
  assert.equal((await resolve(domain, second.id, [])).status, 'rejected');
  await assert.rejects(domain.dispatch('propose_coding', evidence(document, child.codeId), agent), { code: 'CODEBOOK_REVIEW_REJECTED' });
  const third = await submit(domain, reused, { replacesReviewId: second.id });
  await resolve(domain, third.id, [{ key: 'queue' }, { key: 'decision' }]);
  const revised = (await domain.dispatch('propose_coding', evidence(document, child.codeId), agent)).result;
  await assert.rejects(domain.dispatch('propose_coding', evidence(document, child.codeId), agent), { code: 'DUPLICATE_SUGGESTION' });
  const imported = fixture(t).domain;
  await imported.dispatch('import_project', { project: domain.exportProject() }, ui);
  assert.equal(imported.getCodebookReview().review.id, third.id);
  assert.deepEqual(imported.getState().suggestions.map(item => [item.id, item.codebookStale]), [[proposed.id, true], [revised.id, undefined]]);
  await assert.rejects(imported.dispatch('accept_suggestions', { ids: [proposed.id, revised.id] }, ui), { code: 'CODEBOOK_SUGGESTION_STALE' });
  assert.equal(imported.getState().codings.length, 0);
  await imported.dispatch('reject_suggestion', { id: proposed.id }, ui);
  await imported.dispatch('accept_suggestions', { ids: [revised.id] }, ui);
  assert.equal(imported.getState().codings.length, 1);
  const reopened = original.reopen();
  assert.equal(reopened.getCodebookReview().review.id, third.id);
  await reopened.dispatch('import_project', { project: legacyProject }, ui);
  assert.equal(reopened.getCodebookReview().review, null);
  await reopened.dispatch('undo', {}, ui);
  assert.equal(reopened.getCodebookReview().review.id, third.id);
  await reopened.dispatch('new_project', {}, ui);
  assert.equal(reopened.exportProject().codebookReview, undefined);
});
