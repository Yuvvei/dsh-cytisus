import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createDomain } from '../src/server/domain.mjs';

test('SQLite full rolls back a project write and permits a retry', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'cytisus-storage-full-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const ui = { channel: 'ui' };
  const source = createDomain({ dataDir });
  const before = (await source.dispatch('rename_project', { name: '虚构项目' }, ui)).state.project;
  source.close();

  let db;
  const exec = DatabaseSync.prototype.exec;
  const spy = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    db = this;
    return exec.call(this, sql);
  });
  let domain;
  try { domain = createDomain({ dataDir }); }
  finally { spy.mock.restore(); }
  try {
    const { page_count: pages } = db.prepare('PRAGMA page_count').get();
    db.exec(`PRAGMA max_page_count = ${pages}`);
    const payload = { name: '虚构新资料.txt', text: '存储空间测试。'.repeat(20_000) };
    await assert.rejects(domain.dispatch('import_document', payload, ui), {
      code: 'WORKSPACE_STORAGE_FULL', status: 507,
    });
    assert.deepEqual(domain.getState().project, before);
    assert.equal(domain.getState().documents.length, 0);
    assert.equal(domain.exportProject().audit.at(-1).action, 'rename_project');
    assert.equal(db.isTransaction, false);
    db.exec(`PRAGMA max_page_count = ${pages + 1000}`);
    await domain.dispatch('import_document', payload, ui);
  } finally { domain.close(); }

  const reopened = createDomain({ dataDir });
  try {
    assert.equal(reopened.getState().project.revision, before.revision + 1);
    assert.equal(reopened.getState().documents.length, 1);
  } finally { reopened.close(); }
});
