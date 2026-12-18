import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDomain } from '../src/server/domain.mjs';

const ui = { channel: 'ui', actor: '测试研究者' };
// Business semantics below use the UI-authorized channel; permission boundaries have separate critical tests.
const ai = { channel: 'ui', actor: '已授权整理测试' };

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'coding-organize-test-'));
  const domain = createDomain({ dataDir });
  let isClosed = false;
  t.after(() => { if (!isClosed) domain.close(); rmSync(dataDir, { recursive: true, force: true }); });
  return { domain, dataDir, close() { domain.close(); isClosed = true; } };
}

async function base(domain, text = '甲乙丙丁戊己') {
  const document = (await domain.dispatch('import_document', { name: '访谈.txt', text }, ui)).result;
  const parent = (await domain.dispatch('create_code', { name: '主题甲', color: '#368b7e' }, ui)).result;
  const child = (await domain.dispatch('create_code', { name: '子主题甲', parentId: parent.id }, ui)).result;
  const other = (await domain.dispatch('create_code', { name: '主题乙', color: '#ca8a3c' }, ui)).result;
  return { document, parent, child, other };
}

test('合并编码迁移引用、重挂子编码、去重正式引用并清理重复待确认建议', async (t) => {
  const { domain } = fixture(t);
  const { document, parent, child, other } = await base(domain);
  await domain.dispatch('apply_coding', { documentId: document.id, codeId: parent.id, start: 0, end: 2 }, ui);
  await domain.dispatch('apply_coding', { documentId: document.id, codeId: child.id, start: 2, end: 4 }, ui);
  await domain.dispatch('apply_coding', { documentId: document.id, codeId: other.id, start: 0, end: 2 }, ui);
  await domain.dispatch('propose_coding', { documentId: document.id, codeId: child.id, start: 4, end: 6, rationale: '子编码建议' }, ai);
  await domain.dispatch('propose_coding', { documentId: document.id, codeId: other.id, start: 4, end: 6, rationale: '目标已有建议' }, ai);

  const merged = (await domain.dispatch('merge_codes', { id: parent.id, intoId: other.id }, ai)).result;
  assert.equal(merged.merged, parent.id);
  assert.equal(merged.movedReferences, 0);
  assert.equal(merged.deduplicatedReferences, 1);
  assert.equal(merged.movedChildren, 1);
  assert.equal(merged.droppedSuggestions, 0);

  const state = domain.getState();
  assert.equal(state.codes.some((code) => code.id === parent.id), false);
  assert.equal(state.codes.find((code) => code.id === child.id).parentId, other.id);
  assert.equal(state.codings.length, 2);
  assert.deepEqual(state.codings.map((coding) => [coding.codeId, coding.start, coding.end]).sort(), [[child.id, 2, 4], [other.id, 0, 2]].sort());
  assert.equal(state.suggestions.filter((suggestion) => suggestion.status === 'pending').length, 2);

  await domain.dispatch('undo', {}, ui);
  assert.equal(domain.getState().codes.length, 3);
  assert.equal(domain.getState().codings.length, 3);
  assert.equal(domain.getState().suggestions.filter((suggestion) => suggestion.status === 'pending').length, 2);
});

test('合并编码拒绝自身、后代目标和同名子编码冲突', async (t) => {
  const { domain } = fixture(t);
  const { parent, child, other } = await base(domain);
  await assert.rejects(domain.dispatch('merge_codes', { id: parent.id, intoId: parent.id }, ai), (error) => error.code === 'INVALID_MERGE');
  await assert.rejects(domain.dispatch('merge_codes', { id: parent.id, intoId: child.id }, ai), (error) => error.code === 'INVALID_MERGE');
  await domain.dispatch('create_code', { name: '子主题甲', parentId: other.id }, ui);
  await assert.rejects(domain.dispatch('merge_codes', { id: parent.id, intoId: other.id }, ai), (error) => error.code === 'CODE_NAME_CONFLICT');
});

test('删除编码需名称确认，可级联删除或保留子编码，并同步拒绝相关建议', async (t) => {
  const { domain } = fixture(t);
  const { document, parent, child, other } = await base(domain);
  await domain.dispatch('apply_coding', { documentId: document.id, codeId: parent.id, start: 0, end: 2 }, ui);
  await domain.dispatch('apply_coding', { documentId: document.id, codeId: child.id, start: 2, end: 4 }, ui);
  await domain.dispatch('propose_coding', { documentId: document.id, codeId: parent.id, start: 4, end: 6, rationale: '待处理' }, ai);

  await assert.rejects(domain.dispatch('delete_code', { id: parent.id }, ai), (error) => error.code === 'CONFIRMATION_REQUIRED');
  const result = (await domain.dispatch('delete_code', { id: parent.id, confirmName: parent.name, strategy: 'cascade' }, ai)).result;
  assert.equal(result.deletedCodes, 2);
  assert.equal(result.deletedReferences, 2);
  assert.equal(result.droppedSuggestions, 1);
  assert.equal(domain.getState().codes.some((code) => code.id === parent.id || code.id === child.id), false);
  assert.equal(domain.getState().codings.length, 0);
  assert.equal(domain.getState().suggestions.filter((suggestion) => suggestion.status === 'pending').length, 0);
  assert.equal(domain.getState().codes.some((code) => code.id === other.id), true);

  await domain.dispatch('undo', {}, ui);
  assert.equal(domain.getState().codes.length, 3);
  assert.equal(domain.getState().codings.length, 2);
});

test('删除父编码默认把子编码挂到原父级；可把引用改分配给目标编码并去重', async (t) => {
  const { domain } = fixture(t);
  const { document, parent, child, other } = await base(domain);
  await domain.dispatch('apply_coding', { documentId: document.id, codeId: parent.id, start: 0, end: 2 }, ui);
  await domain.dispatch('apply_coding', { documentId: document.id, codeId: other.id, start: 0, end: 2 }, ui);
  const result = (await domain.dispatch('delete_code', { id: parent.id, confirmName: parent.name, references: 'reassign', targetId: other.id }, ai)).result;
  assert.equal(result.reassignedReferences, 0);
  assert.equal(result.deletedReferences, 1);
  assert.equal(domain.getState().codes.find((code) => code.id === child.id).parentId, null);
  assert.equal(domain.getState().codings.length, 1);
});

test('批量移除引用要求数量确认，并拒绝关联的已采纳建议', async (t) => {
  const { domain } = fixture(t);
  const { document, parent, other } = await base(domain);
  const first = (await domain.dispatch('apply_coding', { documentId: document.id, codeId: parent.id, start: 0, end: 2 }, ui)).result;
  const second = (await domain.dispatch('apply_coding', { documentId: document.id, codeId: other.id, start: 2, end: 4 }, ui)).result;
  await assert.rejects(domain.dispatch('remove_codings', { ids: [first.id, second.id] }, ai), (error) => error.code === 'CONFIRMATION_REQUIRED');
  const result = (await domain.dispatch('remove_codings', { ids: [first.id, second.id], confirmCount: 2 }, ai)).result;
  assert.equal(result.removed, 2);
  assert.equal(domain.getState().codings.length, 0);
});

test('引用合并与修订工具已移除，旧入口明确拒绝且不改变项目', async (t) => {
  const { domain } = fixture(t);
  const { document, parent } = await base(domain, '甲乙丙丁戊己庚辛壬癸');
  const first = (await domain.dispatch('apply_coding', { documentId: document.id, codeId: parent.id, start: 0, end: 2 }, ui)).result;
  await domain.dispatch('apply_coding', { documentId: document.id, codeId: parent.id, start: 2, end: 4 }, ui);
  await domain.dispatch('apply_coding', { documentId: document.id, codeId: parent.id, start: 4, end: 6 }, ui);
  await domain.dispatch('apply_coding', { documentId: document.id, codeId: parent.id, start: 8, end: 10 }, ui);
  const before = domain.getState();
  await assert.rejects(domain.dispatch('merge_codings', { documentId: document.id, codeId: parent.id }, ai), { code: 'UNKNOWN_ACTION' });
  await assert.rejects(domain.dispatch('update_coding', { id: first.id, end: 6, quote: '甲乙丙丁戊己', memo: '旧入口' }, ui), { code: 'UNKNOWN_ACTION' });
  assert.deepEqual(domain.getState(), before);
  const state = domain.getState();
  assert.equal(domain.getState().codings.length, 4);
  assert.equal(state.codings.find((coding) => coding.id === first.id).text, '甲乙');
});

test('案例支持类型化属性、显式资料关联、重命名、删除确认与便携往返', async (t) => {
  const { domain } = fixture(t);
  const { document, parent } = await base(domain);
  const created = (await domain.dispatch('create_case', { name: '受访者一', attributes: { 年龄: 42, 组别: '实验组', 缺失: null }, sourceIds: [document.id] }, ai)).result;
  assert.deepEqual(created.sourceIds, [document.id]);
  assert.deepEqual(created.attributes, { 年龄: 42, 组别: '实验组', 缺失: null });

  const updated = (await domain.dispatch('update_case', { id: created.id, name: '受访者甲', attributes: { 组别: '对照组' } }, ai)).result;
  assert.equal(updated.name, '受访者甲');
  assert.deepEqual(updated.attributes, { 组别: '对照组' });
  await domain.dispatch('assign_case_sources', { id: created.id, sourceIds: [document.id, document.id] }, ai);
  assert.equal(domain.getState().cases[0].sourceIds.length, 1);

  const exported = domain.exportProject();
  assert.equal(exported.schemaVersion, 4);
  assert.equal(exported.cases.length, 1);
  const { domain: second } = fixture(t);
  const opened = (await second.dispatch('import_project', { project: exported }, ui)).result;
  assert.equal(opened.cases, 1);
  assert.deepEqual(second.getState().cases[0].attributes, { 组别: '对照组' });

  await assert.rejects(domain.dispatch('delete_case', { id: created.id }, ai), (error) => error.code === 'CONFIRMATION_REQUIRED');
  await domain.dispatch('delete_case', { id: created.id, confirmName: '受访者甲' }, ai);
  assert.equal(domain.getState().cases.length, 0);
  assert.equal(domain.getState().codes.some((code) => code.id === parent.id), true);
});

test('schemaVersion 1 旧项目仍可导入，缺失案例视为空集合', async (t) => {
  const { domain } = fixture(t);
  const { document } = await base(domain);
  await domain.dispatch('apply_coding', { documentId: document.id, codeId: domain.getState().codes[0].id, start: 0, end: 2 }, ui);
  const legacy = domain.exportProject();
  legacy.schemaVersion = 1;
  delete legacy.cases;
  const { domain: second } = fixture(t);
  const opened = (await second.dispatch('import_project', { project: legacy }, ui)).result;
  assert.equal(opened.documents, 1);
  assert.equal(opened.cases, 0);
  assert.equal(second.getState().codings.length, 1);
});
