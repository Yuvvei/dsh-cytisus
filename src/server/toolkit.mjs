import {exportDirectory} from './toolkit-directory.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, lstat, realpath, writeFile, readFile, readdir, rename, rm } from 'node:fs/promises';
import { resolve, join, relative, sep, basename } from 'node:path';
import { Document, Packer, Paragraph, TextRun, HeadingLevel, Table, TableRow, TableCell, WidthType, ImageRun, AlignmentType, Footer, PageNumber, BorderStyle, Bookmark, InternalHyperlink } from 'docx';
import { chartPng } from './chart-png.mjs';
import { normalizeSnapshot, analyzeSnapshot, renderBarChart, renderHeatmap } from '../analysis/index.mjs';
import { buildWordVisualization } from '../analysis/word-visualizations.mjs';
import { buildStructureVisualization } from '../analysis/structure-visualizations.mjs';
import { buildClusterVisualization } from '../analysis/cluster-visualizations.mjs';
import { buildMapVisualization } from '../analysis/map-visualizations.mjs';
import { visualizationSchema } from './visualization-schema.mjs';
import { STOP_CATEGORY_VERSION } from '../shared/word-stop-categories.mjs';
import { distinctFindingCodes, researchReportSchema } from './research-schema.mjs';
import { checkResearchMethodReview } from './research-method-review.mjs';
import { citationKey, FRAMEWORK_STATUS_LABELS, reportEvidenceIndex, paragraphStarts, paragraphLocation } from '../shared/report-evidence.mjs';

const fail = (code, message, status = 422) => { throw Object.assign(new Error(message), { code, status }); };
const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const digest = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : canonical(value)).digest('hex');
const clone = value => structuredClone(value);
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const list = (value, field, maximum = 100000) => { if (!Array.isArray(value) || value.length > maximum) fail('INVALID_TOOLKIT', `${field} 必须是最多 ${maximum} 项的数组。`); return value; };
const text = (value, field, maximum = 100000, optional = true) => { if (value === undefined && optional) return ''; if (typeof value !== 'string' || value.includes('\0') || value.length > maximum) fail('INVALID_TOOLKIT', `${field} 必须是合法文本，最多 ${maximum} 个 UTF-16 单元。`); return value; };
const nonempty = (value, field, maximum = 200) => { const result = text(value, field, maximum, false); if (!result.trim()) fail('INVALID_TOOLKIT', `${field} 不得为空。`); return result; };
const same = (a, b) => canonical(a) === canonical(b);
const boundary = (s, n) => !(n > 0 && n < s.length && /[\uD800-\uDBFF]/.test(s[n - 1]) && /[\uDC00-\uDFFF]/.test(s[n]));
function checkRange(source, start, end, empty = false) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end > source.text.length || (empty ? start > end : start >= end) || !boundary(source.text, start) || !boundary(source.text, end)) fail('INVALID_TOOLKIT_EVIDENCE', `资料 ${source.id} 引用必须使用有效的 UTF-16 半开区间。`);
}
function unique(items, field) {
  const result = new Map();
  for (const item of items) { nonempty(item?.id, `${field} ID`, 500); if (result.has(item.id)) fail('INVALID_TOOLKIT', `${field} ID 重复。`); result.set(item.id, item); }
  return result;
}

/** Validates only the captured input. Never asks a live domain for fresh text. */
export function validateToolkitInput({ portable, snapshot, run, expectedRevision }) {
  if (!portable || portable.format !== 'cytisus-project' || ![3,4,5,6,7].includes(portable.schemaVersion) || !portable.project) fail('INVALID_TOOLKIT_PROJECT', '工具包必须使用 Cytisus schemaVersion 3/4/5/6/7 便携项目。');
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision !== portable.project.revision) fail('REVISION_CONFLICT', '必须显式提供与捕获项目一致的 expectedRevision。', 409);
  const captured = normalizeSnapshot(snapshot);
  if (captured.project.id !== portable.project.id || captured.project.version !== expectedRevision) fail('REVISION_CONFLICT', '项目文件与分析快照不是同一个项目版本。', 409);
  const layer=run?.isolatedCodebook?portable.researchLayers?.find(item=>item.runId===run.id)??{codes:[],codings:[],suggestions:[]}:portable;
  const documents = unique(list(portable.documents, '资料', 5000), '资料');
  const codes = unique(list(layer.codes, '编码', 10000), '编码');
  const codings = unique(list(layer.codings, '正式编码'), '正式编码');
  const suggestions = unique(list(layer.suggestions, '编码建议'), '编码建议');
  const cases = list(portable.cases ?? [], '案例', 10000);
  const memos = list(portable.memos ?? [], 'Memo', 10000);
  for (const source of documents.values()) {
    if (typeof source.text !== 'string' || source.sha256 !== digest(source.text) || source.length !== source.text.length) fail('STALE_SNAPSHOT', `资料 ${source.id} 的正文、长度与 SHA-256 不一致。`);
  }
  const derived = normalizeSnapshot({
    schemaVersion: 1, coordinateSystem: { unit: 'utf16-code-unit', interval: 'half-open' }, origin: captured.origin,
    project: { id: portable.project.id, name: portable.project.name, version: portable.project.revision },
    sources: [...documents.values()].map(d => ({ id: d.id, name: d.name, text: d.text, sha256: d.sha256, version: d.sha256 })),
    codes: [...codes.values()].map(c => ({ id: c.id, name: c.name, parentId: c.parentId ?? null, aggregate: c.aggregate ?? false })),
    references: [...codings.values()].map(c => ({ id: c.id, sourceId: c.documentId, codeId: c.codeId, start: c.start, end: c.end, actor: c.actor, quote: c.text, sourceVersion: documents.get(c.documentId)?.sha256 })),
    cases: cases.map(c => ({ id: c.id, name: c.name, attributes: c.attributes, sourceIds: c.sourceIds })),
  });
  if (!same(derived, captured)) fail('SNAPSHOT_MISMATCH', '项目文件内容与分析快照不一致，拒绝混用资料、编码或引用。');
  const scenes = list(portable.scenes ?? [], '场景', 10000);
  const comparisons = list(portable.sceneComparisons ?? [], '场景对读', 10000);
  const roleVersions = items => items.filter(item=>item.role).map(item=>[item.id,item.role]).sort((a,b)=>cmp(a[0],b[0]));
  if (!same(scenes,snapshot.scenes??[]) || !same(comparisons,snapshot.sceneComparisons??[]) ||
    !same(roleVersions(portable.documents),roleVersions(snapshot.sources))) fail('SNAPSHOT_MISMATCH','场景或资料角色与项目快照不一致。');
  if (!run || typeof run !== 'object' || Array.isArray(run)) fail('INVALID_TOOLKIT', '缺少研究任务。');
  const runId = nonempty(run.id, '任务 ID', 200);
  const protocol = run.protocol;
  if (!protocol || typeof protocol !== 'object') fail('INVALID_TOOLKIT', '缺少研究配置。');
  const scopeIds = list(protocol.sourceIds, '研究范围资料', 5000);
  if (!scopeIds.length || new Set(scopeIds).size !== scopeIds.length || scopeIds.some(id => !documents.has(id))) fail('INVALID_TOOLKIT_SCOPE', '研究范围必须包含不重复且存在的资料 ID。');
  const scope = new Set(scopeIds);
  const evidence = (value, field) => list(value ?? [], field, 10000).map(item => {
    if (!item || typeof item !== 'object') fail('INVALID_TOOLKIT_EVIDENCE', `${field} 引用结构无效。`);
    const source = documents.get(item.documentId);
    if (!source || !scope.has(source.id)) fail('INVALID_TOOLKIT_SCOPE', `${field} 引用了研究范围以外的资料。`);
    checkRange(source, item.start, item.end);
    if (item.sha256 !== source.sha256 || typeof item.quote !== 'string' || item.quote !== source.text.slice(item.start, item.end)) fail('INVALID_TOOLKIT_EVIDENCE', `${field} 的原文或 SHA-256 与项目不一致。`);
    return { documentId: source.id, start: item.start, end: item.end, quote: item.quote, sha256: source.sha256 };
  });
  for (const item of suggestions.values()) {
    const source = documents.get(item.documentId);
    if (!source || !codes.has(item.codeId) || !['pending', 'accepted', 'rejected'].includes(item.status)) fail('INVALID_TOOLKIT_PROJECT', '编码建议关联资料、编码或状态无效。');
    checkRange(source, item.start, item.end);
    if (source.text.slice(item.start, item.end) !== item.text) fail('INVALID_TOOLKIT_EVIDENCE', '编码建议原文不匹配。');
  }
  for (const memo of memos) {
    for (const citation of memo.citations ?? []) {
      const source = documents.get(citation.documentId);
      if (!source) fail('INVALID_TOOLKIT_EVIDENCE', 'Memo 引用资料不存在。');
      checkRange(source, citation.start, citation.end);
      if (citation.sha256 !== source.sha256 || citation.quote !== source.text.slice(citation.start, citation.end)) fail('INVALID_TOOLKIT_EVIDENCE', 'Memo 引用原文或内容指纹不匹配。');
    }
  }
  const rawReport = run.report ?? {};
  let frameworkCells;
  if (rawReport.methodReview) {
    const checked = researchReportSchema.safeParse(rawReport);
    if (!checked.success) fail('INVALID_TOOLKIT','方法复核资料格式无效。');
    checkResearchMethodReview(protocol,checked.data,{...portable,codes:layer.codes,codings:layer.codings});
    const review = checked.data.methodReview;
    if (review.method==='framework') {
      const dimensions = new Map(review.dimensions.map(item=>[item.id,item.label]));
      frameworkCells = review.cells.map(cell=>{
        const references = cell.codingIds.map(id=>{
          const coding = codings.get(id);
          return {documentId:coding.documentId,start:coding.start,end:coding.end,quote:coding.text,
            sha256:documents.get(coding.documentId).sha256};
        });
        return {dimension:dimensions.get(cell.dimensionId),documentId:cell.documentId,status:cell.status,
          evidence:evidence(references,'框架判断'),question:evidence(cell.question?[cell.question]:[],'框架提问')[0]};
      });
    }
  }
  const sceneComparisonIds = list(rawReport.sceneComparisonIds ?? [], '报告场景对读', 100);
  const scenesById = unique(scenes,'场景'), comparisonsById = unique(comparisons,'场景对读');
  const sourceLabels = {'transcript':'访谈原话','field-note':'现场记录','other':'资料原文'};
  const noteLabels = {observation:'现场观察',reported:'转述',interpretation:'研究者解释',unclassified:'未分类笔记'};
  const selectedComparisons = [...new Set(sceneComparisonIds)].map(id=>{
    const item = comparisonsById.get(id);
    if (item?.status !== 'confirmed') fail('SCENE_COMPARISON_NEEDS_REVIEW','请重新确认或移除报告的场景对读。',409);
    if (!item.sceneIds.every(key=>scope.has(scenesById.get(key)?.anchor.documentId))) fail('INVALID_TOOLKIT_SCOPE','场景对读超出研究范围。');
    const sideFor = side => {
      if (!side) return null;
      if (side.documentId) return {label:sourceLabels[documents.get(side.documentId)?.role]??'资料原文',citation:evidence([side],'场景对读')[0]};
      const note = scenesById.get(side.sceneId)?.notes.find(note=>note.id===side.noteId);
      if (!note || note.stale || digest(note)!==side.noteVersion) fail('SCENE_COMPARISON_NEEDS_REVIEW','场景对读采用的笔记版本已经变化。',409);
      const label=noteLabels[note.kind],context={label,target:note.target,origin:note.origin,observedAt:note.observedAt,recordedAt:note.recordedAt,recordedBy:note.recordedBy};
      if (note.anchor) return {...context,citation:evidence([note.anchor],'场景笔记')[0]};
      if (typeof note.memoText!=='string' || digest(note.memoText)!==note.memoSha256) fail('INVALID_TOOLKIT_EVIDENCE','备忘录原文与冻结版本不一致。');
      return {...context,memoTitle:note.memoTitle,memoText:note.memoText,memoAuthor:note.memoAuthor,memoRevision:note.memoRevision};
    };
    return {id:item.id,question:item.question,outcome:item.outcome,reason:item.reason,followUp:item.followUp,
      author:item.confirmedBy??item.actor,left:sideFor(item.left),right:sideFor(item.right)};
  });
  const findings = list(rawReport.findings ?? [], '候选发现', 1000).map(item => {
    const codeIds = distinctFindingCodes(list(item.codeIds ?? [], '发现关联编码', 10000));
    if (codeIds.some(id => !codes.has(id))) fail('INVALID_TOOLKIT_CODE', '候选发现引用未知的编码 ID。');
    const citations = evidence(item.evidence, '候选发现');
    if (!citations.length) fail('UNGROUNDED_TOOLKIT_FINDING', '每项候选发现至少需要一条可核查的原文证据。');
    return { id: nonempty(item.id, '发现 ID'), title: nonempty(item.title, '发现标题', 500), interpretation: text(item.interpretation, '候选解释'), codeIds, evidence: citations, counterEvidence: evidence(item.counterEvidence, '反例'), limitations: text(item.limitations, '发现边界') };
  });
  unique(findings, '候选发现');
  const unresolved = list(rawReport.unresolved ?? [], '未决问题', 1000).map(item => ({ id: nonempty(item.id, '未决问题 ID'), question: nonempty(item.question, '未决问题', 2000), reason: text(item.reason, '未决原因'), nextAction: text(item.nextAction, '后续行动'), evidence: evidence(item.evidence, '未决问题') }));
  unique(unresolved, '未决问题');
  const reading = list(run.reading ?? [], '阅读记录', 10000).map(item => {
    const source = documents.get(item.documentId);
    if (!source || !scope.has(source.id) || item.sha256 !== source.sha256) fail('INVALID_TOOLKIT_READING', '阅读记录的资料范围或 SHA-256 不匹配。');
    const ranges = list(item.ranges, '阅读区间', 10000).map(range => { if (!Array.isArray(range) || range.length !== 2) fail('INVALID_TOOLKIT_READING', '阅读区间必须是 [start,end]。'); checkRange(source, range[0], range[1], true); return [...range]; });
    return { documentId: source.id, sha256: source.sha256, ranges, note: text(item.note, '阅读笔记') };
  });
  const report = { overview: text(rawReport.overview, '概述'), methodDescription: text(rawReport.methodDescription, '方法说明'), findings, unresolved, qualityNotes: list(rawReport.qualityNotes ?? [], '质量记录', 1000).map(note => text(note, '质量记录')), reflections: text(rawReport.reflections, '反思'), ...(sceneComparisonIds.length?{sceneComparisonIds}:{}), ...(frameworkCells?{frameworkCells}:{}) };
  const normalizedRun = { id: runId, title: text(run.title, '任务名称', 200) || portable.project.name, protocol: { ...(protocol.topic?{topic:text(protocol.topic,'论文主题',2000)}:{}), question: text(protocol.question, '研究问题'), method: text(protocol.method, '研究方法', 2000), approach: text(protocol.approach, '编码路径', 2000), analysisUnit: text(protocol.analysisUnit, '分析单位', 2000), sourceIds: [...scopeIds].sort(cmp) }, stage: text(run.stage, '任务阶段', 200), reading, report };
  const acceptedRationales = new Map();
  for (const suggestion of suggestions.values()) {
    if (suggestion.status==='accepted' && suggestion.rationale && !acceptedRationales.has(suggestion.codingId)) {
      acceptedRationales.set(suggestion.codingId,suggestion.rationale);
    }
  }
  const codingRationale = reference => reference.memo || acceptedRationales.get(reference.id) || '';
  return { portable, layer, snapshot: captured, run: normalizedRun, documents, codes, scope, selectedComparisons, snapshotSha256: digest(captured), codingRationale };
}

async function realDirectory(path, parent) {
  try { await mkdir(path, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = await lstat(path);
  const actual = await realpath(path);
  if (stat.isSymbolicLink() || !stat.isDirectory() || (parent && actual !== join(parent, relative(parent, path)))) fail('UNSAFE_TOOLKIT_DIRECTORY', '导出路径必须是工作区内部的真实目录。', 400);
  if (parent && (relative(parent, actual).startsWith('..' + sep) || relative(parent, actual) === '..' || resolve(parent, relative(parent, actual)) !== actual)) fail('UNSAFE_TOOLKIT_DIRECTORY', '导出路径不得逃逸工作区。', 400);
  return actual;
}
function safeName(value, limit = 48) {
  const name = value.normalize('NFKC').replace(/[\p{Cc}<>:"/\\|?*]/gu, '_').replace(/\s+/g, '_').replace(/^\.+|\.+$/g, '').slice(0, limit);
  return name || '项目';
}
async function write(path, value) { await writeFile(path, value, { flag: 'wx', mode: 0o600 }); }
const acquiringExportLocks = new Set();
async function acquireExportLock(path, stage, directory, recoverStale) {
  const busy = () => fail('TOOLKIT_EXPORT_BUSY', '此任务版本正在导出，请稍后重试。', 409);
  if (acquiringExportLocks.has(path)) busy();
  acquiringExportLocks.add(path);
  const record = { pid: process.pid, token: randomUUID(), stage: basename(stage) };
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { await write(path, JSON.stringify(record)); return record.token; }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      if(!recoverStale)busy();
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isFile() || info.size > 2048) fail('UNSAFE_TOOLKIT_DIRECTORY', '导出锁不是有效普通文件。');
      let previous;
      try { previous = JSON.parse(await readFile(path, 'utf8')); } catch { fail('TOOLKIT_EXPORT_BUSY', '导出锁无法识别，请由本机用户检查导出目录。', 409); }
      if (!Number.isSafeInteger(previous.pid) || previous.pid < 1 || !/^\.tmp-[a-f0-9-]{36}$/.test(previous.stage) || typeof previous.token !== 'string') fail('TOOLKIT_EXPORT_BUSY', '导出锁无法识别，请由本机用户检查导出目录。', 409);
      let alive = true;
      try { process.kill(previous.pid, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; }
      if (alive || attempt > 0) busy();
      // A terminated exporter may leave a partial stage. Only recover the
      // explicitly identified stage inside this private export directory.
      const staleStage = join(directory, previous.stage);
      try { const staleInfo = await lstat(staleStage); if (staleInfo.isSymbolicLink() || !staleInfo.isDirectory()) fail('UNSAFE_TOOLKIT_DIRECTORY', '中断导出的临时路径不安全。'); await rm(staleStage, { recursive: true, force: true }); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if ((await readFile(path, 'utf8')) !== JSON.stringify(previous)) busy();
      await rm(path);
    }
    busy();
  } catch (error) {
    if (error.code === 'ENOENT') busy();
    throw error;
  } finally {
    acquiringExportLocks.delete(path);
  }
}
async function filesBelow(root, path = root) {
  const result = [];
  for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => cmp(a.name, b.name))) {
    const target = join(path, entry.name);
    if (entry.isSymbolicLink()) fail('UNSAFE_TOOLKIT_DIRECTORY', '工具包中不允许符号链接。');
    if (entry.isDirectory()) result.push(...await filesBelow(root, target));
    else if (entry.isFile()) { const bytes = await readFile(target); result.push({ name: relative(root, target), bytes: bytes.length, sha256: digest(bytes) }); }
    else fail('UNSAFE_TOOLKIT_DIRECTORY', '工具包中只能有普通文件与目录。');
  }
  return result;
}
const extraTitles={wordcloud:'词频图',wordtree:'词语上下文树',treemap:'编码层级矩形树图',sunburst:'编码层级旭日图',comparison:'资料、编码或案例关联比较图',explore:'资料、编码或案例关联探索图',cluster:'编码关联聚类图',mindmap:'手工思维图',conceptmap:'手工概念图',projectmap:'项目关联图'};
function extraVisualization(context,item,index) {
  const {kind}=item, manual=kind==='mindmap'||kind==='conceptmap';
  if(item.sourceIds?.some(id=>!context.scope.has(id))) fail('INVALID_TOOLKIT_SCOPE','图示资料必须属于研究任务范围。');
  if(manual) {
    const nodes=item.nodes??[];
    if(nodes.some(node=>node.sourceId && !context.scope.has(node.sourceId))) fail('INVALID_TOOLKIT_SCOPE','手工节点关联资料必须属于研究任务范围。');
    const scopedCodeIds=new Set(context.snapshot.references.filter(ref=>context.scope.has(ref.sourceId)).map(ref=>ref.codeId));
    const anchors=new Set(nodes.filter(node=>node.sourceId&&context.scope.has(node.sourceId)||node.codeId&&scopedCodeIds.has(node.codeId)).map(node=>node.id));
    const connected=kind==='mindmap'?nodes.some(node=>node.parentId&&(anchors.has(node.id)||anchors.has(node.parentId))):(item.edges??[]).some(edge=>anchors.has(edge.from)||anchors.has(edge.to));
    if(!connected) fail('UNGROUNDED_TOOLKIT_CHART','手工图至少有一条关系连接研究范围内资料或范围内存在正式引用的编码节点。');
  }
  const opts=manual?item:{...item,sourceIds:item.sourceIds??[...context.scope].sort(cmp)};
  const renderer=['wordcloud','wordtree'].includes(kind)?buildWordVisualization:['treemap','sunburst','comparison','explore'].includes(kind)?buildStructureVisualization:kind==='cluster'?buildClusterVisualization:buildMapVisualization;
  const result=renderer(context.snapshot,opts), snapshotHash=result.manifest.snapshotSha256??result.manifest.snapshotHash;
  if(snapshotHash!==context.snapshotSha256) fail('SNAPSHOT_MISMATCH','可选图示与工具包快照不一致。');
  const grounded=kind==='wordcloud'?result.data.entries.length>0:kind==='wordtree'?result.data.count>0:['treemap','sunburst'].includes(kind)?result.data.total>0:['comparison','explore'].includes(kind)?result.data.neighbors.length>0:kind==='cluster'?result.data.merges.length>0:manual?result.data.edges.length>0:result.data.edges.length>0;
  if(!grounded) fail('UNGROUNDED_TOOLKIT_CHART','图示在研究范围内没有可绘制的支持数据；请调整选择后重试。');
  const description=manual?'节点与连线由提交者明确给出，是需研究者核查的人工解释；绑定项目对象不证明关系或因果。':kind==='wordcloud'||kind==='wordtree'?'基于所选资料全文进行词语统计或字面检索；分词与窗口规则见图表元数据。词频和上下文不能单独证明主题重要性或因果。':item.itemType==='case'||item.focusType==='case'?'案例按所选整份资料关联计算直接正式引用；共享资料分别计入关联案例，不推断说话人或因果。':'基于研究范围内的正式编码或项目中的案例资料关联生成；图形关系不自动证明因果。';
  const n=String(index+3).padStart(2,'0'),title=kind==='wordcloud'&&item.layout==='cloud'?'词云图':extraTitles[kind],base=`图${n}_${title}`;
  return {chart:{base,title:`图 ${n} ${title}`,description,svg:result.svg,png:chartPng(result.svg),querySha256:result.manifest.querySha256??result.manifest.queryHash,optional:true},metadata:{name:base,kind,data:result.data,manifest:result.manifest}};
}
const xml = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
const short = (value, maximum) => { const units = Array.from(value); return units.length > maximum ? units.slice(0, maximum).join('') + '…' : value; };
function presentationLabels(context) {
  const ordered = [...context.codes.values()].sort((a, b) => cmp(codePath(a, context.codes), codePath(b, context.codes)) || cmp(a.id, b.id));
  return { codes: new Map(ordered.map((code, i) => [code.id, `C${String(i + 1).padStart(2, '0')}`])), sources: new Map([...context.scope].sort(cmp).map((id, i) => [id, `D${String(i + 1).padStart(2, '0')}`])) };
}
/** Only changes rendered labels; the renderer's numeric cells and original
 * manifest remain untouched. Stable short labels link to the full codebook. */
function readableChart(svg, report, context, kind) {
  const labels = presentationLabels(context);
  const codeIds = report.codeStats.map(item => item.codeId);
  const sourceIds = kind === 'matrix' ? report.sourceCode.rows.map(item => item.id) : [];
  const replaceText = (value, className, x, y, content) => value.replace(new RegExp(`<text class="${className}" x="${x}" y="${y}">[^<]*</text>`), content === null ? '' : `<text class="${className}" x="${x}" y="${y}">${xml(content)}</text>`);
  if (kind === 'matrix') {
    report.sourceCode.columns.forEach((code, i) => { svg = replaceText(svg, 'label', 230 + i * 112, 80, labels.codes.get(code.id)); svg = replaceText(svg, 'small', 230 + i * 112, 94, null); });
    report.sourceCode.rows.forEach((source, i) => { svg = replaceText(svg, 'label', 24, 123 + i * 44, `${labels.sources.get(source.id)} ${short(source.name, 10)}`); svg = replaceText(svg, 'small', 24, 137 + i * 44, null); });
  } else {
    svg = svg.replace(/(<g data-code-id="([^"]+)">[\s\S]*?<text class="label" x="24" y="\d+">)[^<]*(<\/text>)/g, (_match, before, id, after) => before + xml(`${labels.codes.get(id)} ${short(context.codes.get(id).name, 14)}`) + after);
    svg = svg.replace(/<text class="small" x="24" y="\d+">[^<]*<\/text>/g, (match) => match.includes('y="52"') ? match : '');
  }
  svg = replaceText(svg, 'small', 24, 52, kind === 'matrix' ? '正式引用条数 · 仅直接编码 · 编码编号见下方图例' : '去重资料数 · 仅直接编码 · 编码编号见下方图例');
  const dimensions = /width="(\d+)" height="(\d+)" viewBox="0 0 (\d+) (\d+)"/.exec(svg);
  const width = Number(dimensions[1]), height = Number(dimensions[2]);
  // A fixed single-line legend keeps even long CJK headings out of adjacent
  // matrix columns. The complete names/IDs stay in metadata and the codebook.
  const entries = codeIds.map(id => ({ label: labels.codes.get(id), id, name: codePath(context.codes.get(id), context.codes) }));
  const newHeight = height + 28 + entries.length * 20;
  svg = svg.replace(dimensions[0], `width="${width}" height="${newHeight}" viewBox="0 0 ${width} ${newHeight}"`);
  const legend = entries.map((entry, i) => `<text class="label" x="24" y="${height + 20 + i * 20}"><title>${xml(entry.name)}</title>${xml(`${entry.label}  ${short(entry.name, 40)}`)}</text>`).join('');
  const mapping = { codes: entries, sources: sourceIds.map(id => ({ label: labels.sources.get(id), id, name: context.documents.get(id).name })) };
  return svg.replace('</svg>', `<g id="toolkit-code-legend" aria-label="编码图例">${legend}</g><metadata id="toolkit-labels">${xml(canonical(mapping))}</metadata></svg>`);
}

// Do not use {name, eastAsia}: docx treats `name` as the simple font overload
// and replaces all script-specific attributes with that one Latin font.
const font = { ascii: 'Arial', eastAsia: 'PingFang SC', hAnsi: 'Arial', cs: 'Arial', hint: 'eastAsia' };
const paragraph = (value, options = {}) => new Paragraph({ children: [new TextRun({ text: String(value ?? ''), font })], spacing: { after: 120, line: 300 }, ...options });
const heading = (value, level = 1) => paragraph(String(value).replace(/[：:。；;、，,（）()]/g, ' '), { heading: level === 1 ? HeadingLevel.HEADING_1 : HeadingLevel.HEADING_2, keepNext: true, spacing: { before: level === 1 ? 300 : 180, after: 120 } });
function paragraphs(value, fallback) { return String(value || fallback || '').split(/\r?\n/).filter(Boolean).map(line => paragraph(line)); }
function table(headers, rows, widths) {
  const makeRow = (values, header = false) => new TableRow({ tableHeader: header, cantSplit: values.every(value => String(value).length < 1800), children: values.map((value, index) => new TableCell({ width: { size: widths[index], type: WidthType.PERCENTAGE }, shading: header ? { fill: 'EAF3F0' } : undefined, margins: { top: 90, bottom: 90, left: 90, right: 90 }, children: [paragraph(value, { spacing: { after: 40, line: 260 }, ...(header ? { keepNext: true } : {}) })] })) });
  return new Table({ borders:Object.fromEntries(['top','bottom','left','right','insideHorizontal','insideVertical'].map(k=>[k,{style:BorderStyle.SINGLE,size:4,color:'DCE5E1'}])), width: { size: 100, type: WidthType.PERCENTAGE }, rows: [makeRow(headers, true), ...rows.map(values => makeRow(values))] });
}
function quotation(citation, documents, kind = '原文证据') {
  return [paragraph(`${kind}　${citation.quote}`, { keepNext: true, indent: { left: 240 }, spacing: { after: 60, line: 280 } }), paragraph(`${documents.get(citation.documentId).name} · [${citation.start}, ${citation.end}) · 校验 ${citation.sha256.slice(0, 12)}`, { spacing: { after: 120, line: 240 } })];
}
function citeInReport(citation, entry, role, concise) {
  const excerpt = concise ? short(citation.quote, 240) : citation.quote;
  return [
    paragraph(`${role}　${excerpt}`, {keepNext: true, indent: {left: 240}}),
    new Paragraph({children: [new InternalHyperlink({
      anchor: entry.id,
      children: [new TextRun({text: `${entry.id} · ${entry.sourceLabel} ${entry.sourceName} · ${entry.location}${excerpt !== citation.quote ? ' · 查看完整引文' : ' · 查看出处'}`, style: 'Hyperlink', font})],
    })]}),
  ];
}

function evidenceAppendix(entries, shown) {
  if (shown) entries = new Map([...entries].filter(([key]) => shown.has(key)));
  if (!entries.size) return [];
  return [
    heading('报告引文索引'),
    paragraph('正文段落按 Cytisus 提取文本的换行编号，包含空段。坐标按 UTF-16 半开区间记录。'),
    ...[...entries.values()].flatMap(({ id, sourceLabel, sourceName, location, citation }) => [
      new Paragraph({keepNext: true, children: [new Bookmark({id, children: [new TextRun({text: `${id} · ${sourceLabel} ${sourceName} · ${location}`, bold: true, font})]})]}),
      paragraph(`[${citation.start}, ${citation.end}) · 校验 ${citation.sha256.slice(0, 12)}`),
      new Paragraph({indent: {left: 240}, children: citation.quote.split(/\r\n|[\r\n\u2028\u2029]/).map((line, index) => new TextRun({text: line, font, ...(index ? {break: 1} : {})}))}),
    ]),
  ];
}

function indexFor({ run, documents, selectedComparisons }) {
  const entries = reportEvidenceIndex(run.report, run.protocol.sourceIds, selectedComparisons);
  const starts = new Map();
  for (const entry of entries.values()) {
    const { citation } = entry;
    const doc = documents.get(citation.documentId);
    if (!starts.has(doc.id)) starts.set(doc.id, paragraphStarts(doc.text));
    entry.sourceName = doc.name;
    entry.location = paragraphLocation(starts.get(doc.id), citation.start, citation.end);
  }
  return entries;
}

function findingsInReport({run, codes, documents, evidenceEntries}, concise, shown) {
  const cite = (citation, role) => {
    const key = citationKey(citation);
    shown?.add(key);
    return citeInReport(citation, evidenceEntries.get(key), role, concise);
  };
  const content = [heading('候选分析发现'), paragraph('原文已按范围和 SHA-256 核对。解释和适用边界由研究者审阅。')];
  if (!run.report.findings.length) content.push(paragraph('尚未形成候选发现。'));
  for (const finding of run.report.findings.slice(0, concise ? 4 : Infinity)) {
    content.push(heading(finding.title, 2), ...paragraphs(`候选解释　${short(finding.interpretation || '尚未填写解释', concise ? 1000 : 15000)}`), paragraph(`关联编码　${finding.codeIds.map(id => codePath(codes.get(id), codes)).join('；') || '未指定'}`));
    for (const citation of finding.evidence.slice(0, concise ? 2 : Infinity)) content.push(...cite(citation, '原文证据'));
    for (const citation of finding.counterEvidence.slice(0, concise ? 1 : Infinity)) content.push(...cite(citation, '反例或差异证据'));
    content.push(...paragraphs(`适用边界与限制　${short(finding.limitations || '尚未记录，需补充检查。', concise ? 400 : 5000)}`));
  }
  if (run.report.frameworkCells?.length) {
    content.push(heading('框架个案对照'));
    for (const cell of run.report.frameworkCells) {
      content.push(heading(`${documents.get(cell.documentId).name} · ${cell.dimension}`,2),
        paragraph(FRAMEWORK_STATUS_LABELS[cell.status]));
      for (const citation of cell.evidence) content.push(...cite(citation,'框架判断原文'));
      if (cell.question) content.push(...cite(cell.question,'框架提问原文'));
    }
  }
  content.push(heading('未决问题与后续工作'));
  if (!run.report.unresolved.length) content.push(paragraph('本次未登记未决问题。这不表示研究已充分或不存在解释分歧。'));
  for (const issue of run.report.unresolved.slice(0, concise ? 6 : Infinity)) {
    content.push(heading(issue.question, 2), ...paragraphs(`未决原因　${short(issue.reason || '尚未说明', concise ? 300 : 5000)}`), ...paragraphs(`建议下一步　${short(issue.nextAction || '由研究者确定', concise ? 300 : 5000)}`));
    if (!concise) for (const citation of issue.evidence) content.push(...cite(citation, '相关原文'));
  }
  return content;
}

function sceneComparisonsInReport({selectedComparisons,evidenceEntries}, concise, shown) {
  if (!selectedComparisons.length) return [];
  const outcomes={agreement:'一致',partial:'部分一致／补充',tension:'有张力',conflict:'直接冲突',unmentioned:'一侧未提及',missing:'缺少可比材料',pending:'待判断'};
  const targets={interview:'访谈当时',recalled:'话里提到的事',other:'其他独立事件',unknown:'事件待辨认'};
  const sideInReport = (side,index) => {
    if (!side) return [paragraph(`材料 ${index}　暂无可比记录`)];
    const noteInfo = [targets[side.target],side.origin==='derived'?'同源摘记':side.origin==='independent'?'独立观察':'',
      side.observedAt&&'事件 '+side.observedAt,side.recordedAt&&'记录 '+side.recordedAt,side.recordedBy&&'记录者 '+side.recordedBy].filter(Boolean).join(' · ');
    const content = [paragraph(`材料 ${index}　${side.label}${noteInfo?' · '+noteInfo:''}`)];
    if (side.citation) {
      const key=citationKey(side.citation);
      shown?.add(key);
      content.push(...citeInReport(side.citation,evidenceEntries.get(key),side.label,concise));
    } else if (side.memoText !== undefined) {
      content.push(paragraph(`${side.memoTitle} · ${side.memoAuthor} · 备忘录版本 ${side.memoRevision}`));
      content.push(...paragraphs(short(side.memoText,concise?1200:12000)));
    }
    return content;
  };
  return [heading('访谈与现场记录对读'),...selectedComparisons.flatMap(item=>[
    heading(item.question,2),paragraph(`${outcomes[item.outcome]??'待判断'} · ${item.author}`),
    ...sideInReport(item.left,1),...sideInReport(item.right,2),
    ...paragraphs(item.reason&&`研究者判断　${item.reason}`),...paragraphs(item.followUp&&`待追问　${item.followUp}`),
  ])];
}
function codePath(code, codes) { const parts = [code.name]; let node = code; while (node.parentId) { node = codes.get(node.parentId); parts.unshift(node.name); } return parts.join(' / '); }
const methodNames = { 'content-analysis': '内容分析', framework: '框架分析', 'thematic-reflexive': '反思性主题分析', 'grounded-theory': '扎根理论', 'structured-observation': '结构化观察' };
const approachNames = { inductive: '归纳编码', deductive: '演绎编码', hybrid: '归纳与演绎结合' };
const stageNames = { prepared: '准备研究', reading: '阅读资料', coding: '编码分析', synthesizing: '综合解释', ready: '可导出', 'report-ready': '可导出' };

async function reportDocx(context, analysis, charts) {
  const { portable, run, documents, codes, scope, snapshotSha256 } = context;
  const scoped = (context.layer??portable).codings.filter(c => scope.has(c.documentId));
  const pending = (context.layer??portable).suggestions.filter(s => s.status === 'pending' && scope.has(s.documentId));
  const orderedCodes = [...codes.values()].sort((a, b) => cmp(codePath(a, codes), codePath(b, codes)) || cmp(a.id, b.id));
  const concise=context.reportStyle!=='full';
  const confirmed = portable.memos.some(memo=>memo.id===run.id && memo.status==='approved');
  const labels = presentationLabels(context);
  const stats = new Map(analysis.flatMap(a => a.codeStats).map(item => [item.codeId, item]));
  const children = [paragraph(`${run.title} 研究分析报告`, { heading: HeadingLevel.TITLE, spacing: { after: 240 } }),
    paragraph('本报告汇集资料范围、正式编码、编码原文与归类依据、候选分析解释、图表和未决问题，供研究者核查证据并继续研究。'),
    paragraph(`本次范围包含 ${scope.size} 份资料，正式编码引用 ${scoped.length} 条，待审编码建议 ${pending.length} 条。正式统计仅使用正式编码。${confirmed?'报告已由研究者确认。':'候选发现和方法说明供研究者审阅。'}`),
    paragraph(`项目 ${portable.project.name}　版本 ${portable.project.revision}${concise?'':`　快照校验 ${snapshotSha256.slice(0,12)}`}`),
    paragraph(`项目文件保留完整项目 ${portable.documents.length} 份资料及 ${portable.codings.length} 条正式引用；本报告的分析和图表仅限指定的 ${scope.size} 份资料。`),
    heading('研究任务与资料范围'),
    table(['项目', '记录'], [ ...(run.protocol.topic?[['论文主题',run.protocol.topic]]:[]), ['研究问题', short(run.protocol.question || '未填写',concise?350:10000)], ['方法', methodNames[run.protocol.method] || run.protocol.method || '未填写'], ['编码路径', approachNames[run.protocol.approach] || run.protocol.approach || '未填写'], ['分析单位', short(run.protocol.analysisUnit || '未填写',concise?200:10000)], ['任务阶段', stageNames[run.stage] || run.stage || '未记录'] ], [20, 80]),
    ...paragraphs(run.report.overview && `候选概述　${short(run.report.overview,concise?600:15000)}`),
    heading('方法与阅读记录', 2), ...paragraphs(run.report.methodDescription && `${confirmed?'方法说明':'方法说明草稿'}　${short(run.report.methodDescription,concise?700:15000)}`, '尚未提交方法说明。'),
    paragraph('阅读记录反映已保存的处理范围，不证明独立研究者复核、理论饱和或成员核查。'),
    table(['资料与标识', '正文长度及阅读范围'], [...scope].sort(cmp).slice(0,concise?12:Infinity).map(id => { const d = documents.get(id); const records = run.reading.filter(r => r.documentId === id); return [`${labels.sources.get(id)} ${d.name}${concise?'':`\n${d.id}\nSHA-256 ${d.sha256}`}`, `${d.text.length} 字符单元\n${concise?(records.length?'已登记处理区间':'未记录'):records.length ? records.flatMap(r => r.ranges.map(([start, end]) => `[${start}, ${end})`)).join('；') : '未记录阅读范围'}`]; }), [60, 40]),
    heading(concise?'编码本要点':'完整编码本'), paragraph('编码定义来自项目中的现有记录。引用数和资料数均采用直接编码口径，不将子编码重复计入父编码；待审建议单列。'),
    table(['编码及层级', '定义与纳入边界', '正式引用及资料', '待审建议'], orderedCodes.slice(0,concise?20:Infinity).map(code => { const s = stats.get(code.id)?.direct; return [`${labels.codes.get(code.id)} ${codePath(code, codes)}`, short(code.description || '尚未记录定义与边界',concise?160:5000), `${s?.referenceCount ?? 0} 条\n${s?.sourceCount ?? 0} 份`, `${pending.filter(p => p.codeId === code.id).length} 条`]; }), [26, 44, 18, 12]),
    heading('编码分布与资料比较'), paragraph('图中去重资料数表示包含该编码的资料数量，不能直接作为受访者人数或总体比例。资料与编码矩阵显示直接引用条数。频次不能单独证明主题重要性。'),
  ];
  for (const chart of charts.slice(0,concise?3:Infinity)) {
    const match = /width="([\d.]+)" height="([\d.]+)"/.exec(chart.svg);
    const ratio = match ? Number(match[2]) / Number(match[1]) : .6;
    let width = 620, height = Math.round(width * ratio); if (height > 650) { width = Math.round(width * 650 / height); height = 650; }
    children.push(heading(chart.title, 2), paragraph(chart.description, { keepNext: true }), new Paragraph({ alignment: AlignmentType.CENTER, children: [new ImageRun({ type: 'png', data: chart.png, transformation: { width, height }, altText: { title: chart.title, description: chart.description, name: chart.title } })] }), paragraph(`独立文件 ${chart.base}（SVG / PNG）`));
  }
  if (!charts.length) children.push(paragraph('本次尚无编码结构，未生成分布图或矩阵图。'));
  const shown = concise ? new Set() : undefined;
  children.push(...findingsInReport(context, concise, shown));
  children.push(...sceneComparisonsInReport(context, concise, shown));
  children.push(heading('质量记录与研究反思'), paragraph(`确定性核查已完成：项目与快照版本匹配；研究范围内的报告引文与原文匹配；${charts.some(chart=>chart.optional)?'编码统计仅计算正式编码。文字图基于所选资料全文，人工关系图表达研究者或 Agent 的解释。':'图表仅计算正式编码。'}待审建议 ${pending.length} 条；项目草稿 Memo ${portable.memos.filter(m => m.status === 'draft').length} 份。`), paragraph('这些检查验证文件与证据的一致性；不自动构成编码者一致性、饱和度或可信性结论。'));
  for (const note of run.report.qualityNotes.slice(0,concise?5:Infinity)) children.push(...paragraphs(`质量记录草稿　${short(note,concise?300:5000)}`));
  children.push(...paragraphs(run.report.reflections && `反思草稿　${short(run.report.reflections,concise?400:10000)}`));
  if(!concise)for (const reading of run.reading.filter(r => r.note)) children.push(paragraph(`阅读笔记草稿　${documents.get(reading.documentId).name}　${reading.note}`));
  if(!concise){children.push(heading('逐码原文与归类依据'), paragraph('本节完整列出范围内的正式引用与待审建议。原文示例保留完整片段，坐标使用不可变提取文本的 UTF-16 半开区间；不等同于原 PDF 版面坐标。'));
  for (const code of orderedCodes) {
    children.push(heading(`${labels.codes.get(code.id)} ${codePath(code, codes)}`, 2));
    const references = scoped.filter(c => c.codeId === code.id).sort((a, b) => cmp(a.documentId, b.documentId) || a.start - b.start || cmp(a.id, b.id));
    const proposals = pending.filter(s => s.codeId === code.id).sort((a, b) => cmp(a.documentId, b.documentId) || a.start - b.start || cmp(a.id, b.id));
    if (!references.length && !proposals.length) children.push(paragraph('本次资料范围内没有正式引用或待审建议。'));
    for (const reference of references) {
      const rationale = context.codingRationale(reference);
      children.push(paragraph(`正式引用 · ${reference.actor} · ${reference.origin === 'accepted-suggestion' ? '已采纳建议' : '手动编码'}`, { keepNext: true }), ...quotation({ documentId: reference.documentId, start: reference.start, end: reference.end, quote: reference.text, sha256: documents.get(reference.documentId).sha256 }, documents), ...paragraphs(`归类依据　${rationale || '未记录逐条归类依据，请研究者补充。'}`));
    }
    for (const proposal of proposals) children.push(paragraph('待审建议 · 不计入正式统计', { keepNext: true }), ...quotation({ documentId: proposal.documentId, start: proposal.start, end: proposal.end, quote: proposal.text, sha256: documents.get(proposal.documentId).sha256 }, documents), ...paragraphs(`建议依据草稿　${proposal.rationale || '未记录'}`));
  }
  }
  if(concise)children.push(paragraph(`本正文为精简视图：展示至多12份资料、20个代码、4项发现、每项2条支持及1条反例、6项未决问题、3张图。实际共 ${scope.size} 份资料、${orderedCodes.length} 个代码、${run.report.findings.length} 项发现、${run.report.unresolved.length} 项未决问题；报告引文索引 CSV 保留所有发现与未决问题的引文。完整资料和编码见配套研究项目和附件。`));
  children.push(heading('工具包继续使用说明'), paragraph('使用 Cytisus 打开同目录的研究项目 cytis 文件继续核查原文、修改编码和处理未决问题。图表目录保存与本报告一致的 SVG 和 PNG 文件。项目与图表的数据指纹记录在 metadata 清单中。'), paragraph('本工具包提供研究材料和候选解释，论文论证、方法声明及最终结论由研究者决定。'));
  children.push(...evidenceAppendix(context.evidenceEntries, shown));
  return packReport(context, children);
}

function readerReportDocx(context) {
  const {run, scope, evidenceEntries} = context;
  const children = [
    paragraph(`${run.title} 研究分析报告`, {heading: HeadingLevel.TITLE}),
    ...(run.stage==='ai-draft'?[paragraph('AI 研究报告草稿 · 待核阅')]:[]),
    paragraph(`研究问题　${run.protocol.question}`),
    paragraph(`研究范围　${scope.size} 份资料 · ${methodNames[run.protocol.method] || run.protocol.method} · ${approachNames[run.protocol.approach] || run.protocol.approach}`),
    paragraph(`分析单位　${run.protocol.analysisUnit}`),
    paragraph('点击引文编号查看附录中的逐字引文与出处。引用所在的完整资料由研究者按授权提供。'),
    heading('分析概述'), ...paragraphs(run.report.overview),
    heading('实际分析方法'), ...paragraphs(run.report.methodDescription),
    ...findingsInReport(context, false),
    ...sceneComparisonsInReport(context, false),
    ...evidenceAppendix(evidenceEntries),
  ];
  return packReport(context, children);
}

function packReport({run, portable, snapshotSha256, packageScope}, children) {
  const description = packageScope==='reader' ? '研究报告与引文索引' : `项目 ${portable.project.id} 版本 ${portable.project.revision} 快照 ${snapshotSha256}`;
  const document = new Document({ creator: 'Cytisus', title: `${run.title} 研究分析报告`, description, styles: { default: { document: { run: { font, size: 21, color: '111111' }, paragraph: { spacing: { after: 120, line: 300 } } }, title: { run: { font, size: 44, bold: true, color: '204D49' }, paragraph: { spacing: { after: 240 } } }, heading1: { run: { font, size: 30, bold: true, color: '204D49' }, paragraph: { spacing: { before: 300, after: 120 }, keepNext: true } }, heading2: { run: { font, size: 25, bold: true, color: '204D49' }, paragraph: { spacing: { before: 180, after: 120 }, keepNext: true } } } }, sections: [{ footers:{default:new Footer({children:[new Paragraph({alignment:AlignmentType.RIGHT,children:[new TextRun({text:'Cytisus  ·  ',font,color:'71847F',size:18}),new TextRun({children:[PageNumber.CURRENT],font,color:'71847F',size:18})]})]})}, properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 1134, right: 1134, bottom: 1134, left: 1134 } } }, children }] });
  return Packer.toBuffer(document);
}

/** Creates an atomic, immutable folder. All three outputs share one snapshot. */
export async function exportResearchToolkit({ dataDir, portable, snapshot, run, expectedRevision, visualizations, reportStyle='concise', packageScope='research', outputDirectory }) {
  // Copy before the first await so callers cannot mutate a captured project
  // while PNG rendering or DOCX packing is in progress.
  const context = validateToolkitInput({ portable: clone(portable), snapshot: clone(snapshot), run: clone(run), expectedRevision });
  if(!['concise','full'].includes(reportStyle))fail('INVALID_TOOLKIT','reportStyle 须为 concise 或 full。');
  if(!['research','reader'].includes(packageScope))fail('INVALID_TOOLKIT','导出范围无效。');
  const reader = packageScope === 'reader';
  const spec=visualizations===undefined?[]:clone(visualizations);
  if(!Array.isArray(spec)||spec.length>5) fail('INVALID_TOOLKIT_VISUALIZATION','可选图示必须是最多 5 项的数组。');
  if(reader && spec.length)fail('INVALID_TOOLKIT_VISUALIZATION','读者复核包仅包含报告与报告引文索引，请在完整研究包中导出图示。');
  for(const item of spec) {
    if(!visualizationSchema.safeParse(item).success) fail('INVALID_TOOLKIT_VISUALIZATION','可选图示参数无效。');
    if(item.kind==='wordcloud' && item.minWordLength !== undefined && item.minWordLength < 2) fail('INVALID_TOOLKIT_VISUALIZATION','工作流词频图的最短词长必须至少为 2。');
  }
  const { scope, codes } = context;
  context.packageScope=packageScope;
  context.reportStyle=reader ? 'full' : reportStyle;
  context.evidenceEntries=indexFor(context);
  let directory;
  if(outputDirectory!==undefined){
    directory=await exportDirectory(outputDirectory);
  }else{
    if (typeof dataDir !== 'string' || !dataDir) fail('UNSAFE_TOOLKIT_DIRECTORY', '导出需要明确的数据目录。', 400);
    const rootInfo = await lstat(dataDir);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) fail('UNSAFE_TOOLKIT_DIRECTORY', '数据目录必须是普通目录。', 400);
    const root = await realpath(dataDir);
    const exports = await realDirectory(join(root, 'exports'), root);
    directory = await realDirectory(join(exports, 'toolkits'), exports);
  }
  // The built-in stop dictionary affects word results even for unchanged user
  // options; distinguish its versions while keeping non-word toolkit paths.
  const wordRules = spec.some(item => item.kind === 'wordcloud') ? {stopCategoryVersion: STOP_CATEGORY_VERSION} : null;
  const visualizationKey = wordRules ? {visualizations: spec, ...wordRules} : spec;
  const aiDraftKey=reader&&context.run.stage==='ai-draft'?'_AI草稿_'+digest(context.run.report).slice(0,20):'';
  const name = reader ? `读者复核包_${safeName(context.run.id,48)}_v${expectedRevision}${aiDraftKey}` : `论文工具包_${safeName(context.portable.project.name, 32)}_${safeName(context.run.id, 48)}_v${expectedRevision}${spec.length?`_图示${digest(visualizationKey).slice(0,16)}`:''}`;
  const target = join(directory, reader ? name : name+(reportStyle==='concise'?'_文本_精简':'_文本_完整'));
  const {exportedAt: _exportedAt,...stablePortable}=context.portable;
  const inputSha256=digest({portable:stablePortable,snapshot:context.snapshot,run:context.run,reportStyle:context.reportStyle,...(reader?{packageScope}:{}),...(spec.length?{visualizations:spec}:{}),...(wordRules??{})});
  const manifestName = join('.metadata','manifest.json');
  const outputFor = (files, replayed) => ({
    path:target,
    files:files.filter(file=>!reader||file.name!==manifestName).map(file=>({...file,path:join(target,file.name)})),
    projectId:context.portable.project.id,
    revision:expectedRevision,
    snapshotSha256:context.snapshotSha256,
    runId:context.run.id,
    ...(reader?{packageScope}:{}),
    ...(replayed?{replayed:true}:{}),
  });
  try {
    const targetInfo=await lstat(target);
    if(targetInfo.isSymbolicLink()||!targetInfo.isDirectory())fail('UNSAFE_TOOLKIT_DIRECTORY','已有工具包路径不是安全目录。');
    const actual=await filesBelow(target),manifestPath=join(target,manifestName);
    const existing=JSON.parse(await readFile(manifestPath,'utf8'));
    if(existing.inputSha256!==inputSha256||existing.snapshotSha256!==context.snapshotSha256||!same(existing.files,actual.filter(f=>f.name!==manifestName)))fail('TOOLKIT_INTEGRITY_FAILURE','已有工具包与此次输入或文件校验不一致；未覆盖。',409);
    return outputFor(actual, true);
  } catch(error){if(error.code!=='ENOENT')throw error;}
  const stage = join(directory, `.tmp-${randomUUID()}`);
  await mkdir(stage, { mode: 0o700 });
  let lock, lockToken;
  try {
    // Exclusive reservation prevents two exports from racing to overwrite an
    // existing target. A failed export removes its reservation and stage.
    lock = join(directory, `.${digest(name)}.lock`);
    lockToken = await acquireExportLock(lock, stage, directory, outputDirectory===undefined);
    await mkdir(join(stage, '.metadata'), { mode: 0o700 });
    const csv=rows=>'\ufeff'+rows.map(r=>r.map(v=>'"'+String(v??'').replace(/^(?:\s*[=+\-@]|[\t\r\n])/u,m=>"'"+m).replaceAll('"','""')+'"').join(',')).join('\r\n');
    await write(join(stage, '报告引文索引.csv'), csv([
      ['引文编号','资料编号','资料名','位置（按提取正文换行）','起点（UTF-16）','终点（不含）','逐字引文','正文版本 SHA-256','关联发现与用途'],
      ...[...context.evidenceEntries.values()].map(({id,sourceLabel,sourceName,location,citation,uses})=>[
        id,sourceLabel,sourceName,location,citation.start,citation.end,citation.quote,citation.sha256,uses.map(use=>`${use.title}（${use.role}）`).join('、'),
      ]),
    ]));
    let manifest;
    if (reader) {
      await write(join(stage, '研究分析报告.docx'), await readerReportDocx(context));
      manifest = {format:'cytisus-research-toolkit',schemaVersion:1,packageScope,inputSha256,snapshotSha256:context.snapshotSha256,files:await filesBelow(stage)};
    } else {
      const analysis = [], codeIds = [...codes.keys()].sort(cmp);
      // The existing engine bounds query codes and matrix cells. Batch all
      // codes rather than silently omitting large project codebooks.
      const sourceIds = [...scope].sort(cmp);
      const maximum = Math.max(1, Math.min(200, Math.floor(240000 / (context.snapshot.sources.length + (context.snapshot.cases?.length ?? 0) + 200))));
      for (let at = 0; at < codeIds.length; at += maximum) analysis.push(analyzeSnapshot(context.snapshot, { sourceIds, codeIds: codeIds.slice(at, at + maximum), scope: 'direct' }));
      if (!codeIds.length) analysis.push(analyzeSnapshot(context.snapshot, { sourceIds, codeIds: [], scope: 'direct' }));
      const charts = [];
      if (codeIds.length) {
        const ranking = analysis.flatMap(a => a.codeStats).sort((a, b) => b.selected.sourceCount - a.selected.sourceCount || cmp(a.codeId, b.codeId));
        const barCodes = ranking.slice(0, 12).map(c => c.codeId);
        const bar = analyzeSnapshot(context.snapshot, { sourceIds, codeIds: barCodes, scope: 'direct' });
        const heatSources = sourceIds.slice(0, 12), heatCodes = barCodes.slice(0, 8);
        const heat = analyzeSnapshot(context.snapshot, { sourceIds: heatSources, codeIds: heatCodes, scope: 'direct' });
        charts.push({ base: '图01_编码资料分布', title: '图 01 编码资料分布', description: `直接编码的去重资料数。显示 ${barCodes.length} 个编码，共 ${codeIds.length} 个编码；优先展示资料数最多的编码。完整统计保存在 metadata 分析记录中。`, svg: renderBarChart(bar, { metric: 'sourceCount', title: '编码资料分布' }), querySha256: bar.manifest.querySha256 }, { base: '图02_资料编码矩阵', title: '图 02 资料编码矩阵', description: `直接引用条数。显示 ${heatSources.length} 份资料、${heatCodes.length} 个编码；研究范围共 ${sourceIds.length} 份资料、${codeIds.length} 个编码。资料按稳定 ID 排列，未显示部分仍保留在完整统计中。`, svg: renderHeatmap(heat, { table: 'sourceCode', metric: 'referenceCount', title: '资料编码矩阵' }), querySha256: heat.manifest.querySha256 });
        for (let i = 0; i < charts.length; i++) { charts[i].svg = readableChart(charts[i].svg, i === 0 ? bar : heat, context, i === 0 ? 'bar' : 'matrix'); charts[i].png = chartPng(charts[i].svg); }
      }
      const extra=spec.map((item,index)=>extraVisualization(context,item,index));
      charts.push(...extra.map(item=>item.chart));
      await mkdir(join(stage, '图表'), { mode: 0o700 });
      for (const chart of charts) { await write(join(stage, '图表', chart.base + '.svg'), chart.svg); await write(join(stage, '图表', chart.base + '.png'), chart.png); }
      await write(join(stage,'编码本.csv'),csv([['编码ID','名称','定义','上级ID'],...(context.layer??context.portable).codes.map(c=>[c.id,c.name,c.description,c.parentId])]));
      await write(join(stage,'编码证据表.csv'),csv([['状态','编码ID','资料','起点','终点','原文','依据'],...(context.layer??context.portable).codings.filter(c=>scope.has(c.documentId)).map(c=>['正式',c.codeId,context.documents.get(c.documentId).name,c.start,c.end,c.text,context.codingRationale(c)]),...(context.layer??context.portable).suggestions.filter(c=>c.status==='pending'&&scope.has(c.documentId)).map(c=>['待审',c.codeId,context.documents.get(c.documentId).name,c.start,c.end,c.text,c.rationale])]));
      await write(join(stage, '研究项目.cytis'), JSON.stringify(context.portable));
      await write(join(stage, '.metadata', 'analysis.json'), JSON.stringify(analysis));
      await write(join(stage, '.metadata', 'research-run.json'), JSON.stringify(context.run));
      if(context.selectedComparisons.length)await write(join(stage,'.metadata','scene-comparisons.json'),JSON.stringify(context.selectedComparisons));
      if(extra.length) await write(join(stage, '.metadata', 'visualizations.json'), JSON.stringify(extra.map(item=>item.metadata)));
      await write(join(stage, '研究分析报告.docx'), await reportDocx(context, analysis, charts));
      const files = await filesBelow(stage);
      manifest = { format: 'cytisus-research-toolkit', schemaVersion: 1, reportStyle, projectId: context.portable.project.id, revision: expectedRevision, runId: context.run.id, inputSha256,snapshotSha256: context.snapshotSha256, portableSha256: digest(JSON.stringify(context.portable)), sourceIds, formalCodingCount: (context.layer??context.portable).codings.filter(c => scope.has(c.documentId)).length, pendingSuggestionCount: (context.layer??context.portable).suggestions.filter(s => s.status === 'pending' && scope.has(s.documentId)).length, interpretations: 'research-draft-requires-researcher-review', statistics: 'formal-codings-only-direct-scope', analysisResultSha256: analysis.map(a => a.manifest.resultSha256), charts: charts.map(c => ({ name: c.base, querySha256: c.querySha256 })), files };
      const projectAgain = JSON.parse(await readFile(join(stage, '研究项目.cytis'), 'utf8'));
      if (!same(projectAgain, context.portable)) fail('TOOLKIT_INTEGRITY_FAILURE', '项目文件写入校验失败。');
    }
    await write(join(stage, manifestName), JSON.stringify(manifest, null, 2));
    const finalFiles = await filesBelow(stage);
    // Re-check ancestors immediately before publishing and refuse an existing
    // target. rename publishes the complete folder as one operation.
    if ((await lstat(directory)).isSymbolicLink() || await realpath(directory) !== directory) fail('UNSAFE_TOOLKIT_DIRECTORY', '导出目录在生成期间发生变化。');
    try { await lstat(target); fail('TOOLKIT_ALREADY_EXISTS', '目标已存在，未覆盖。', 409); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await rename(stage, target);
    return outputFor(finalFiles, false);
  } finally {
    await rm(stage, { recursive: true, force: true });
    if (lockToken) {
      // Never remove another process's reservation if a lock was replaced.
      try { if (JSON.parse(await readFile(lock, 'utf8')).token === lockToken) await rm(lock, { force: true }); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
}
