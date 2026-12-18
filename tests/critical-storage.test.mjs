import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createStore } from '../src/server/store.mjs';
import { parseDocument } from '../src/server/imports.mjs';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const state = (revision = 0) => ({ project: { id: 'synthetic-project', name: '合成研究项目', revision }, documents: [] });
async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cytisus-critical-storage-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
test('import retains exact UTF-8 bytes and declares decoded UTF-16 extraction coordinates', async (t) => {
  const dataDir = await temporary(t);
  const original = Buffer.from('\uFEFF访谈😀\r\n原件不做换行标准化。', 'utf8');
  const parsed = await parseDocument({ name: '访谈.txt', base64: original.toString('base64') }, { dataDir });
  assert.deepEqual(parsed.originalBytes, original);
  assert.equal(parsed.originalSha256, hash(original));
  assert.deepEqual(parsed.extraction, { version: '1', engine: 'utf8', mode: 'utf8-text', coordinateUnit: 'utf16-code-unit', mapping: 'identity', sourceCoordinateUnit: 'utf16-code-unit' });
  assert.equal(parsed.text, '访谈😀\r\n原件不做换行标准化。');
  assert.notEqual(parsed.sha256, parsed.originalSha256, 'BOM remains available only in the byte-exact original');
});

test('store original bytes survive project replacement, restart and repeated same-hash commits', async (t) => {
  const directory = await temporary(t);
  const bytes = Buffer.from('原始材料😀');
  const originalSha256 = hash(bytes);
  const store = createStore(directory);
  store.commit(state(), { contents: [{ id: 'doc', text: '提取文字', sha256: hash('提取文字'), originalBytes: bytes, originalSha256 }] });
  const returned = store.getOriginal(originalSha256);
  returned.fill(0);
  assert.deepEqual(store.getOriginal(originalSha256), bytes, 'callers cannot mutate the stored BLOB');
  store.commit(state(1), { previous: state(), contents: [{ id: 'doc-two', text: '另一提取结果', sha256: hash('另一提取结果'), originalBytes: bytes, originalSha256 }] });
  store.commit(state(2));
  store.close();
  const reopened = createStore(directory);
  try {
    assert.deepEqual(reopened.getOriginal(originalSha256), bytes);
    assert.equal(reopened.getOriginal(hash('missing')), undefined);
    assert.equal(reopened.load().project.revision, 2);
  } finally { reopened.close(); }
});

test('invalid original aborts the entire SQLite commit and preserves the prior recovery state', async (t) => {
  const directory = await temporary(t);
  const store = createStore(directory);
  try {
    store.commit(state());
    const first = Buffer.from('first new material');
    assert.throws(() => store.commit(state(1), { previous: state(), contents: [
      { id: 'first', text: 'first', sha256: hash('first'), originalBytes: first, originalSha256: hash(first) },
      { id: 'broken', text: 'broken', sha256: hash('broken'), originalBytes: Buffer.from('not matching'), originalSha256: hash('expected') },
    ] }), { code: 'ORIGINAL_INTEGRITY_FAILURE' });
    assert.equal(store.load().project.revision, 0);
    assert.equal(store.getOriginal(hash(first)), undefined);
    assert.equal(store.getText('first', hash('first')), undefined);
    assert.equal(store.peekUndo(), null);
  } finally { store.close(); }
});

test('opening a legacy database adds original storage without rewriting legacy text; corrupted bytes are rejected', async (t) => {
  const directory = await temporary(t);
  const databasePath = join(directory, 'studio.sqlite');
  const legacy = new DatabaseSync(databasePath);
  legacy.exec('CREATE TABLE document_content (id TEXT PRIMARY KEY, text TEXT NOT NULL)');
  legacy.prepare('INSERT INTO document_content(id,text) VALUES(?,?)').run('legacy-document', '旧正文');
  legacy.close();
  const store = createStore(directory);
  const bytes = Buffer.from('immutable original');
  const originalSha256 = hash(bytes);
  store.commit(state(), { contents: [{ id: 'new', text: 'new', sha256: hash('new'), originalBytes: bytes, originalSha256 }] });
  assert.equal(store.getText('legacy-document'), '旧正文');
  const damaged = new DatabaseSync(databasePath);
  damaged.prepare('UPDATE document_original SET bytes=? WHERE sha256=?').run(Buffer.from('corrupted'), originalSha256);
  damaged.close();
  try { assert.throws(() => store.getOriginal(originalSha256), { code: 'ORIGINAL_INTEGRITY_FAILURE' }); }
  finally { store.close(); }
});

