import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../src/server/server.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'cytisus-critical-workflow-'));
  const uiDir = join(dataDir, 'ui');
  await mkdir(uiDir);
  await writeFile(join(uiDir, 'index.html'), '<h1>Cytisus synthetic test</h1>');
  let backend;
  try { backend = await startServer({ dataDir, uiDir }); }
  catch (error) { await rm(dataDir, { recursive: true, force: true }); throw error; }
  t.after(async () => { await backend.close(); await rm(dataDir, { recursive: true, force: true }); });
  const api = async (path, { channel = 'ui', method = 'GET', body } = {}) => {
    const response = await fetch(backend.url.slice(0, -1) + path, { method, headers: { Authorization: `Bearer ${channel === 'ui' ? backend.runtime.uiToken : backend.runtime.agentToken}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const ok = (response) => { assert.equal(response.status, 200, JSON.stringify(response.body)); assert.equal(response.body.ok, true); return response.body; };
  const uiAction = async (action, payload = {}, extra = {}) => ok(await api('/api/action', { method: 'POST', body: { action, payload, ...extra } }));
  const agentAction = (action, payload = {}, extra = {}) => api('/api/agent-action', { channel: 'agent', method: 'POST', body: { action, payload, ...extra } });
  const current = async () => ok(await api('/api/state')).result;
  const request = async (operations, extra = {}) => ok(await api('/api/approvals', { channel: 'agent', method: 'POST', body: { operations, ...extra } })).result.approval;
  const approve = async (record) => ok(await api(`/api/approvals/${record.id}/approve`, { method: 'POST', body: { expectedRevision: record.revision } }));
  const execute = (record, body = {}) => api(`/api/approvals/${record.id}/execute`, { channel: 'agent', method: 'POST', body });
  return { dataDir, api, ok, uiAction, agentAction, current, request, approve, execute,
    get backend() { return backend; },
    async restart() { await backend.close(); backend = await startServer({ dataDir, uiDir }); },
  };
}

async function seed(f) {
  const text = '甲乙😀丙丁。社区提供支持，生活也有压力。';
  const doc = (await f.uiAction('import_document', { name: '合成访谈.txt', text })).result;
  const code = (await f.uiAction('create_code', { name: '社区支持' })).result;
  return { doc, code, text };
}

test('HTTP exact batch requires UI approval, executes atomically once and one undo restores all contents', async (t) => {
  const f = await fixture(t);
  const { doc, code, text } = await seed(f);
  const before = await f.current();
  const operations = [
    { action: 'apply_coding', payload: { documentId: doc.id, codeId: code.id, start: 0, end: 2, quote: '甲乙' } },
    { action: 'apply_coding', payload: { documentId: doc.id, codeId: code.id, start: 4, end: 6, quote: '丙丁' } },
    { action: 'create_case', payload: { name: '有原文证据的合成案例' } },
  ];
  const record = await f.request(operations, { title: '两条编码与一份案例', requestId: 'precise-batch', expectedRevision: before.project.revision });
  assert.equal(record.status, 'pending');
  assert.match(record.operationsSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(record.operations, operations);
  assert.equal(record.impact.changes.codings.added, 2);
  assert.equal(record.impact.changes.cases.added, 1);
  assert.equal((await f.current()).codings.length, 0, 'preview must not commit');
  const selfApproval = await f.api(`/api/approvals/${record.id}/approve`, { channel: 'agent', method: 'POST', body: { expectedRevision: record.revision } });
  assert.equal(selfApproval.status, 403);
  assert.equal(selfApproval.body.error.code, 'FORBIDDEN_CHANNEL');
  assert.equal((await f.execute(record)).status, 403);
  await f.approve(record);
  const altered = await f.execute(record, { operations: [{ action: 'new_project', payload: { name: '不能替换获批参数' } }] });
  assert.equal(altered.status, 400);
  assert.equal(altered.body.error.code, 'INVALID_REQUEST');
  const executed = f.ok(await f.execute(record));
  assert.equal(executed.state.project.revision, before.project.revision + 1);
  assert.equal(executed.state.codings.length, 2);
  assert.equal(executed.state.cases.length, 1);
  const replay = f.ok(await f.execute(record));
  assert.equal(replay.state.project.revision, executed.state.project.revision);
  assert.equal(replay.state.codings.length, 2);
  const undoInfo = f.ok(await f.api('/api/undo-info')).result;
  assert.equal(undoInfo.action, 'transaction');
  await f.uiAction('undo', { expectedAction: undoInfo.action, expectedRevision: undoInfo.revision, projectId: undoInfo.projectId });
  const undone = await f.current();
  assert.equal(undone.codings.length, 0);
  assert.equal(undone.cases.length, 0);
  assert.equal(undone.documents[0].id, doc.id);
  assert.equal(undone.codes[0].id, code.id);
  const audit = f.ok(await f.api('/api/audit?limit=100')).result;
  assert.equal(audit.items.filter((item) => item.action === 'transaction').length, 1);
  assert.equal(audit.items.filter((item) => item.action === 'undo').length, 1);
  const replayAfterUndo = f.ok(await f.execute(record));
  assert.equal(replayAfterUndo.state.project.revision, undone.project.revision);
  assert.equal(replayAfterUndo.state.codings.length, 0, 'replaying an old approval must not reapply a user-undone batch');
});

test('approval request IDs are immutable and approved batches become stale after any content change', async (t) => {
  const f = await fixture(t);
  const { doc, code } = await seed(f);
  const operations = [{ action: 'apply_coding', payload: { documentId: doc.id, codeId: code.id, start: 0, end: 2, quote: '甲乙' } }];
  const record = await f.request(operations, { requestId: 'immutable-request' });
  const duplicate = await f.request(operations, { requestId: 'immutable-request' });
  assert.equal(duplicate.id, record.id);
  const changed = await f.api('/api/approvals', { channel: 'agent', method: 'POST', body: { operations: [{ action: 'apply_coding', payload: { ...operations[0].payload, end: 1, quote: '甲' } }], requestId: 'immutable-request' } });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.error.code, 'REQUEST_ID_CONFLICT');
  await f.approve(record);
  await f.uiAction('create_code', { name: '使旧申请失效的改动' });
  const rejected = await f.execute(record);
  assert.equal(rejected.status, 403);
  assert.equal(rejected.body.error.code, 'APPROVAL_REQUIRED');
  assert.equal((await f.current()).codings.length, 0);
  const listed = f.ok(await f.api('/api/approvals', { channel: 'agent' })).result.items.find((item) => item.id === record.id);
  assert.equal(listed.status, 'stale');
  assert.equal((await f.api(`/api/approvals/${record.id}/approve`, { method: 'POST', body: { expectedRevision: (await f.current()).project.revision } })).status, 409);
});

test('direct DSH formal-reference and deletion paths return pending applications without changing state', async (t) => {
  const f = await fixture(t);
  const { doc, code } = await seed(f);
  const other = (await f.uiAction('create_code', { name: '第二个主题' })).result;
  const first = (await f.uiAction('apply_coding', { documentId: doc.id, codeId: code.id, start: 0, end: 2 })).result;
  await f.uiAction('apply_coding', { documentId: doc.id, codeId: code.id, start: 2, end: 4 });
  const proposal = (await f.uiAction('propose_coding', { documentId: doc.id, codeId: other.id, start: 4, end: 6, quote: '丙丁', rationale: '合成建议' })).result;
  const aCase = (await f.uiAction('create_case', { name: '合成受访者' })).result;
  const before = await f.current();
  const calls = [
    ['apply_coding', { documentId: doc.id, codeId: other.id, start: 4, end: 6 }],
    ['accept_suggestions', { ids: [proposal.id] }],
    ['reject_suggestion', { id: proposal.id }],
    ['merge_codes', { id: other.id, intoId: code.id }],
    ['delete_code', { id: other.id, confirmName: other.name }],
    ['remove_coding', { id: first.id }],
    ['remove_codings', { ids: [first.id], confirmCount: 1 }],
    ['delete_case', { id: aCase.id, confirmName: aCase.name }],
  ];
  for (const [action, payload] of calls) {
    const response = f.ok(await f.agentAction(action, payload, { requestId: `pending-${action}` }));
    assert.equal(response.result.approvalRequired, true, action);
    assert.equal(response.result.approval.status, 'pending', action);
    assert.deepEqual(response.result.approval.operations, [{ action, payload }]);
  }
  for (const [action, payload] of [['merge_codings', { documentId: doc.id, codeId: code.id }], ['update_coding', { id: first.id, memo: 'Agent 尚未获批的修改' }]]) {
    const response = await f.agentAction(action, payload, { requestId: `removed-${action}` });
    assert.equal(response.status, 400, action);
    assert.equal(response.body.error.code, 'UNKNOWN_ACTION', action);
    const uiResponse = await f.api('/api/action', { method: 'POST', body: { action, payload } });
    assert.equal(uiResponse.status, 400, action);
    assert.equal(uiResponse.body.error.code, 'UNKNOWN_ACTION', action);
  }
  for (const [action, payload] of [['create_memo', { title: '合成草稿', body: '只用于权限回归。' }], ['update_memo', { id: 'missing', title: '不能修改' }], ['approve_memo', { id: 'missing' }], ['delete_memo', { id: 'missing' }]]) {
    const response = await f.agentAction(action, payload, { requestId: `memo-${action}` });
    assert.equal(response.status, 403, action);
    assert.equal(response.body.error.code, 'MEMO_AGENT_WRITE_REMOVED', action);
  }
  const memoRequest = await f.api('/api/approvals', { channel: 'agent', method: 'POST', body: { operations: [{ action: 'create_memo', payload: { title: '合成草稿', body: '只用于权限回归。' } }], requestId: 'memo-request' } });
  assert.equal(memoRequest.status, 403);
  assert.equal(memoRequest.body.error.code, 'MEMO_AGENT_WRITE_REMOVED');
  const memoTransaction = await f.agentAction('transaction', { actions: [{ action: 'create_memo', payload: { title: '合成草稿', body: '只用于权限回归。' } }] }, { requestId: 'memo-transaction' });
  assert.equal(memoTransaction.status, 403);
  assert.equal(memoTransaction.body.error.code, 'MEMO_AGENT_WRITE_REMOVED');
  assert.deepEqual(await f.current(), before);
  assert.equal((await f.agentAction('load_demo')).status, 403);
});

test('removed backup endpoints preserve legacy files and no mutations create backups', async (t) => {
  const f = await fixture(t);
  const backupDir = join(f.dataDir, 'backups', 'legacy');
  await mkdir(backupDir, { recursive: true });
  const legacy = Buffer.from('先前的备份不应被删除或改写');
  await writeFile(join(backupDir, 'project.json'), legacy);
  const { doc, code } = await seed(f);
  await f.uiAction('apply_coding', { documentId: doc.id, codeId: code.id, start: 0, end: 2 });
  const undo = f.ok(await f.api('/api/undo-info')).result;
  await f.uiAction('undo', { expectedAction: undo.action, expectedRevision: undo.revision, projectId: undo.projectId });
  const exported = f.ok(await f.api('/api/export')).result;
  assert.equal(exported.documents[0].id, doc.id);
  assert.equal((await f.api('/api/backups')).status, 404);
  assert.equal((await f.api('/api/backups', { method: 'POST', body: {} })).status, 405);
  assert.deepEqual(await readdir(join(f.dataDir, 'backups')), ['legacy']);
  assert.deepEqual(await readFile(join(backupDir, 'project.json')), legacy);
  const unsupported = await f.api('/api/approvals', { channel: 'agent', method: 'POST', body: { operations: [{ action: 'restore_backup', payload: { id: randomUUID() } }] } });
  assert.equal(unsupported.body.error.code, 'INVALID_ACTION');
});

test('retained originals are UI-only byte-exact downloads and evidence binds quotes to immutable text hashes', async (t) => {
  const f = await fixture(t);
  const bytes = Buffer.from('\uFEFF甲乙😀丙丁\r\n原件保留。');
  const imported = await f.uiAction('import_document', { name: '原始访谈.txt', base64: bytes.toString('base64') });
  const doc = imported.result;
  const denied = await f.api(`/api/originals/${doc.id}`, { channel: 'agent' });
  assert.equal(denied.status, 403);
  const response = await fetch(f.backend.url + `api/originals/${doc.id}`, { headers: { Authorization: `Bearer ${f.backend.runtime.uiToken}` } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('X-Content-SHA256'), hash(bytes));
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  assert.equal(JSON.stringify((await f.current()).documents).includes('originalBytes'), false);
  const evidence = f.ok(await f.api(`/api/evidence?documentId=${doc.id}&start=2&end=4&expectedSha256=${doc.sha256}`, { channel: 'agent' })).result;
  assert.equal(evidence.quote, '😀');
  assert.equal(evidence.sha256, doc.sha256);
  assert.equal(evidence.originalSha256, hash(bytes));
  assert.equal((await f.api(`/api/evidence?documentId=${doc.id}&start=3&end=4`)).body.error.code, 'SPLIT_SURROGATE');
  assert.equal((await f.api(`/api/evidence?documentId=${doc.id}&start=0&end=2&expectedSha256=${'0'.repeat(64)}`)).status, 409);
});

test('theme review paginates direct/aggregate references and supports precise evidence filtering', async (t) => {
  const f = await fixture(t);
  const { doc, code } = await seed(f);
  const child = (await f.uiAction('create_code', { name: '下级主题', parentId: code.id })).result;
  await f.uiAction('apply_coding', { documentId: doc.id, codeId: code.id, start: 0, end: 2, memo: '反例需要保留' });
  await f.uiAction('apply_coding', { documentId: doc.id, codeId: child.id, start: 4, end: 6 });
  await f.uiAction('apply_coding', { documentId: doc.id, codeId: child.id, start: 6, end: 7 });
  const direct = f.ok(await f.api(`/api/review?codeId=${code.id}&scope=direct&limit=1`, { channel: 'agent' })).result;
  assert.equal(direct.total, 1);
  assert.equal(direct.items[0].quote, '甲乙');
  assert.equal(direct.items[0].sha256, doc.sha256);
  const first = f.ok(await f.api(`/api/review?codeId=${code.id}&scope=aggregate&limit=2`)).result;
  assert.equal(first.total, 3);
  assert.equal(first.items.length, 2);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextOffset, 2);
  const last = f.ok(await f.api(`/api/review?codeId=${code.id}&scope=aggregate&limit=2&offset=${first.nextOffset}`)).result;
  assert.equal(last.items.length, 1);
  assert.equal(last.hasMore, false);
  assert.equal(last.nextOffset, null);
  assert.equal(new Set([...first.items, ...last.items].map((item) => item.id)).size, 3);
  const filtered = f.ok(await f.api(`/api/review?codeId=${code.id}&scope=aggregate&text=${encodeURIComponent('反例')}`)).result;
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0].memo, '反例需要保留');
  assert.equal((await f.api('/api/review?limit=0')).status, 400);
  assert.equal((await f.api('/api/review?limit=101')).status, 400);
});

test('executed approval remains idempotent after server restart', async (t) => {
  const f = await fixture(t);
  const { doc, code } = await seed(f);
  const record = await f.request([{ action: 'apply_coding', payload: { documentId: doc.id, codeId: code.id, start: 0, end: 2 } }], { requestId: 'restart-safe-batch' });
  await f.approve(record);
  const executed = f.ok(await f.execute(record));
  await f.restart();
  const replayed = f.ok(await f.execute(record));
  assert.equal(replayed.state.project.revision, executed.state.project.revision);
  assert.equal(replayed.state.codings.length, 1);
  const audit = f.ok(await f.api('/api/audit?limit=100')).result;
  assert.equal(audit.items.filter((item) => item.requestId === `approval:${record.id}`).length, 1);
});

test('opening evidence and changing selection leave exact approved operations valid', async (t) => {
  const f = await fixture(t);
  const { doc, code } = await seed(f);
  const before = await f.current();
  const record = await f.request([{ action: 'apply_coding', payload: { documentId: doc.id, codeId: code.id, start: 0, end: 2, quote: '甲乙' } }]);
  await f.uiAction('select_document', { documentId: doc.id });
  await f.uiAction('select_range', { documentId: doc.id, start: 0, end: 2 });
  assert.equal((await f.current()).project.revision, before.project.revision);
  const pending = f.ok(await f.api('/api/approvals')).result.items.find((item) => item.id === record.id);
  assert.equal(pending.status, 'pending');
  await f.approve(record);
  await f.uiAction('select_range', { documentId: doc.id, start: 4, end: 6 });
  assert.equal((await f.current()).project.revision, before.project.revision);
  const approved = f.ok(await f.api('/api/approvals')).result.items.find((item) => item.id === record.id);
  assert.equal(approved.status, 'approved');
  const executed = f.ok(await f.execute(record));
  assert.equal(executed.state.codings.length, 1);
  assert.equal(executed.state.codings[0].start, 0);
  assert.equal(executed.state.codings[0].end, 2);
  assert.equal(executed.state.project.revision, before.project.revision + 1);
});

test('domain idempotency recovers a committed batch if workflow completion persistence was interrupted', async (t) => {
  const f = await fixture(t);
  const { doc, code } = await seed(f);
  const record = await f.request([{ action: 'apply_coding', payload: { documentId: doc.id, codeId: code.id, start: 0, end: 2 } }]);
  await f.approve(record);
  const executed = f.ok(await f.execute(record));
  // Model a process exit after the domain SQLite transaction but before the
  // separate workflow completion record reached disk. No research data edits.
  const path = join(f.dataDir, 'workflow', 'approvals.json');
  const records = JSON.parse(await readFile(path, 'utf8'));
  const interrupted = records.find((item) => item.id === record.id);
  interrupted.status = 'approved';
  delete interrupted.execution;
  delete interrupted.executedAt;
  await writeFile(path, JSON.stringify(records));
  await f.restart();
  const replayed = f.ok(await f.execute(record));
  assert.equal(replayed.result.replayed, true);
  assert.equal(replayed.state.codings.length, 1);
  assert.equal(replayed.state.project.revision, executed.state.project.revision);
  const audit = f.ok(await f.api('/api/audit?limit=100')).result;
  assert.equal(audit.items.filter((item) => item.requestId === `approval:${record.id}`).length, 1);
});

test('legacy pending and approved backup restorations cannot be executed and can be rejected', async (t) => {
  const f = await fixture(t);
  await seed(f);
  const current = await f.current();
  const operation = { action: 'restore_backup', payload: { id: randomUUID(), sha256: 'a'.repeat(64) } };
  const makeRecord = status => ({ id: randomUUID(), projectId: current.project.id, projectName: current.project.name, revision: current.project.revision, title: '旧版恢复申请', operations: [operation], operationsSha256: 'b'.repeat(64), status, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600000).toISOString(), impact: { changes: {}, warnings: [], excerpts: [], entities: [] } });
  const pending = makeRecord('pending'), approved = makeRecord('approved');
  const approvalPath = join(f.dataDir, 'workflow', 'approvals.json');
  await writeFile(approvalPath, JSON.stringify([pending, approved]), { mode: 0o600 });
  await f.restart();
  const listed = f.ok(await f.api('/api/approvals')).result.items;
  assert.equal(listed.find(item => item.id === pending.id).status, 'unavailable');
  assert.equal(listed.find(item => item.id === approved.id).status, 'unavailable');
  assert.equal((await f.api(`/api/approvals/${pending.id}/approve`, { method: 'POST', body: { expectedRevision: current.project.revision } })).status, 409);
  for (const record of [pending, approved]) {
    const execute = await f.execute(record);
    assert.equal(execute.status, 410);
    assert.equal(execute.body.error.code, 'BACKUP_FEATURE_REMOVED');
    const rejected = f.ok(await f.api(`/api/approvals/${record.id}/reject`, { method: 'POST', body: {} })).result;
    assert.equal(rejected.status, 'rejected');
  }
  assert.deepEqual(await f.current(), current);
});

test('legacy memo-write and removed coding-edit approvals cannot execute and can be rejected', async (t) => {
  const f = await fixture(t);
  const { doc, code } = await seed(f);
  const current = await f.current();
  const coding = (await f.uiAction('apply_coding', { documentId: doc.id, codeId: code.id, start: 0, end: 2 })).result;
  const current2 = await f.current();
  const makeRecord = (status, operation) => ({ id: randomUUID(), projectId: current.project.id, projectName: current.project.name, revision: current2.project.revision, title: '旧版工具申请', operations: [operation], operationsSha256: 'b'.repeat(64), status, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600000).toISOString(), impact: { changes: {}, warnings: [], excerpts: [], entities: [] } });
  const memoOp = { action: 'create_memo', payload: { title: '旧备忘录', body: '旧版本 Agent 曾申请写入。' } };
  const codingOp = { action: 'update_coding', payload: { id: coding.id, memo: '旧版 Agent 曾申请修订。' } };
  const records = [
    makeRecord('pending', memoOp), makeRecord('approved', memoOp),
    makeRecord('pending', codingOp), makeRecord('approved', codingOp),
  ];
  const approvalPath = join(f.dataDir, 'workflow', 'approvals.json');
  await writeFile(approvalPath, JSON.stringify(records), { mode: 0o600 });
  await f.restart();
  const listed = f.ok(await f.api('/api/approvals')).result.items;
  for (const record of records) {
    assert.equal(listed.find(item => item.id === record.id).status, 'unavailable');
    assert.equal((await f.api(`/api/approvals/${record.id}/approve`, { method: 'POST', body: { expectedRevision: current2.project.revision } })).status, 409);
    const execute = await f.execute(record);
    assert.equal(execute.status, 410);
    assert.equal(execute.body.error.code, record.operations[0].action === 'create_memo' ? 'MEMO_AGENT_WRITE_REMOVED' : 'CODING_ACTION_REMOVED');
    const rejected = f.ok(await f.api(`/api/approvals/${record.id}/reject`, { method: 'POST', body: {} })).result;
    assert.equal(rejected.status, 'rejected');
  }
  assert.deepEqual(await f.current(), current2);
});
