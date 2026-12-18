import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createDomain } from '../src/server/domain.mjs';
import { createWorkflow } from '../src/server/workflow.mjs';

test('keeping the workspace on quit preserves its evidence and a portable copy restores independently', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cytisus-recovery-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const source = join(dataDir, 'source');
  const domain = createDomain({ dataDir: source });
  const ui = { channel: 'ui', actor: '虚构项目验收' };
  let snapshot;
  const original = Buffer.from('\uFEFF社区活动记录😀\r\n记录结束。');
  try {
    const workflow = await createWorkflow({ dataDir: source, domain });
    const { result: doc } = await workflow.runMutation('import_document', { name: '虚构资料.txt', base64: original.toString('base64') }, ui);
    const { result: code } = await workflow.runMutation('create_code', { name: '社区活动' }, ui);
    await workflow.runMutation('apply_coding', { documentId: doc.id, codeId: code.id, start: 0, end: 4, quote: '社区活动' }, ui);
    const session = randomUUID();
    const before = await workflow.prepareSession(session);
    assert.equal(before.dirty, true);
    snapshot = domain.exportProject();
    const backup = join(dataDir, '项目副本.cytis');
    await writeFile(backup, JSON.stringify(snapshot), { flag: 'wx' });
    assert.deepEqual(await workflow.finishSession(session, { keepProject: true }), before);
    await workflow.close();
  } finally {
    domain.close();
  }

  const reopened = createDomain({ dataDir: source });
  const restored = createDomain({ dataDir: join(dataDir, 'restored') });
  try {
    const project = JSON.parse(await readFile(join(dataDir, '项目副本.cytis'), 'utf8'));
    await restored.dispatch('import_project', { project }, ui);
    for (const workspace of [reopened, restored]) {
      const result = workspace.exportProject();
      assert.deepEqual(result.documents, snapshot.documents);
      assert.deepEqual(result.codes, snapshot.codes);
      assert.deepEqual(result.codings, snapshot.codings);
      assert.deepEqual(workspace.getOriginalDocument(snapshot.documents[0].id).bytes, original);
    }
  } finally {
    reopened.close();
    restored.close();
  }
});
