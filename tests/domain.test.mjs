import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createDomain } from '../src/server/domain.mjs';
import { parseDocument } from '../src/server/imports.mjs';

const ui = { channel: 'ui', actor: '测试研究者' };
const ai = { channel: 'agent', actor: '测试 AI' };
function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'coding-domain-test-'));
  const domain = createDomain({ dataDir });
  let isClosed = false;
  t.after(() => { if (!isClosed) domain.close(); rmSync(dataDir, { recursive: true, force: true }); });
  return { domain, dataDir, close() { domain.close(); isClosed = true; } };
}
async function documentAndCode(domain, text = '社区😀联结与生活压力') {
  const document = (await domain.dispatch('import_document', { name: '访谈.txt', text }, ui)).result;
  const code = (await domain.dispatch('create_code', { name: '社区联结', color: '#368b7e' }, ui)).result;
  return { document, code };
}

test('空白项目无假数据，AI 建议需要 UI 确认，结果持久化并可撤销', async (t) => {
  const { domain, dataDir, close } = fixture(t);
  assert.deepEqual(domain.getState().statistics, { documents: 0, codes: 0, codings: 0, cases: 0, pending: 0 });
  const { document, code } = await documentAndCode(domain);
  const payload = { documentId: document.id, codeId: code.id, start: 0, end: 2, quote: '社区' };
  await assert.rejects(domain.dispatch('apply_coding', payload, ai), { code: 'HUMAN_CONFIRMATION_REQUIRED' });
  assert.equal(domain.getState().project.revision, 2);
  const suggestion = (await domain.dispatch('propose_coding', { ...payload, rationale: '提及邻里关系', confidence: 0.8 }, ai)).result;
  assert.equal(domain.getState().statistics.pending, 1);
  assert.equal(domain.getState().codings.length, 0);
  await assert.rejects(domain.dispatch('accept_suggestions', { ids: [suggestion.id] }, ai), { code: 'HUMAN_CONFIRMATION_REQUIRED' });
  await assert.rejects(domain.dispatch('reject_suggestion', { id: suggestion.id }, ai), { code: 'HUMAN_CONFIRMATION_REQUIRED' });
  await domain.dispatch('accept_suggestions', { ids: [suggestion.id] }, ui);
  const committed = domain.getState();
  assert.equal(committed.statistics.codings, 1);
  assert.equal(committed.codes[0].referenceCount, 1);
  assert.equal(committed.suggestions[0].status, 'accepted');
  assert.equal(committed.codings[0].origin, 'accepted-suggestion');
  assert.equal(domain.exportProject().coordinateSystem.unit, 'utf16-code-unit');
  assert.equal(domain.exportProject().format, 'cytisus-project', 'new exports use the Cytisus format marker');
  assert.deepEqual(domain.getAnalysisSnapshot().origin, {kind:'independent',adapter:'cytisus'});
  assert.equal(domain.exportProject().audit.length, 4);
  close();
  const reopened = createDomain({ dataDir });
  try {
    assert.equal(reopened.getDocument(document.id).text, '社区😀联结与生活压力');
    assert.equal(reopened.getState().project.revision, 4);
    await reopened.dispatch('undo', {}, ui);
    assert.equal(reopened.getState().codings.length, 0);
    assert.equal(reopened.getState().suggestions[0].status, 'pending');
    assert.equal(reopened.getState().project.revision, 5);
    assert.equal(reopened.exportProject().audit.length, 5);
  } finally { reopened.close(); }
});

test('范围使用 UTF16 半开区间，拒绝代理对拆分、越界和不匹配原文', async (t) => {
  const { domain } = fixture(t);
  const { document, code } = await documentAndCode(domain);
  const base = { documentId: document.id, codeId: code.id };
  for (const range of [{ start: 3, end: 4 }, { start: 0, end: 3 }]) await assert.rejects(domain.dispatch('propose_coding', { ...base, ...range }, ai), { code: 'SPLIT_SURROGATE' });
  for (const range of [{ start: -1, end: 2 }, { start: 0, end: 500 }, { start: 4, end: 4 }, { start: 0.5, end: 2 }]) await assert.rejects(domain.dispatch('propose_coding', { ...base, ...range }, ai), { code: 'INVALID_RANGE' });
  await assert.rejects(domain.dispatch('propose_coding', { ...base, start: 0, end: 2, quote: '错文' }, ai), { code: 'QUOTE_MISMATCH' });
  const suggestion = (await domain.dispatch('propose_coding', { ...base, start: 2, end: 4, quote: '😀' }, ai)).result;
  assert.equal(suggestion.text, '😀');
  assert.equal(domain.getState().project.revision, 3);
});

test('批量操作原子提交，失败不保留部分编码或增加版本', async (t) => {
  const { domain } = fixture(t);
  const { document, code } = await documentAndCode(domain, '甲乙丙丁');
  await assert.rejects(domain.dispatch('transaction', { actions: [
    { action: 'apply_coding', payload: { documentId: document.id, codeId: code.id, start: 0, end: 1 } },
    { action: 'apply_coding', payload: { documentId: document.id, codeId: 'missing', start: 1, end: 2 } },
  ] }, ui), { code: 'CODE_NOT_FOUND' });
  assert.equal(domain.getState().codings.length, 0);
  assert.equal(domain.getState().project.revision, 2);
  await domain.dispatch('transaction', { actions: [
    { action: 'apply_coding', payload: { documentId: document.id, codeId: code.id, start: 0, end: 1 } },
    { action: 'apply_coding', payload: { documentId: document.id, codeId: code.id, start: 1, end: 2 } },
  ] }, ui);
  assert.equal(domain.getState().codings.length, 2);
  assert.equal(domain.getState().project.revision, 3);
  await domain.dispatch('undo', {}, ui);
  assert.equal(domain.getState().codings.length, 0);
});

test('并发请求版本冲突、编码层级循环和重复引用均被拒绝', async (t) => {
  const { domain } = fixture(t);
  const { document, code } = await documentAndCode(domain);
  const results = await Promise.allSettled([
    domain.dispatch('rename_project', { name: '项目 A' }, { ...ai, expectedRevision: 2 }),
    domain.dispatch('rename_project', { name: '项目 B' }, { ...ai, expectedRevision: 2 }),
  ]);
  assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1);
  assert.equal(results.find((item) => item.status === 'rejected').reason.code, 'REVISION_CONFLICT');
  const child = (await domain.dispatch('create_code', { name: '子编码', parentId: code.id }, ui)).result;
  await assert.rejects(domain.dispatch('update_code', { id: code.id, parentId: child.id }, ui), { code: 'CODE_CYCLE' });
  await assert.rejects(domain.dispatch('create_code', { name: '社区联结' }, ui), { code: 'DUPLICATE_CODE' });
  const payload = { documentId: document.id, codeId: code.id, start: 0, end: 2 };
  await domain.dispatch('apply_coding', payload, ui);
  await assert.rejects(domain.dispatch('apply_coding', payload, ui), { code: 'DUPLICATE_CODING' });
});

test('跨多个建议的确认失败时不写入任何引用', async (t) => {
  const { domain } = fixture(t);
  const { document, code } = await documentAndCode(domain);
  const suggestion = (await domain.dispatch('propose_coding', { documentId: document.id, codeId: code.id, start: 0, end: 2 }, ai)).result;
  await assert.rejects(domain.dispatch('accept_suggestions', { ids: [suggestion.id, 'invalid'] }, ui), { code: 'SUGGESTION_NOT_FOUND' });
  assert.equal(domain.getState().codings.length, 0);
  assert.equal(domain.getState().suggestions[0].status, 'pending');
});

test('导入明确拒绝空文本、非 UTF8、错误 JSON、不支持的项目格式和伪装二进制', async (t) => {
  const { domain } = fixture(t);
  const invalid = [
    [{ name: '空.txt', text: '  \n' }, 'EMPTY_DOCUMENT'],
    [{ name: '坏.txt', base64: Buffer.from([0xff, 0xfe, 0x80]).toString('base64') }, 'UNSUPPORTED_ENCODING'],
    [{ name: '坏.json', text: '{' }, 'INVALID_JSON'],
    [{ name: '项目.projectbin', text: '123' }, 'UNSUPPORTED_FORMAT'],
    [{ name: '坏.txt', text: 'a\0b' }, 'BINARY_DOCUMENT'],
    [{ name: '坏.txt', text: '\ud83d' }, 'INVALID_UNICODE'],
    [{ name: '坏.pdf', base64: Buffer.from('not a pdf').toString('base64') }, 'INVALID_PDF'],
  ];
  for (const [payload, code] of invalid) await assert.rejects(domain.dispatch('import_document', payload, ui), { code });
  assert.equal(domain.getState().project.revision, 0);
  const parsed = await parseDocument({ name: '记录.json', text: '{"主题":"社区"}' }, { dataDir: tmpdir() });
  assert.equal(parsed.mimeType, 'application/json');
  assert.equal(parsed.text, '{"主题":"社区"}');
});

test('示例只有显式按钮载入，非空工作区禁止覆盖', async (t) => {
  const { domain } = fixture(t);
  await assert.rejects(domain.dispatch('load_demo', {}, ai), { code: 'HUMAN_CONFIRMATION_REQUIRED' });
  await domain.dispatch('load_demo', {}, ui);
  assert.equal(domain.getState().statistics.documents, 1);
  assert.equal(domain.getState().statistics.codes, 3);
  assert.equal(domain.getState().statistics.codings, 0);
  assert.equal(domain.getState().project.revision, 1);
  await assert.rejects(domain.dispatch('load_demo', {}, ui), { code: 'DEMO_REQUIRES_EMPTY_PROJECT' });
});

test('DOCX 提取主文档、实体、段落和表格制表符，损坏文件明确失败', async (t) => {
  const { dataDir } = fixture(t);
  const { ZipWriter, Uint8ArrayWriter, TextReader } = await import('@zip.js/zip.js');
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add('word/document.xml', new TextReader('<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>社区 &amp; 生活😀</w:t><w:tab/><w:t>改善</w:t></w:r></w:p><w:p><w:r><w:t>第二段</w:t></w:r></w:p></w:body></w:document>'));
  const bytes = await writer.close();
  const parsed = await parseDocument({ name: '访谈.docx', base64: Buffer.from(bytes).toString('base64') }, { dataDir });
  assert.equal(parsed.text, '社区 & 生活😀\t改善\n第二段');
  assert.equal(parsed.importMode, 'docx-main-text');
  await assert.rejects(parseDocument({ name: '坏.docx', base64: Buffer.from('not a ZIP').toString('base64') }, { dataDir }), { code: 'INVALID_DOCX' });
});

test('请求 ID 幂等跨重启持久化，先于版本检查且拒绝复用为不同参数', async (t) => {
  const { domain, dataDir, close } = fixture(t);
  const context = { ...ai, expectedRevision: 0, requestId: 'test-request-1' };
  const first = await domain.dispatch('create_code', { name: '幸福感', description: '相关感受' }, context);
  const replay = await domain.dispatch('create_code', { description: '相关感受', name: '幸福感' }, context);
  assert.equal(replay.replayed, true);
  assert.equal(replay.result.id, first.result.id);
  assert.equal(replay.state.project.revision, 1);
  assert.equal(replay.state.codes.length, 1);
  await assert.rejects(domain.dispatch('create_code', { name: '不同编码' }, context), { code: 'REQUEST_ID_CONFLICT' });
  close();
  const reopened = createDomain({ dataDir });
  try {
    const repeated = await reopened.dispatch('create_code', { name: '幸福感', description: '相关感受' }, context);
    assert.equal(repeated.replayed, true);
    assert.equal(repeated.result.id, first.result.id);
    assert.equal(reopened.exportProject().audit.length, 1);
  } finally { reopened.close(); }
});

test('不同项目各自导出审计，旧请求回执无法跨项目读取',async t=>{
  const {domain} = fixture(t);
  const {code} = await documentAndCode(domain);
  await domain.dispatch('update_code',{id:code.id,name:'甲项目专属备注'},{...ui,requestId:'甲项目改码'});
  const before = domain.getState().project.id;
  assert.ok(domain.getAudit().items.some(item=>item.summary.includes('甲项目专属备注')));
  await domain.dispatch('new_project',{name:'乙项目'},ui);
  assert.ok(!JSON.stringify(domain.exportProject()).includes('甲项目专属备注'));
  assert.ok(!JSON.stringify(domain.getState().activity).includes('甲项目专属备注'));
  assert.throws(()=>domain.getRequestResult('ui','甲项目改码'),{code:'REQUEST_PROJECT_CHANGED'});
  await domain.dispatch('undo',{},ui);
  assert.equal(domain.getState().project.id,before);
  assert.ok(domain.exportProject().audit.some(item=>item.summary.includes('甲项目专属备注')));
});

test('撤销跳过文档打开与选区同步，并保留递增版本和完整审计', async (t) => {
  const { domain } = fixture(t);
  const { document, code } = await documentAndCode(domain, '甲乙丙丁');
  await domain.dispatch('apply_coding', { documentId: document.id, codeId: code.id, start: 0, end: 2 }, ui);
  await domain.dispatch('select_document', { documentId: document.id }, ai);
  await domain.dispatch('select_range', { documentId: document.id, start: 2, end: 4 }, ai);
  assert.equal(domain.getState().project.revision, 3);
  const undone = await domain.dispatch('undo', {}, ui);
  assert.equal(undone.result.undone, 'apply_coding');
  assert.equal(domain.getState().codings.length, 0);
  assert.equal(domain.getState().codes.length, 1);
  assert.equal(domain.getState().project.revision, 4);
  assert.equal(domain.exportProject().audit.length, 6);
});

test('自有项目 export/import 完整恢复文档、层级、编码和建议，替换/清空均可撤销', async (t) => {
  const first = fixture(t);
  const second = fixture(t);
  const { document, code } = await documentAndCode(first.domain, '甲乙😀丙丁');
  const child = (await first.domain.dispatch('create_code', { name: '子编码', parentId: code.id, description: '层级说明' }, ui)).result;
  const accepted = (await first.domain.dispatch('propose_coding', { documentId: document.id, codeId: child.id, start: 2, end: 4, quote: '😀', rationale: '合成依据', confidence: 0.9 }, ai)).result;
  await first.domain.dispatch('accept_suggestions', { ids: [accepted.id] }, ui);
  await first.domain.dispatch('propose_coding', { documentId: document.id, codeId: code.id, start: 0, end: 2, quote: '甲乙' }, ai);
  const exported = first.domain.exportProject();
  const existing = await documentAndCode(second.domain, '另一份正文');
  await assert.rejects(second.domain.dispatch('import_project', { project: exported }, ai), { code: 'HUMAN_CONFIRMATION_REQUIRED' });
  await second.domain.dispatch('import_project', { project: exported }, ui);
  const roundtrip = second.domain.exportProject();
  for (const field of ['documents', 'codes', 'codings', 'suggestions']) assert.deepEqual(roundtrip[field], exported[field]);
  assert.equal(roundtrip.project.id, exported.project.id);
  assert.equal(roundtrip.audit.length, 1);
  assert.equal(roundtrip.audit[0].action, 'import_project');
  await second.domain.dispatch('undo', {}, ui);
  assert.equal(second.domain.getDocument(existing.document.id).text, '另一份正文');
  assert.equal(second.domain.getState().codes[0].id, existing.code.id);
  await second.domain.dispatch('new_project', { name: '全新研究' }, ui);
  assert.deepEqual(second.domain.getState().statistics, { documents: 0, codes: 0, codings: 0, cases: 0, pending: 0 });
  assert.equal(second.domain.getState().project.name, '全新研究');
  await second.domain.dispatch('undo', {}, ui);
  assert.equal(second.domain.getDocument(existing.document.id).text, '另一份正文');
});

test('同文档ID不同正文的便携项目替换后，可撤销恢复旧正文版本', async (t) => {
  const { domain } = fixture(t);
  const { document } = await documentAndCode(domain, '旧版正文');
  const portable = domain.exportProject();
  portable.documents[0].text = '另一个新版正文';
  portable.documents[0].length = portable.documents[0].text.length;
  portable.documents[0].sha256 = createHash('sha256').update(portable.documents[0].text).digest('hex');
  portable.documents[0].originalBase64 = Buffer.from(portable.documents[0].text).toString('base64');
  portable.documents[0].originalSha256 = portable.documents[0].sha256;
  portable.documents[0].originalSize = Buffer.byteLength(portable.documents[0].text);
  await domain.dispatch('import_project', { project: portable }, ui);
  assert.equal(domain.getDocument(document.id).text, '另一个新版正文');
  await domain.dispatch('undo', {}, ui);
  assert.equal(domain.getDocument(document.id).text, '旧版正文');
});

test('便携项目拒绝伪造哈希、缺失正文、重复ID、悬空引用、父级循环和错误范围，失败原子回滚', async (t) => {
  const { domain } = fixture(t);
  const { document, code } = await documentAndCode(domain, '甲乙😀丙丁');
  const child = (await domain.dispatch('create_code', { name: '子编码', parentId: code.id }, ui)).result;
  await domain.dispatch('apply_coding', { documentId: document.id, codeId: child.id, start: 2, end: 4 }, ui);
  const exported = domain.exportProject();
  const mutations = [
    (p) => { p.schemaVersion = 5; },
    (p) => { p.documents[0].sha256 = '0'.repeat(64); },
    (p) => { delete p.documents[0].text; },
    (p) => { p.documents[0].length += 1; },
    (p) => { p.codes[0].id = p.documents[0].id; },
    (p) => { p.codes[0].parentId = child.id; },
    (p) => { p.codings[0].codeId = '11111111-1111-1111-1111-111111111111'; },
    (p) => { p.codings[0].start = 3; },
    (p) => { p.codings[0].end = 500; },
    (p) => { p.codings[0].text = '伪造原文'; },
    (p) => { p.documents[0].extraExecutable = 'bad'; },
  ];
  for (const mutation of mutations) {
    const forged = structuredClone(exported);
    mutation(forged);
    await assert.rejects(domain.dispatch('import_project', { project: forged }, ui));
    assert.equal(domain.getState().project.revision, 4);
    assert.equal(domain.getDocument(document.id).text, '甲乙😀丙丁');
    assert.equal(domain.getState().codings.length, 1);
  }
});

test('删除已确认编码同步清理建议的当前关联，导出仍可再次打开', async (t) => {
  const { domain } = fixture(t);
  const { document, code } = await documentAndCode(domain);
  const suggestion = (await domain.dispatch('propose_coding', { documentId: document.id, codeId: code.id, start: 0, end: 2 }, ai)).result;
  await domain.dispatch('accept_suggestions', { ids: [suggestion.id] }, ui);
  await domain.dispatch('remove_coding', { id: domain.getState().codings[0].id }, ui);
  assert.equal(domain.getState().suggestions[0].status, 'rejected');
  const portable = domain.exportProject();
  await domain.dispatch('import_project', { project: portable }, ui);
  assert.equal(domain.getState().codings.length, 0);
  assert.equal(domain.getState().suggestions[0].status, 'rejected');
});
