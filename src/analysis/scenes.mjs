import {createHash} from 'node:crypto';
import {normalizeSnapshot, unionIntervals} from './index.mjs';
import {turns} from '../shared/transcript-turns.mjs';

export const SCENE_ANALYSIS_VERSION = '1.0.0';

const MAX_COLUMNS = 50;
const MAX_CELLS = 5000;
const MAX_WORK = 2_000_000;
const MAX_QUOTE = 8000;
const MAX_PAGE_UNITS = 160_000;
const compare = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const byId = (left, right) => compare(left.id, right.id);
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), {code, status}); };
const canonical = value => JSON.stringify(value, (_key, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort(compare).map(key => [key, item[key]]))
    : item);
const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
const indexBy = (items, key) => Map.groupBy(items, item => item[key]);

function intersect(left, right) {
  const start = Math.max(left.start, right.start);
  const end = Math.min(left.end, right.end);
  return start < end ? {start, end} : null;
}

function readSnapshot(raw) {
  const snapshot = normalizeSnapshot(raw);
  const roles = new Map(raw.sources.map(source => [source.id, source.role]));
  snapshot.sources = snapshot.sources.map(source => ({...source, role: roles.get(source.id) ?? null}));
  const scenes = [...(raw.scenes ?? [])].sort(byId);
  const sceneComparisons = [...(raw.sceneComparisons ?? [])].sort(byId);
  const {version: _version, ...project} = snapshot.project;
  const sources = new Map(snapshot.sources.map(source => [source.id, source]));
  const sourceVersions = snapshot.sources.map(({text: _text, ...source}) => source);
  // Source digests already validate the full text and revisions may change for unrelated work.
  const snapshotSha256 = digest({...snapshot, sources: sourceVersions, project, scenes, sceneComparisons});
  return {...snapshot, sources, scenes, sceneComparisons, snapshotSha256};
}

function exactSource(sources, anchor) {
  const source = anchor && sources.get(anchor.documentId);
  return source && source.sha256 === anchor.sha256 && Number.isSafeInteger(anchor.start) &&
    Number.isSafeInteger(anchor.end) && anchor.start >= 0 &&
    anchor.end > anchor.start && anchor.end <= source.length &&
    (!Object.hasOwn(anchor, 'quote') || anchor.quote === source.text.slice(anchor.start, anchor.end))
    ? source
    : null;
}

const textPreview = (value, max = MAX_QUOTE) => typeof value !== 'string' || value.length <= max
  ? value
  : value.slice(0, /[\uD800-\uDBFF]/u.test(value[max - 1]) ? max - 1 : max);

function boundedCitation(anchor) {
  if (!anchor || !anchor.quote || anchor.quote.length <= MAX_QUOTE) return anchor;
  const {quote, ...range} = anchor;
  return {...range, excerpt: textPreview(quote), truncated: true};
}

function citation(source, range) {
  const value = {documentId: source.id, start: range.start, end: range.end, sha256: source.sha256,
    quote: source.text.slice(range.start, range.end)};
  return boundedCitation(value);
}

function page(items, offset = 0, limit = 25, transform = item => item) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
    fail('INVALID_PAGE', '分页使用非负偏移，每页最多 50 条。');
  }
  const result = [];
  let units = 0;
  for (let index = offset; index < Math.min(items.length, offset + limit); index += 1) {
    const item = transform(items[index]);
    const size = JSON.stringify(item).length;
    if (result.length && units + size > MAX_PAGE_UNITS) break;
    result.push(item);
    units += size;
  }
  const nextOffset = offset + result.length < items.length ? offset + result.length : null;
  return {items: result, total: items.length, offset, limit, nextOffset, hasMore: nextOffset !== null};
}

function assertSnapshot(snapshot, expected) {
  if (expected != null && snapshot.snapshotSha256 !== expected) {
    fail('STALE_SCENE_QUERY', '场景资料或研究记录已变更，请重新运行查询。', 409);
  }
}

function sceneSummary(scene) {
  const {notes = [], ...summary} = scene;
  return {...summary, anchor: boundedCitation(scene.anchor), noteCount: notes.length};
}

function sceneMatches(scene, {sourceIds, sceneIds, conditionName, conditionValue, status}) {
  return (!sourceIds || sourceIds.has(scene.anchor.documentId)) && (!sceneIds || sceneIds.has(scene.id)) &&
    (!status || scene.status === status) &&
    (conditionValue === undefined || conditionsFor(scene, conditionName).includes(conditionValue));
}

function conditionsFor(scene, name) {
  if (!name) return [null];
  const values = [...new Set((scene.conditions ?? []).filter(item => item.name === name).map(item => item.value))];
  return values.length ? values : [null];
}

function selectedScenes(snapshot, {sourceIds, sceneIds, conditionName, conditionValue, status} = {}) {
  const filters = {
    sourceIds: sourceIds && new Set(sourceIds),
    sceneIds: sceneIds && new Set(sceneIds),
    conditionName, conditionValue, status,
  };
  return snapshot.scenes.filter(scene => sceneMatches(scene, filters));
}

export function listScenes(raw, args = {}) {
  const snapshot = readSnapshot(raw);
  assertSnapshot(snapshot, args.snapshotSha256);
  return {...page(selectedScenes(snapshot, args), args.offset, args.limit, sceneSummary),
    snapshotSha256: snapshot.snapshotSha256};
}

function contextTurns(source, anchor, neighbours) {
  const before = [], current = [], after = [];
  for (const turn of turns(source.text)) {
    if (turn.end <= anchor.start) {
      if (neighbours) {
        before.push(turn);
        if (before.length > neighbours) before.shift();
      }
    } else if (turn.start >= anchor.end) {
      if (after.length === neighbours) break;
      after.push(turn);
    } else current.push(turn);
  }
  return [...before.map(turn => ({position: 'before', turn})),
    ...current.map(turn => ({position: 'inside', turn})),
    ...after.map(turn => ({position: 'after', turn}))];
}

function boundedNote(note) {
  return {...note, ...(note.anchor ? {anchor: boundedCitation(note.anchor)} : {}),
    ...(note.memoText !== undefined ? {memoText: textPreview(note.memoText), memoTextTruncated: note.memoText.length > MAX_QUOTE} : {})};
}

function boundedComparison(comparison) {
  return {...comparison, left: boundedCitation(comparison.left), right: boundedCitation(comparison.right)};
}

export function readSceneContext(raw, {sceneId, contextTurns: neighbours = 2, offset, limit, snapshotSha256} = {}) {
  const snapshot = readSnapshot(raw);
  assertSnapshot(snapshot, snapshotSha256);
  if (!Number.isInteger(neighbours) || neighbours < 0 || neighbours > 10) {
    fail('INVALID_SCENE_QUERY', '相邻发言数须在 0 到 10 之间。');
  }
  const scene = snapshot.scenes.find(item => item.id === sceneId);
  if (!scene) fail('SCENE_NOT_FOUND', '没有找到该场景。', 404);
  const source = exactSource(snapshot.sources, scene.anchor);
  const items = [
    ...(scene.notes ?? []).map(note => ({kind: 'note', note})),
    ...snapshot.sceneComparisons.filter(item => item.sceneIds?.includes(scene.id)).map(comparison => ({kind: 'comparison', comparison})),
    ...(source ? contextTurns(source, scene.anchor, neighbours).map(turn => ({kind: 'turn', ...turn})) : []),
  ];
  const paginated = page(items, offset, limit, item => {
    if (item.kind === 'note') return {kind: 'note', note: boundedNote(item.note)};
    if (item.kind === 'comparison') return {kind: 'comparison', comparison: boundedComparison(item.comparison)};
    const {turn, position} = item;
    return {kind: 'turn', position, label: turn.label, start: turn.start, end: turn.end,
      firstLine: turn.firstLine, lastLine: turn.lastLine, citation: citation(source, turn)};
  });
  return {...paginated, scene: sceneSummary(scene), anchorCurrent: !!source, snapshotSha256: snapshot.snapshotSha256};
}

function optionalIds(ids, known, field) {
  if (ids == null) return null;
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !known.has(id))) {
    fail('INVALID_SCENE_QUERY', field + ' 包含未知或不可见的 ID。');
  }
  return [...new Set(ids)].sort(compare);
}

function optionsFor(snapshot, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    fail('INVALID_SCENE_QUERY', '场景查询参数必须是对象。');
  }
  const metric = args.metric ?? 'scenes';
  const scope = args.scope ?? 'configured';
  const sourceRole = args.sourceRole ?? 'transcript';
  if (args.mode !== undefined && args.mode !== 'condition') {
    fail('INVALID_SCENE_QUERY', '场景矩阵仅保留场景条件行，不再支持发言人或案例属性维度。');
  }
  if (args.attribute !== undefined) {
    fail('INVALID_SCENE_QUERY', '场景矩阵不再支持案例属性维度。');
  }
  if (args.caseIds !== undefined) {
    fail('INVALID_SCENE_QUERY', '场景矩阵不再按案例或发言人筛选；请使用 sourceIds 或 sceneIds。');
  }
  if (!['scenes', 'references'].includes(metric) ||
      !['configured', 'direct', 'aggregate'].includes(scope) ||
      !['transcript', 'field-note', 'all'].includes(sourceRole)) {
    fail('INVALID_SCENE_QUERY', '场景矩阵统计单位、材料类型或编码层级无效。');
  }
  const codeIds = optionalIds(args.codeIds, new Set(snapshot.codes.map(code => code.id)), 'codeIds') ?? snapshot.codes.map(code => code.id);
  if (codeIds.length > MAX_COLUMNS) fail('SCENE_ANALYSIS_LIMIT', '单次场景矩阵最多 50 个编码，请选择范围。', 422);
  const sceneIds = optionalIds(args.sceneIds, new Set(snapshot.scenes.map(scene => scene.id)), 'sceneIds');
  const sourceIds = optionalIds(args.sourceIds, snapshot.sources, 'sourceIds');
  const conditionName = args.conditionName ?? [...new Set(selectedScenes(snapshot, {sourceIds, sceneIds})
    .filter(scene => scene.status === 'confirmed')
    .flatMap(scene => (scene.conditions ?? []).map(item => item.name)))].sort(compare)[0] ?? null;
  return {metric, scope, sourceRole, codeIds,
    ...(sourceIds ? {sourceIds} : {}), ...(sceneIds ? {sceneIds} : {}),
    ...(conditionName ? {conditionName} : {}),
    ...(args.conditionValue === undefined ? {} : {conditionValue: args.conditionValue})};
}

function rowFor(value, label) {
  return {id: digest(['condition', value]), value, label};
}

function rangeBatches(snapshot, scene, query) {
  const source = exactSource(snapshot.sources, scene.anchor);
  if (!source || scene.status !== 'confirmed') return [];
  const batches = [];
  if (query.sourceRole !== 'field-note' && source.role !== 'field-note' && source.role !== 'other') {
    batches.push({source, intervals: [scene.anchor], role: 'transcript'});
  }
  if (query.sourceRole !== 'transcript') {
    const notes = (scene.notes ?? []).filter(note => !note.stale &&
      note.target === 'interview' && ['segment', 'background'].includes(note.scope) &&
      ['observation', 'reported'].includes(note.kind) && note.origin !== 'derived' &&
      note.anchor && note.anchor.documentId !== source.id && exactSource(snapshot.sources, note.anchor));
    for (const [documentId, group] of Map.groupBy(notes, note => note.anchor.documentId)) {
      const document = snapshot.sources.get(documentId);
      if (document.role === 'transcript') continue;
      batches.push({source: document, intervals: unionIntervals(group.map(note => note.anchor)), role: 'field-note'});
    }
  }
  return batches;
}

function codeMembership(codes, queriedCodeIds, scope) {
  const children = indexBy(codes, 'parentId');
  const selected = new Set(queriedCodeIds);
  const membership = new Map(codes.map(code => [code.id, new Set()]));
  for (const code of codes) {
    if (!selected.has(code.id)) continue;
    const descendants = [code.id];
    while (descendants.length) {
      const id = descendants.pop();
      membership.get(id).add(code.id);
      if (scope === 'aggregate' || scope === 'configured' && code.aggregate) {
        for (const child of children.get(id) ?? []) descendants.push(child.id);
      }
    }
  }
  return membership;
}

function candidates(snapshot, query, scenes, track) {
  const rows = new Map();
  const rowForCondition = value => rowFor(value, value ?? (query.conditionName ? '条件未记录' : '全部场景'));
  const remember = (row, entry) => {
    if (!rows.has(row.id)) rows.set(row.id, {row, entries: []});
    if (entry) {
      track();
      rows.get(row.id).entries.push(entry);
    }
  };
  for (const scene of scenes) {
    const conditionRows = conditionsFor(scene, query.conditionName).filter(value =>
      query.conditionValue === undefined || value === query.conditionValue).map(rowForCondition);
    for (const row of conditionRows) remember(row);
    for (const batch of rangeBatches(snapshot, scene, query)) {
      const {source, role, intervals} = batch;
      for (const interval of intervals) {
        track();
        for (const row of conditionRows) {
          remember(row, {scene, source, role, range: interval});
        }
      }
    }
  }
  return [...rows.values()].sort((a, b) => Number(a.row.value === null) - Number(b.row.value === null) ||
    compare(String(a.row.label), String(b.row.label)) || compare(a.row.id, b.row.id));
}

const cellAccumulator = () => ({scenes: new Set(), references: new Set(),
  transcript: new Set(), fieldNote: new Set()});

function includeMatch(cell, candidate, reference) {
  cell.scenes.add(candidate.scene.id);
  cell.references.add(reference.id);
  cell[candidate.role === 'transcript' ? 'transcript' : 'fieldNote'].add(reference.id);
}

function extractMatches(entries, referencesBySource, membership, cells, codeId, track) {
  const evidence = new Map();
  for (const candidate of entries) {
    const {scene, source, role, range} = candidate;
    const references = referencesBySource.get(source.id) ?? [];
    track(references.length);
    for (const reference of references) {
      if (reference.start >= range.end) break;
      const match = intersect(range, reference);
      if (!match) continue;
      for (const id of membership.get(reference.codeId)) {
        if (codeId != null && id !== codeId) continue;
        track();
        includeMatch(cells.get(id), candidate, reference);
        if (codeId == null) continue;
        const key = JSON.stringify([scene.id, reference.id]);
        if (!evidence.has(key)) evidence.set(key, {scene, reference, source, role, matches: []});
        const found = evidence.get(key);
        found.matches.push(match);
      }
    }
  }
  return evidence;
}

function measure(cell, row, codeId, metric, eligibleScenes) {
  const counts = {scenes: cell.scenes.size, references: cell.references.size};
  const denominator = metric === 'scenes' ? eligibleScenes.size : null;
  const hasMaterial = eligibleScenes.size > 0;
  return {rowId: row.id, codeId, value: hasMaterial ? counts[metric] : null, denominator,
    status: hasMaterial ? counts[metric] > 0 ? 'match' : 'zero' : 'no-material',
    sceneCount: counts.scenes, referenceCount: counts.references, eligibleSceneCount: eligibleScenes.size,
    transcriptReferenceCount: cell.transcript.size, fieldNoteReferenceCount: cell.fieldNote.size};
}

function prepare(raw, args) {
  const snapshot = readSnapshot(raw);
  const query = optionsFor(snapshot, args);
  const querySha256 = digest({version: SCENE_ANALYSIS_VERSION, query});
  const scenes = selectedScenes(snapshot, query);
  const excluded = {
    draft: scenes.filter(scene => scene.status === 'draft').length,
    stale: scenes.filter(scene => scene.status === 'stale' ||
      scene.status === 'confirmed' && !exactSource(snapshot.sources, scene.anchor)).length,
    unknownCondition: query.conditionName ? scenes.filter(scene => scene.status === 'confirmed' &&
      conditionsFor(scene, query.conditionName).includes(null)).length : 0,
  };
  const current = scenes.filter(scene => scene.status === 'confirmed' && exactSource(snapshot.sources, scene.anchor));
  let work = 0;
  const track = (count = 1) => {
    work += count;
    if (work > MAX_WORK) fail('SCENE_ANALYSIS_LIMIT', '场景查询范围过大，请减少资料、场景或编码。', 422);
  };
  const groups = candidates(snapshot, query, current, track);
  if (groups.length > MAX_CELLS || groups.length * query.codeIds.length > MAX_CELLS) {
    fail('SCENE_ANALYSIS_LIMIT', '场景矩阵超过 5,000 格，请缩小范围。', 422);
  }
  const membership = codeMembership(snapshot.codes, query.codeIds, query.scope);
  const referencesBySource = indexBy(snapshot.references.filter(ref => membership.get(ref.codeId).size), 'sourceId');
  for (const refs of referencesBySource.values()) refs.sort((a, b) => a.start - b.start || byId(a, b));
  return {snapshot, query, querySha256, excluded, groups, membership, referencesBySource, track};
}

function computeGroup(group, codeIds, prepared, detailCodeId = null) {
  const {query, membership, referencesBySource, track} = prepared;
  const eligibleScenes = new Set(group.entries.map(item => item.scene.id));
  const cells = new Map(codeIds.map(id => [id, cellAccumulator()]));
  const matches = extractMatches(group.entries, referencesBySource, membership, cells, detailCodeId, track);
  return {counts: [...cells].map(([id, cell]) => measure(cell, group.row, id, query.metric, eligibleScenes)), matches};
}

export function querySceneMatrix(raw, args = {}) {
  const prepared = prepare(raw, args);
  const {snapshot, query, querySha256, groups, excluded} = prepared;
  const columns = snapshot.codes.filter(code => query.codeIds.includes(code.id)).map(code => ({id: code.id, label: code.name}));
  const rows = groups.map(group => group.row);
  const cells = groups.map(group => computeGroup(group, query.codeIds, prepared).counts);
  const resultSha256 = digest({snapshotSha256: snapshot.snapshotSha256, querySha256, rows, columns, cells, excluded});
  return {analysisVersion: SCENE_ANALYSIS_VERSION, snapshotSha256: snapshot.snapshotSha256, querySha256,
    resultSha256, query, rows, columns, cells, excluded};
}

export function readSceneCell(raw, {query, rowId, codeId, snapshotSha256, querySha256, offset, limit} = {}) {
  if (!snapshotSha256 || !querySha256 || !query || typeof rowId !== 'string' || typeof codeId !== 'string') {
    fail('INVALID_SCENE_QUERY', '请提供矩阵格标识、查询及两个指纹。');
  }
  const prepared = prepare(raw, query);
  const {snapshot} = prepared;
  assertSnapshot(snapshot, snapshotSha256);
  if (prepared.querySha256 !== querySha256) fail('STALE_SCENE_QUERY', '查询条件与矩阵指纹不符，请重新运行查询。', 409);
  const group = prepared.groups.find(item => item.row.id === rowId);
  if (!group || !prepared.query.codeIds.includes(codeId)) fail('SCENE_CELL_NOT_FOUND', '矩阵没有这个单元格。', 404);
  const {counts, matches} = computeGroup(group, [codeId], prepared, codeId);
  const ordered = [...matches.values()].sort((a, b) => byId(a.scene, b.scene) ||
    byId(a.source, b.source) || a.reference.start - b.reference.start || byId(a.reference, b.reference));
  const fragments = ordered.flatMap(hit => unionIntervals(hit.matches).map(match => ({hit, match})));
  const paginated = page(fragments, offset, limit, ({hit, match}) => {
    const {scene, source, reference, role} = hit;
    return {kind: 'match', sceneId: scene.id, sceneTitle: scene.title,
      referenceId: reference.id, codeId: reference.codeId, role, citation: citation(source, match),
      originalRange: {documentId: source.id, start: reference.start, end: reference.end, sha256: source.sha256},
      noteCount: scene.notes?.length ?? 0};
  });
  return {...paginated, cell: counts[0], snapshotSha256, querySha256};
}

const csvSafe = value => '"' + String(value ?? '')
  .replace(/^(?:\s*[=+\-@]|[\t\r\n])/u, match => "'" + match).replaceAll('"', '""') + '"';

export function sceneMatrixCSV(matrix) {
  const shape = ['analysisVersion', 'snapshotSha256', 'querySha256', 'resultSha256', 'sourceRole', 'metric',
    'rowId', 'rowLabel', 'codeId', 'codeLabel', 'value', 'denominator', 'status', 'sceneCount',
    'referenceCount', 'eligibleSceneCount', 'transcriptReferenceCount', 'fieldNoteReferenceCount'];
  const rows = [shape];
  for (const [rowIndex, row] of matrix.rows.entries()) {
    for (const [columnIndex, column] of matrix.columns.entries()) {
      const cell = matrix.cells[rowIndex][columnIndex];
      const record = {...matrix, ...matrix.query, ...cell, rowLabel: row.label, codeLabel: column.label};
      rows.push(shape.map(key => record[key]));
    }
  }
  return '\ufeff' + rows.map(row => row.map(csvSafe).join(',')).join('\r\n') + '\r\n';
}
