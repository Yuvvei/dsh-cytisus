import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, readdir, mkdir, symlink, lstat, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { ZipReader, Uint8ArrayReader, TextWriter, Uint8ArrayWriter } from '@zip.js/zip.js';
import { createDomain } from '../src/server/domain.mjs';
import { exportResearchToolkit, validateToolkitInput } from '../src/server/toolkit.mjs';

const ui = { channel: 'ui', actor: '研究者测试' };
const ai = { channel: 'agent', actor: 'Agent 测试' };
const hash = value => createHash('sha256').update(value).digest('hex');
const copy = value => structuredClone(value);
async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'cytisus-toolkit-'));
  const domain = createDomain({ dataDir });
  t.after(async () => { domain.close(); if (!process.env.CYTISUS_KEEP_TOOLKIT_FIXTURE) await rm(dataDir, { recursive: true, force: true }); });
  await domain.dispatch('rename_project', { name: '教学参与研究' }, ui);
  const first = (await domain.dispatch('import_document', { name: '访谈甲.txt', text: '学生主动提问，并在小组合作中解释自己的理由。部分学生担心表达出错。' }, ui)).result;
  const second = (await domain.dispatch('import_document', { name: '访谈乙.txt', text: '小组合作使我愿意参与。不过讨论有时由一位同学主导。' }, ui)).result;
  const outside = (await domain.dispatch('import_document', { name: '范围外.txt', text: '这份材料留在完整项目中，未纳入本次研究范围。' }, ui)).result;
  const question = (await domain.dispatch('create_code', { name: '主动提问与同伴交流中的表达意愿和参与体验', description: '纳入学生主动发问，排除仅回答教师问题。' }, ui)).result;
  const cooperation = (await domain.dispatch('create_code', { name: '合作参与时的认知投入和自主表达机会', description: '合作带来的参与体验，包括正面经验与分歧。' }, ui)).result;
  for (const name of ['非口头参与与表达指标的不同判断', '情境氛围与材料可接近性的影响', '教师组织与点名结构对参与的影响']) await domain.dispatch('create_code', { name, description: '测试长中文名称的完整保留与图表呈现。' }, ui);
  await domain.dispatch('apply_coding', { documentId: first.id, codeId: question.id, start: 0, end: 6, quote: '学生主动提问', memo: '行为主体是学生，描述了主动发问。' }, ui);
  await domain.dispatch('apply_coding', { documentId: second.id, codeId: cooperation.id, start: 0, end: 11, memo: '直接描述合作与愿意参与的关系。' }, ui);
  await domain.dispatch('propose_coding', { documentId: first.id, codeId: cooperation.id, start: 8, end: 12, rationale: '候选合作行为，需要研究者核查。' }, ai);
  const portable = domain.exportProject(), snapshot = domain.getAnalysisSnapshot();
  const source = portable.documents.find(d => d.id === first.id);
  const evidence = { documentId: source.id, start: 0, end: 6, quote: source.text.slice(0, 6), sha256: source.sha256 };
  const run = { id: 'toolkit-end-to-end', title: '学生课堂参与', protocol: { question: '课堂活动怎样影响学生参与', method: 'thematic-reflexive', approach: 'inductive', analysisUnit: '有完整意义的文本片段', sourceIds: [first.id, second.id] }, stage: 'ready', reading: [first, second].map(d => { const s = portable.documents.find(v => v.id === d.id); return { documentId: s.id, sha256: s.sha256, ranges: [[0, s.text.length]], note: '已阅读全文，保留表达差异。' }; }), report: { overview: '初步编码显示参与行为和合作体验可以继续比较。', methodDescription: '依据研究问题逐段阅读，保留正式编码与待审建议的区别。', findings: [{ id: 'F1', title: '主动提问呈现参与行为', interpretation: '主动发问可作为参与行为的一种候选表现。', codeIds: [question.id], evidence: [evidence], counterEvidence: [], limitations: '当前片段不足以推断所有学生。' }], unresolved: [{ id: 'Q1', question: '合作是否同时带来参与机会与表达压力', reason: '当前编码尚不足以比较全部差异。', nextAction: '复核合作片段和反例。', evidence: [evidence] }], qualityNotes: ['尚未开展独立编码者复核。'], reflections: '研究者应继续检验候选主题的边界。' } };
  return { dataDir, domain, portable, snapshot, run, expectedRevision: portable.project.revision, first, second, outside, question, cooperation };
}
async function unzip(path) {
  const zip = new ZipReader(new Uint8ArrayReader(await readFile(path)));
  try {
    const entries = await zip.getEntries();
    return new Map(await Promise.all(entries.filter(e => !e.directory).map(async entry => [entry.filename, await entry.getData(entry.filename.endsWith('.xml') || entry.filename.endsWith('.rels') ? new TextWriter() : new Uint8ArrayWriter())])));
  } finally { await zip.close(); }
}

test('真实项目一次导出 Word 项目和独立图表并可重新导入', async t => {
  const f = await fixture(t);
  f.run.protocol.topic = '课堂互动与教学参与';
  const output = await exportResearchToolkit({...f,reportStyle:'full'});
  assert.equal(output.projectId, f.portable.project.id);
  assert.equal(output.revision, f.expectedRevision);
  assert.equal(output.runId, f.run.id);
  assert.equal(output.files.filter(file => file.name.endsWith('.docx')).length, 1);
  assert.equal(output.files.filter(file => file.name.endsWith('.cytis')).length, 1);
  assert.equal(output.files.filter(file => file.name.endsWith('.svg')).length, 2);
  assert.equal(output.files.filter(file => file.name.endsWith('.png')).length, 2);
  for (const file of output.files) {
    const bytes = await readFile(file.path);
    assert.equal(file.sha256, hash(bytes));
    assert.equal(file.bytes, bytes.length);
    assert.equal((await lstat(file.path)).mode & 0o077, 0);
  }
  const saved = JSON.parse(await readFile(join(output.path, '研究项目.cytis'), 'utf8'));
  assert.deepEqual(saved, JSON.parse(JSON.stringify(f.portable)), 'portable project is unchanged and complete');
  assert.equal(saved.schemaVersion, 4);
  assert.equal(saved.documents.length, 3, 'whole project retains out-of-scope source');
  assert.equal(saved.suggestions.filter(s => s.status === 'pending').length, 1);
  const targetDir = await mkdtemp(join(tmpdir(), 'cytisus-toolkit-roundtrip-'));
  const reopened = createDomain({ dataDir: targetDir });
  try {
    await reopened.dispatch('import_project', { project: saved }, ui);
    assert.equal(reopened.getState().statistics.documents, 3);
    assert.equal(reopened.getState().statistics.codings, 2);
    assert.equal(reopened.getState().statistics.pending, 1);
    assert.equal(reopened.getDocument(f.first.id).text, f.portable.documents.find(d => d.id === f.first.id).text);
  } finally { reopened.close(); await rm(targetDir, { recursive: true, force: true }); }
  const manifest = JSON.parse(await readFile(join(output.path, '.metadata', 'manifest.json'), 'utf8'));
  assert.equal(manifest.snapshotSha256, output.snapshotSha256);
  assert.equal(manifest.formalCodingCount, 2);
  assert.equal(manifest.pendingSuggestionCount, 1);
  assert.deepEqual(manifest.sourceIds, [...f.run.protocol.sourceIds].sort());
  const analyses = JSON.parse(await readFile(join(output.path, '.metadata', 'analysis.json'), 'utf8'));
  assert.equal(analyses[0].totals.sources, 2);
  assert.equal(analyses[0].manifest.snapshotSha256, output.snapshotSha256);
  assert.equal(analyses[0].codeStats.reduce((n, c) => n + c.selected.referenceCount, 0), 2, 'pending suggestions excluded');
  const docx = await unzip(join(output.path, '研究分析报告.docx'));
  const xml = docx.get('word/document.xml');
  assert.ok(xml.includes('研究主题') && xml.includes(f.run.protocol.topic));
  assert.ok(xml.includes('研究论证、方法声明及最终结论由研究者决定'));
  for (const phrase of ['完整编码本', '逐码原文与归类依据', '主动提问', '未决问题与后续工作', '候选解释', '不计入正式统计', '行为主体是学生', '独立编码者复核', output.snapshotSha256.slice(0, 12), f.first.id, '反思性主题分析', '归纳编码', '可导出']) assert.ok(xml.includes(phrase), `Word includes ${phrase}`);
  for (const technical of [f.question.id, f.cooperation.id, output.snapshotSha256, 'thematic-reflexive', 'inductive', 'accepted-suggestion']) assert.ok(!xml.includes(technical), `Word avoids repeated technical field ${technical}`);
  const firstSource = f.portable.documents.find(d => d.id === f.first.id);
  assert.equal(xml.split(firstSource.sha256).length - 1, 1, 'full source hash only appears once in source inventory');
  assert.ok(xml.includes(`校验 ${firstSource.sha256.slice(0, 12)}`), 'quotations use compact checksums');
  assert.ok(!xml.includes('这份材料留在完整项目中'), 'scope-excluded text is not analyzed in report');
  const media = [...docx.keys()].filter(key => key.startsWith('word/media/') && key.endsWith('.png'));
  assert.equal(media.length, 2, 'Word embeds the two charts');
  for (const name of media) assert.deepEqual([...docx.get(name).slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(docx.get('word/_rels/document.xml.rels').includes('relationships/image'));
  assert.ok(docx.get('word/styles.xml').includes('w:styleId="Title"'));
  assert.ok(xml.includes('w:eastAsia="PingFang SC"'), 'CJK font must not be overwritten by docx simple name overload');
  assert.ok(xml.includes('w:cantSplit'), 'ordinary table rows stay together across page breaks');
  const svg = await readFile(join(output.path, '图表', '图01_编码资料分布.svg'), 'utf8');
  assert.ok(svg.includes(output.snapshotSha256));
  assert.ok(svg.includes('去重资料数'));
  const matrix = await readFile(join(output.path, '图表', '图02_资料编码矩阵.svg'), 'utf8');
  const columnLabels = [...matrix.matchAll(/<text class="label" x="\d+" y="80">([^<]+)<\/text>/g)].map(m => m[1]);
  assert.equal(columnLabels.length, 5);
  assert.ok(columnLabels.every(label => /^C\d+$/.test(label)), 'matrix columns use short labels instead of overlapping CJK headings');
  assert.ok(matrix.includes('toolkit-code-legend') && matrix.includes('toolkit-labels'));
  for (const code of f.portable.codes) { assert.ok(xml.includes(code.name), 'full code name is in Word'); assert.ok(matrix.includes(code.name), 'complete code names remain in chart legend/metadata'); }
  const replay=await exportResearchToolkit({...f,reportStyle:'full',portable:{...f.portable,exportedAt:new Date().toISOString()}});
  assert.equal(replay.path,output.path);assert.equal(replay.replayed,true);
  const existingDocx=join(output.path,'研究分析报告.docx'),originalDocx=await readFile(existingDocx);
  await writeFile(existingDocx,'tampered');
  await assert.rejects(exportResearchToolkit({...f,reportStyle:'full'}),{code:'TOOLKIT_INTEGRITY_FAILURE'});
  await writeFile(existingDocx,originalDocx);
  assert.ok((await readdir(join(f.dataDir, 'exports', 'toolkits'))).every(name => !name.startsWith('.tmp-') && !name.endsWith('.lock')));
  if (process.env.CYTISUS_KEEP_TOOLKIT_FIXTURE) console.log(`TOOLKIT_QA_PATH=${output.path}`);
});

test('拒绝伪造原文 哈希 范围及编码引用而不产生工具包', async t => {
  const f = await fixture(t);
  for (const change of [
    run => { run.report.findings[0].evidence[0].quote = '编造的引语'; },
    run => { run.report.findings[0].evidence[0].sha256 = '0'.repeat(64); },
    run => { run.report.findings[0].evidence[0].start = 1000; },
    run => { run.report.findings[0].evidence = []; },
    run => { run.report.findings[0].codeIds = ['missing-code']; },
    run => { const d = f.portable.documents.find(d => d.id === f.outside.id); run.report.findings[0].evidence[0] = { documentId: d.id, start: 0, end: 2, quote: d.text.slice(0, 2), sha256: d.sha256 }; },
    run => { run.report.unresolved[0].evidence[0].quote = '另一个错误引文'; },
  ]) {
    const run = copy(f.run); change(run);
    await assert.rejects(exportResearchToolkit({ ...f, run }));
  }
  await assert.rejects(lstat(join(f.dataDir, 'exports')), { code: 'ENOENT' });
});

test('可选图示与 Word、项目共享快照，保留范围、数据与人工解释', async t => {
  const f=await fixture(t), visualizations=[{kind:'wordcloud',sourceIds:[f.first.id],maxWords:10},{kind:'wordtree',term:'学生'},{kind:'treemap'},{kind:'mindmap',nodes:[{id:'a',label:'人工解释',sourceId:f.first.id},{id:'b',label:'待核查主题',parentId:'a'}]}];
  const regular=await exportResearchToolkit({...f,reportStyle:'full'}),output=await exportResearchToolkit({...f,visualizations,reportStyle:'full'});
  assert.notEqual(output.path,regular.path);assert.equal(output.files.filter(x=>x.name.endsWith('.png')).length,6);
  const meta=JSON.parse(await readFile(join(output.path,'.metadata','visualizations.json'),'utf8'));
  assert.equal(meta.length,4);
  for(const record of meta) assert.equal(record.manifest.snapshotHash??record.manifest.snapshotSha256,output.snapshotSha256);
  assert.deepEqual(meta[0].manifest.query.sourceIds,[f.first.id]);
  assert.equal(meta[0].manifest.query.minWordLength,2);
  assert.ok(meta[0].data.entries.every(e=>[...new Intl.Segmenter('und',{granularity:'grapheme'}).segment(e.word)].length>=2));
  assert.ok(meta[0].data.entries.flatMap(x=>x.positions).every(x=>x.sourceId===f.first.id));
  assert.ok(meta[1].data.matches.every(x=>f.run.protocol.sourceIds.includes(x.sourceId)));
  const word=await unzip(join(output.path,'研究分析报告.docx')),document=word.get('word/document.xml');
  assert.equal([...word.keys()].filter(x=>x.startsWith('word/media/')&&x.endsWith('.png')).length,6);
  for(const phrase of ['词频图','词语上下文树','手工思维图','人工解释','文字图基于所选资料全文'])assert.ok(document.includes(phrase),phrase);
  assert.ok(!document.includes(f.outside.text));
  const replay=await exportResearchToolkit({...f,visualizations,reportStyle:'full'});assert.equal(replay.path,output.path);assert.equal(replay.replayed,true);
  if(process.env.CYTISUS_KEEP_TOOLKIT_FIXTURE) console.log(`TOOLKIT_EXTRA_QA_PATH=${output.path}`);
});

test('可选图示拒绝范围外资料和缺乏支持的数据，并原子清理失败输出', async t => {
  const f=await fixture(t);
  for(const visualizations of [
    [{kind:'wordcloud',sourceIds:[f.outside.id]}],
    [{kind:'wordcloud',minWordLength:1}],
    [{kind:'wordtree',term:'本研究资料中不存在的词语'}],
    [{kind:'mindmap',nodes:[{id:'a',label:'无依据'},{id:'b',label:'推断',parentId:'a'}]}],
    [{kind:'conceptmap',nodes:[{id:'a',label:'孤立资料',sourceId:f.first.id},{id:'b',label:'甲'},{id:'c',label:'乙'}],edges:[{from:'b',to:'c',label:'关系'}]}],
    [{kind:'mindmap',nodes:[{id:'a',label:'范围外',sourceId:f.outside.id},{id:'b',label:'推断',parentId:'a'}]}],
  ]) await assert.rejects(exportResearchToolkit({...f,visualizations}));
  assert.deepEqual(await readdir(join(f.dataDir,'exports','toolkits')),[]);
});

test('可选案例比较使用任务范围内的整份资料关联和正式引用', async t => {
  const f=await fixture(t), portable=copy(f.portable),snapshot=copy(f.snapshot);
  const cases=[{id:'a',name:'甲案例',sourceIds:[f.first.id],attributes:{}},{id:'b',name:'乙案例',sourceIds:[f.second.id,f.outside.id],attributes:{}}];
  portable.cases=cases;snapshot.cases=copy(cases);
  const output=await exportResearchToolkit({...f,portable,snapshot,visualizations:[{kind:'comparison',itemType:'case',itemIds:['a','b']}]});
  const [record]=JSON.parse(await readFile(join(output.path,'.metadata','visualizations.json'),'utf8'));
  assert.equal(record.data.focusType,'case');assert.ok(record.manifest.rule.includes('整份资料'));
  assert.deepEqual(record.data.items.find(x=>x.id==='b').sourceIds,[f.second.id]);
  const docx=await unzip(join(output.path,'研究分析报告.docx'));assert.ok(docx.get('word/document.xml').includes('资料、编码或案例关联比较图'));
});

test('拒绝缺失 空值 过期版本及两份快照之间的偏差', async t => {
  const f = await fixture(t);
  for (const expectedRevision of [undefined, null, -1, f.expectedRevision - 1]) await assert.rejects(exportResearchToolkit({ ...f, expectedRevision }), { code: 'REVISION_CONFLICT' });
  const snapshot = copy(f.snapshot); snapshot.references = [];
  await assert.rejects(exportResearchToolkit({ ...f, snapshot }), { code: 'SNAPSHOT_MISMATCH' });
  const portable = copy(f.portable); portable.documents[0].text += '修改正文';
  await assert.rejects(exportResearchToolkit({ ...f, portable }), { code: 'STALE_SNAPSHOT' });
  assert.equal(validateToolkitInput(f).run.report.findings[0].evidence[0].quote, '学生主动提问');
});

test('导出拒绝符号链接逃逸且路径不能由任务名指定', async t => {
  const f = await fixture(t);
  const outside = await mkdtemp(join(tmpdir(), 'cytisus-toolkit-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await mkdir(join(f.dataDir, 'exports'));
  await symlink(outside, join(f.dataDir, 'exports', 'toolkits'));
  await assert.rejects(exportResearchToolkit(f), { code: 'UNSAFE_TOOLKIT_DIRECTORY' });
  assert.deepEqual(await readdir(outside), []);
  await rm(join(f.dataDir, 'exports', 'toolkits'));
  const run = copy(f.run); run.id = '../../unsafe-path';
  const result = await exportResearchToolkit({ ...f, run });
  assert.ok(result.path.startsWith(join(await realpath(f.dataDir), 'exports', 'toolkits') + '/'));
  assert.ok(!result.path.endsWith('/unsafe-path'));
});

test('生成中分析失败清理临时目录且不交付不完整工具包', async t => {
  const f = await fixture(t);
  const portable = copy(f.portable), source = portable.documents[0];
  source.text = '甲'.repeat(80); source.length = source.text.length; source.sha256 = hash(source.text);
  portable.suggestions = []; portable.codings = []; portable.codes = [];
  for (let i = 0; i < 150; i++) {
    const id = randomUUID(); portable.codes.push({ id, name: `编码${i}`, color: '#315ce8', parentId: null, aggregate: false, description: '', createdAt: '2026-10-27T00:00:00.000Z' });
    for (let start = 0; start < 40; start++) portable.codings.push({ id: randomUUID(), codeId: id, documentId: source.id, start, end: start + 1, text: '甲', actor: '测试', origin: 'manual', memo: '', createdAt: '2026-10-27T00:00:00.000Z' });
  }
  const snapshot = { ...copy(f.snapshot), sources: portable.documents.map(d => ({ id: d.id, name: d.name, text: d.text, version: d.sha256, sha256: d.sha256 })), codes: portable.codes.map(c => ({ id: c.id, name: c.name, parentId: null, aggregate: false })), references: portable.codings.map(c => ({ id: c.id, sourceId: c.documentId, codeId: c.codeId, start: c.start, end: c.end, actor: c.actor, sourceVersion: source.sha256 })) };
  const run = copy(f.run); run.report.findings = []; run.report.unresolved = []; run.reading = [];
  await assert.rejects(exportResearchToolkit({ ...f, portable, snapshot, run }), { code: 'ANALYSIS_LIMIT' });
  assert.deepEqual(await readdir(join(f.dataDir, 'exports', 'toolkits')), []);
});

test('进程中断后的导出可以恢复且并发导出不会覆盖或移除其他锁', async t => {
  const f = await fixture(t);
  const directory = join(f.dataDir, 'exports', 'toolkits');
  await mkdir(directory, { recursive: true });
  const stage = `.tmp-${randomUUID()}`;
  await mkdir(join(directory, stage));
  await writeFile(join(directory, stage, 'partial.docx'), 'incomplete');
  const lock = join(directory, `.${hash('研究工具包_教学参与研究_toolkit-end-to-end_v' + f.expectedRevision)}.lock`);
  await writeFile(lock, JSON.stringify({ pid: 2147483647, stage, token: randomUUID() }), { mode: 0o600 });
  const results = await Promise.allSettled([exportResearchToolkit(f), exportResearchToolkit(f)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const rejected = results.find(r => r.status === 'rejected');
  assert.ok(['TOOLKIT_EXPORT_BUSY', 'TOOLKIT_ALREADY_EXISTS'].includes(rejected.reason.code));
  await assert.rejects(lstat(join(directory, stage)), { code: 'ENOENT' });
  assert.equal((await readdir(directory)).filter(n => n.endsWith('.lock') || n.startsWith('.tmp-')).length, 0);
});


test('词频过滤规则升级后不重放旧版工具包，同版本重试可重放', async t => {
  const f=await fixture(t);
  const added=(await f.domain.dispatch('import_document',{name:'新增资料.txt',text:'一个 照护 照护 一些 唯一 支持'},ui)).result;
  const portable=f.domain.exportProject(),snapshot=f.domain.getAnalysisSnapshot(),expectedRevision=portable.project.revision;
  const run=copy(f.run);run.protocol.sourceIds.push(added.id);
  const visualizations=[{kind:'wordcloud',sourceIds:[added.id],layout:'cloud'}];
  const canonical = value => JSON.stringify(value,(_key,item)=>item && typeof item==='object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])) : item);
  const oldHash=hash(canonical(visualizations)).slice(0,16);
  const parentPath=join(f.dataDir,'exports','toolkits');await mkdir(parentPath,{recursive:true});const parent=await realpath(parentPath);
  const old=join(parent,`研究工具包_教学参与研究_toolkit-end-to-end_v${expectedRevision}_图示${oldHash}`);
  await mkdir(old);await writeFile(join(old,'旧文件保留.txt'),'旧版输出');
  const input={...f,portable,snapshot,expectedRevision,run,visualizations};
  const out=await exportResearchToolkit(input);
  assert.notEqual(out.path,old);assert.equal(await readFile(join(old,'旧文件保留.txt'),'utf8'),'旧版输出');
  const [record]=JSON.parse(await readFile(join(out.path,'.metadata','visualizations.json'),'utf8'));
  assert.equal(record.manifest.rules.stopCategoryVersion,'1.1.0');
  assert.equal(record.manifest.query.stopCategoryVersion,'1.1.0');
  assert.ok(record.data.entries.some(e=>e.word==='照护'));
  for(const word of ['一个','一些','唯一']) assert.ok(!record.data.entries.some(e=>e.word===word));
  const {stopCategoryVersion,...legacyQuery}=record.manifest.query;
  assert.notEqual(record.manifest.queryHash,hash(canonical(legacyQuery)));
  const replay=await exportResearchToolkit(input);assert.equal(replay.path,out.path);assert.equal(replay.replayed,true);
  assert.equal(await readFile(join(old,'旧文件保留.txt'),'utf8'),'旧版输出');
  const nonWord=[{kind:'wordtree',term:'学生'}];
  const noWord=await exportResearchToolkit({...f,portable,snapshot,expectedRevision,run,visualizations:nonWord});
  assert.equal(noWord.path,join(parent,`研究工具包_教学参与研究_toolkit-end-to-end_v${expectedRevision}_图示${hash(canonical(nonWord)).slice(0,16)}_文本_精简`));
});

test('精简 Word 保留引文索引，历史矩阵只留在可恢复的项目数据中',async t=>{
 const f=await fixture(t),portable=f.domain.exportProject();
 portable.frameworkMatrices=[{id:randomUUID(),name:'仅历史可见的矩阵',caseIds:[randomUUID()],codeIds:[f.question.id],scope:'direct',cells:[],createdAt:new Date().toISOString()}];
 const args={...f,portable,snapshot:f.domain.getAnalysisSnapshot(),expectedRevision:portable.project.revision};
 const output=await exportResearchToolkit(args),full=await exportResearchToolkit({...args,reportStyle:'full'});
 const xml=(await unzip(join(output.path,'研究分析报告.docx'))).get('word/document.xml'),fullXml=(await unzip(join(full.path,'研究分析报告.docx'))).get('word/document.xml');
 assert.ok(xml.includes('精简视图'));assert.ok(!xml.includes('仅历史可见'));assert.ok(!xml.includes('逐码原文与归类依据'));assert.ok(xml.length<fullXml.length);
 assert.ok((await readFile(join(output.path,'编码证据表.csv'),'utf8')).includes('行为主体是学生'));
 assert.ok(output.files.some(file=>file.name==='报告引文索引.csv'));
 assert.ok(!output.files.some(file=>/框架矩阵|framework/.test(file.name)));
 assert.deepEqual(JSON.parse(await readFile(join(output.path,'研究项目.cytis'),'utf8')).frameworkMatrices,portable.frameworkMatrices);
 assert.notEqual(full.path,output.path);
});

test('读者复核包为重复引文生成不同段落和书签，只共享报告实际引用的材料', async t => {
  const f = await fixture(t);
  const quote = '我还是会在食堂吃😀。';
  const transcript = `小林：${quote}\r\n\r\n私人研究资料不随报告发出。\r\n小张：${quote}`;
  const source = (await f.domain.dispatch('import_document', {name:'多人访谈.txt',text:transcript}, ui)).result;
  const cite = start => ({documentId:source.id,start,end:start+quote.length,quote,sha256:source.sha256});
  const run = copy(f.run);
  run.protocol.sourceIds.push(source.id);
  run.report.findings[0].evidence = [cite(transcript.indexOf(quote))];
  run.report.findings[0].counterEvidence = [cite(transcript.lastIndexOf(quote))];
  run.report.unresolved[0].evidence = [cite(transcript.lastIndexOf(quote))];
  const portable = f.domain.exportProject();
  const args = {...f,portable,run,snapshot:f.domain.getAnalysisSnapshot(),expectedRevision:portable.project.revision,packageScope:'reader'};
  const output = await exportResearchToolkit(args);
  assert.equal(output.packageScope,'reader');
  assert.deepEqual(output.files.map(file=>file.name).sort(),['报告引文索引.csv','研究分析报告.docx'].sort());
  assert.deepEqual((await readdir(join(output.path,'.metadata'))),['manifest.json']);
  const xml = (await unzip(join(output.path,'研究分析报告.docx'))).get('word/document.xml');
  const csv = await readFile(join(output.path,'报告引文索引.csv'),'utf8');
  for (const [id, paragraph] of [['E001','正文第 1 段'],['E002','正文第 4 段']]) {
    assert.match(xml,new RegExp(`w:anchor="${id}"`));
    assert.match(xml,new RegExp(`w:name="${id}"`));
    assert.match(csv,new RegExp(`"${id}".*"${paragraph}".*"${quote.replace('。','\\。')}"`));
  }
  assert.equal((csv.match(/"E002"/g)??[]).length,1,'相同起止版本只登记一次，同时保留多个用途');
  assert.match(csv,/反例与差异证据.*未决问题原文/);
  for (const leaked of ['私人研究资料不随报告发出','范围外.txt','逐码原文与归类依据','候选合作行为']) {
    assert.ok(!xml.includes(leaked),leaked);
    assert.ok(!csv.includes(leaked),leaked);
  }
  const replay = await exportResearchToolkit({...args,reportStyle:'full'});
  assert.equal(replay.path,output.path);
  assert.equal(replay.replayed,true);
  await assert.rejects(exportResearchToolkit({...args,visualizations:[{kind:'wordtree',term:'食堂'}]}),{code:'INVALID_TOOLKIT_VISUALIZATION'});
});

test('both toolkits write to a chosen parent without touching the default or overwriting changes',async t=>{
  const f=await fixture(t);
  const dir=await mkdtemp(join(tmpdir(),'自选 位置-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const outputDirectory=await realpath(dir);
  for(const packageScope of ['reader','research']){
    const args={...f,packageScope,outputDirectory};
    const result=await exportResearchToolkit(args);
    assert.equal(join(result.path,'..'),outputDirectory);
    assert.ok(result.files.every(file=>file.path.startsWith(result.path+'/')));
    assert.equal(result.files.some(file=>file.name.endsWith('.cytis')),packageScope==='research');
    assert.ok((await exportResearchToolkit(args)).replayed);
    const csv=join(result.path,'报告引文索引.csv');
    await writeFile(csv,'用户保留');
    await assert.rejects(exportResearchToolkit(args),{code:'TOOLKIT_INTEGRITY_FAILURE'});
    assert.equal(await readFile(csv,'utf8'),'用户保留');
  }
  assert.ok(!(await readdir(f.dataDir)).includes('exports'));
  for(const path of ['', 'relative',join(dir,'不存在'),join(dir,'\0')]){
    await assert.rejects(exportResearchToolkit({...f,outputDirectory:path}),{code:'INVALID_TOOLKIT_DIRECTORY'});
  }
});

test('system folder picker handles cancellation, spaces and unavailable dialogs',async()=>{
  const {chooseExportDirectory}=await import('../src/server/toolkit-directory.mjs');
  assert.equal(await chooseExportDirectory(async()=>({stdout:'\n'})),null);
  assert.equal(await chooseExportDirectory(async()=>({stdout:'/tmp/论文 版本/\n'})),'/tmp/论文 版本/');
  await assert.rejects(chooseExportDirectory(async()=>{throw Error();}),{code:'INVALID_TOOLKIT_DIRECTORY'});
});
