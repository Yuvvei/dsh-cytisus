import { createHash } from 'node:crypto';

export const ANALYSIS_VERSION = '1.0.0';
const LIMITS = Object.freeze({ sources: 5000, codes: 10000, references: 200000, cases: 10000, caseLinks: 200000, textUnits: 50_000_000, cells: 250000, resultMatches: 10000, queryCodes: 200, outputCitations: 1000000 });
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const sorted = (items) => [...items].sort((a, b) => cmp(a.id, b.id));
const canonical = (value) => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort(cmp).map((key) => [key, item[key]])) : item);
const digest = (value) => createHash('sha256').update(typeof value === 'string' ? value : canonical(value), 'utf8').digest('hex');
const id = (value, label) => { if (typeof value !== 'string' || !value || value.length > 500 || value.includes('\0')) fail('INVALID_SNAPSHOT', `${label} 必须是非空的稳定 ID。`); return value; };
const label = (value, fallback) => { if (value === undefined) return fallback; if (typeof value !== 'string' || value.length > 10000) fail('INVALID_SNAPSHOT', '名称必须是文本。'); return value; };
const version = (value, field) => { if (!((typeof value === 'string' && value.length > 0 && value.length <= 500) || (Number.isSafeInteger(value) && value >= 0))) fail('INVALID_SNAPSHOT', `${field} 缺少稳定版本或内容指纹。`); return value; };
function list(value, field) { if (!Array.isArray(value) || value.length > LIMITS[field]) fail('INVALID_SNAPSHOT', `${field} 必须是数组且不超过 ${LIMITS[field]} 条。`); return value; }
function unique(items, field) { const map = new Map(); for (const item of items) { if (map.has(item.id)) fail('INVALID_SNAPSHOT', `${field} 中 ID 重复：${item.id}`); map.set(item.id, item); } return map; }
function boundary(text, offset) { return !(offset > 0 && offset < text.length && /[\uD800-\uDBFF]/.test(text[offset - 1]) && /[\uDC00-\uDFFF]/.test(text[offset])); }
function range(source, start, end) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end || end > source.text.length || !boundary(source.text, start) || !boundary(source.text, end)) fail('INVALID_RANGE', `资料 ${source.id} 的范围必须是有效 UTF-16 半开区间，不得拆开代理对。`);
}

/** Accepts only an explicit immutable text snapshot; never invents a live project. */
export function normalizeSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('SNAPSHOT_REQUIRED', '分析需要从真实项目适配器取得快照；当前没有可分析快照。合成数据只能用于测试。');
  if (raw.schemaVersion !== 1 || raw.coordinateSystem?.unit !== 'utf16-code-unit' || raw.coordinateSystem?.interval !== 'half-open') fail('UNSUPPORTED_COORDINATES', '仅支持 schemaVersion 1、明确验证过的 UTF-16 半开坐标快照。');
  if (!raw.project || typeof raw.project !== 'object') fail('INVALID_SNAPSHOT', '快照缺少项目身份。');
  const project = { id: id(raw.project.id, '项目'), name: label(raw.project.name, raw.project.id), version: version(raw.project.version, '项目') };
  let textUnits = 0;
  const sources = sorted(list(raw.sources, 'sources').map((source) => {
    if (!source || typeof source !== 'object' || typeof source.text !== 'string' || source.text.includes('\0') || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(source.text)) fail('INVALID_SNAPSHOT', '资料正文必须是合法 Unicode 文本。');
    textUnits += source.text.length;
    if (textUnits > LIMITS.textUnits) fail('ANALYSIS_LIMIT', `总正文超过 ${LIMITS.textUnits} UTF-16 单元，请缩小快照。`);
    const sourceId = id(source.id, '资料');
    const sha256 = digest(source.text);
    if (source.sha256 !== undefined && source.sha256 !== sha256) fail('STALE_SNAPSHOT', `资料 ${sourceId} 的 SHA-256 与正文不一致。`);
    return { id: sourceId, name: label(source.name, sourceId), text: source.text, version: version(source.version, `资料 ${sourceId}`), sha256, length: source.text.length };
  }));
  const sourceMap = unique(sources, 'sources');
  const codes = sorted(list(raw.codes, 'codes').map((code) => {
    if (!code || typeof code !== 'object') fail('INVALID_SNAPSHOT', '编码结构无效。');
    const codeId = id(code.id, '编码');
    if (code.aggregate !== undefined && typeof code.aggregate !== 'boolean') fail('INVALID_SNAPSHOT', 'aggregate 必须是布尔值。');
    return { id: codeId, name: label(code.name, codeId), parentId: code.parentId == null ? null : id(code.parentId, '父编码'), aggregate: code.aggregate ?? false };
  }));
  const codeMap = unique(codes, 'codes');
  const verified = new Set();
  for (const code of codes) {
    const seen = new Set(); let current = code;
    while (current && !verified.has(current.id)) {
      if (seen.has(current.id)) fail('INVALID_SNAPSHOT', '编码层级存在循环。');
      seen.add(current.id);
      if (current.parentId && !codeMap.has(current.parentId)) fail('INVALID_SNAPSHOT', `编码 ${current.id} 的父编码不存在。`);
      current = current.parentId ? codeMap.get(current.parentId) : null;
    }
    for (const key of seen) verified.add(key);
  }
  const references = sorted(list(raw.references, 'references').map((reference) => {
    if (!reference || typeof reference !== 'object') fail('INVALID_SNAPSHOT', '引用结构无效。');
    const source = sourceMap.get(reference.sourceId);
    if (!source || !codeMap.has(reference.codeId)) fail('INVALID_SNAPSHOT', '引用关联的资料或编码不存在。');
    range(source, reference.start, reference.end);
    if (reference.sourceVersion !== undefined && reference.sourceVersion !== source.version) fail('STALE_SNAPSHOT', `引用 ${reference.id} 的资料版本不匹配。`);
    if (reference.quote !== undefined && reference.quote !== source.text.slice(reference.start, reference.end)) fail('STALE_SNAPSHOT', `引用 ${reference.id} 的 quote 与原文不一致。`);
    return { id: id(reference.id, '引用'), sourceId: source.id, codeId: reference.codeId, start: reference.start, end: reference.end, actor: label(reference.actor, 'unknown'), sourceVersion: source.version };
  }));
  unique(references, 'references');
  let caseLinks = 0;
  const cases = sorted(list(raw.cases ?? [], 'cases').map((item) => {
    if (!item || typeof item !== 'object' || !Array.isArray(item.sourceIds)) fail('INVALID_SNAPSHOT', '案例必须显式提供 sourceIds 关联；分析不会从名称推断案例。');
    const caseId = id(item.id, '案例');
    const sourceIds = [...new Set(item.sourceIds.map((key) => id(key, '案例关联资料')))].sort(cmp);
    caseLinks += sourceIds.length;
    if (caseLinks > LIMITS.caseLinks) fail('ANALYSIS_LIMIT', '案例与资料关联超过 200000 条，请缩小快照。');
    if (sourceIds.some((key) => !sourceMap.has(key))) fail('INVALID_SNAPSHOT', `案例 ${caseId} 关联的资料不存在。`);
    const attributes = item.attributes ?? {};
    if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) fail('INVALID_SNAPSHOT', '案例属性必须是对象。');
    for (const value of Object.values(attributes)) if (!(value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)))) fail('INVALID_SNAPSHOT', '案例属性只支持标量或 null；多值需由适配器显式建模。');
    return { id: caseId, name: label(item.name, caseId), attributes: Object.fromEntries(Object.keys(attributes).sort(cmp).map((key) => [key, attributes[key]])), sourceIds };
  }));
  unique(cases, 'cases');
  const origin = { kind: ['external', 'independent', 'synthetic'].includes(raw.origin?.kind) ? raw.origin.kind : 'unknown', adapter: label(raw.origin?.adapter, 'unspecified') };
  // Legacy snapshots may still carry a caseReferences field; speaker attribution was removed
  // from the product, so it is ignored (never validated or returned) while cases keep their
  // whole-source links for case-level analysis.
  return { schemaVersion: 1, project, coordinateSystem: { unit: 'utf16-code-unit', interval: 'half-open' }, origin, sources, codes, references, cases };
}

/** Union removes duplicated/overlapping units; adjacent ranges may be merged. */
export function unionIntervals(intervals) {
  const ordered = intervals.map((item) => ({ start: item.start, end: item.end })).sort((a, b) => a.start - b.start || a.end - b.end);
  const result = [];
  for (const interval of ordered) {
    if (!Number.isSafeInteger(interval.start) || !Number.isSafeInteger(interval.end) || interval.start < 0 || interval.start >= interval.end) fail('INVALID_RANGE', '区间并集需要非空、非负整数半开区间。');
    const last = result.at(-1);
    if (last && interval.start <= last.end) last.end = Math.max(last.end, interval.end);
    else result.push(interval);
  }
  return result;
}
const coveredLength = (intervals) => unionIntervals(intervals).reduce((sum, item) => sum + item.end - item.start, 0);
function selectedIds(values, known, field) {
  if (values === undefined) return [...known.keys()].sort(cmp);
  if (!Array.isArray(values)) fail('INVALID_QUERY', `${field} 必须是 ID 数组。`);
  const ids = [...new Set(values)].sort(cmp);
  if (ids.some((key) => typeof key !== 'string' || !known.has(key))) fail('INVALID_QUERY', `${field} 包含未知 ID。`);
  return ids;
}
function queryOptions(snapshot, query = {}) {
  if (!query || typeof query !== 'object' || Array.isArray(query)) fail('INVALID_QUERY', 'query 必须是对象。');
  const allowed = new Set(['sourceIds', 'codeIds', 'caseIds', 'text', 'caseSensitive', 'actors', 'scope', 'cooccurrence', 'caseAttributes']);
  if (Object.keys(query).some((key) => !allowed.has(key))) fail('INVALID_QUERY', 'query 包含不支持的字段。');
  const sourceIds = selectedIds(query.sourceIds, new Map(snapshot.sources.map((x) => [x.id, x])), 'sourceIds');
  const codeIds = selectedIds(query.codeIds, new Map(snapshot.codes.map((x) => [x.id, x])), 'codeIds');
  const caseIds = selectedIds(query.caseIds, new Map(snapshot.cases.map((x) => [x.id, x])), 'caseIds');
  if (codeIds.length > LIMITS.queryCodes) fail('ANALYSIS_LIMIT', `单次查询最多 ${LIMITS.queryCodes} 个编码，请明确 codeIds。`);
  const scope = query.scope ?? 'configured';
  const cooccurrence = query.cooccurrence ?? 'document';
  if (!['direct', 'aggregate', 'configured'].includes(scope) || !['document', 'overlap'].includes(cooccurrence)) fail('INVALID_QUERY', 'scope/cooccurrence 无效。');
  if (query.text !== undefined && (typeof query.text !== 'string' || query.text.length > 10000)) fail('INVALID_QUERY', 'text 必须是最多 10000 单元的文本。');
  if (query.caseSensitive !== undefined && typeof query.caseSensitive !== 'boolean') fail('INVALID_QUERY', 'caseSensitive 必须是布尔值。');
  if (query.actors !== undefined && (!Array.isArray(query.actors) || query.actors.some((actor) => typeof actor !== 'string'))) fail('INVALID_QUERY', 'actors 必须是文本数组。');
  const caseAttributes = query.caseAttributes ?? {};
  if (!caseAttributes || typeof caseAttributes !== 'object' || Array.isArray(caseAttributes) || Object.values(caseAttributes).some((value) => !(value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))))) fail('INVALID_QUERY', 'caseAttributes 仅支持标量精确匹配；null 匹配显式缺失值。');
  return { sourceIds, codeIds, caseIds, text: query.text ?? '', caseSensitive: query.caseSensitive ?? true, actors: query.actors === undefined ? null : [...new Set(query.actors)].sort(cmp), scope, cooccurrence, caseAttributes: Object.fromEntries(Object.keys(caseAttributes).sort(cmp).map((key) => [key, caseAttributes[key]])), filterCases: query.caseIds !== undefined || Object.keys(caseAttributes).length > 0 };
}

export function findMatches(source, text, caseSensitive, budget) {
  if (!text) return [];
  // Case folding can change string length (e.g. İ), so match over original
  // code points and retain original UTF-16 coordinates rather than index a
  // lowercased whole string with shifted offsets.
  const matches = [];
  if (caseSensitive) {
    for (let at = 0; at <= source.text.length - text.length;) {
      const start = source.text.indexOf(text, at); if (start < 0) break;
      const end = start + text.length;
      if (boundary(source.text, start) && boundary(source.text, end)) matches.push({ sourceId: source.id, start, end, text: source.text.slice(start, end), sourceVersion: source.version });
      at = end > start ? end : start + 1;
      if (matches.length > budget) fail('ANALYSIS_LIMIT', '全文匹配超过 10000 条，请缩小查询。');
    }
  } else {
    const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const match of source.text.matchAll(new RegExp(escaped, 'giu'))) {
      const start = match.index, end = start + match[0].length;
      if (boundary(source.text, start) && boundary(source.text, end)) matches.push({ sourceId: source.id, start, end, text: match[0], sourceVersion: source.version });
      if (matches.length > budget) fail('ANALYSIS_LIMIT', '全文匹配超过 10000 条，请缩小查询。');
    }
  }
  return matches;
}
function prepare(raw, query) {
  const snapshot = normalizeSnapshot(raw), options = queryOptions(snapshot, query);
  const selectedCases = snapshot.cases.filter((item) => options.caseIds.includes(item.id) && Object.entries(options.caseAttributes).every(([key, value]) => Object.hasOwn(item.attributes, key) && item.attributes[key] === value));
  const caseSourceIds = new Set(selectedCases.flatMap((item) => item.sourceIds));
  let sources = snapshot.sources.filter((item) => options.sourceIds.includes(item.id) && (!options.filterCases || caseSourceIds.has(item.id)));
  let matches = [];
  if (options.text) {
    const matchedSources = new Set();
    for (const source of sources) { const found = findMatches(source, options.text, options.caseSensitive, LIMITS.resultMatches - matches.length); matches.push(...found); if (found.length) matchedSources.add(source.id); }
    sources = sources.filter((source) => matchedSources.has(source.id));
  }
  const sourceIds = new Set(sources.map((item) => item.id));
  const references = snapshot.references.filter((item) => sourceIds.has(item.sourceId) && (options.actors === null || options.actors.includes(item.actor)));
  const cases = selectedCases.filter((item) => item.sourceIds.some((key) => sourceIds.has(key)));
  const children = new Map(snapshot.codes.map((item) => [item.id, []]));
  for (const code of snapshot.codes) if (code.parentId) children.get(code.parentId).push(code.id);
  const scopeCache = new Map();
  const scopeIds = (codeId, scope = options.scope) => {
    const cacheKey = `${scope}\0${codeId}`;
    if (scopeCache.has(cacheKey)) return scopeCache.get(cacheKey);
    const code = snapshot.codes.find((item) => item.id === codeId), result = new Set([codeId]);
    if (scope === 'aggregate' || (scope === 'configured' && code.aggregate)) { const queue = [...children.get(codeId)]; while (queue.length) { const current = queue.pop(); result.add(current); queue.push(...children.get(current)); } }
    scopeCache.set(cacheKey, result);
    return result;
  };
  return { snapshot, options, sources, references, cases, matches, scopeIds };
}
function caseIndexFor(cases) {
  const index = new Map();
  for (const item of cases) for (const sourceId of item.sourceIds) { if (!index.has(sourceId)) index.set(sourceId, new Set()); index.get(sourceId).add(item.id); }
  return index;
}
function referencesBySource(references) {
  const index = new Map();
  for (const item of references) { if (!index.has(item.sourceId)) index.set(item.sourceId, []); index.get(item.sourceId).push(item); }
  return new Map([...index].map(([key, items]) => [key, { references: items, intervals: unionIntervals(items) }]));
}
function stats(references, sources, caseIndex) {
  const referenceSourceIds = new Set(references.map((reference) => reference.sourceId));
  const intervals = [...referencesBySource(references)].sort(([a], [b]) => cmp(a, b)).map(([sourceId, value]) => ({ sourceId, intervals: value.intervals }));
  const coveredUnits = intervals.reduce((sum, item) => sum + item.intervals.reduce((total, interval) => total + interval.end - interval.start, 0), 0);
  const eligibleUnits = sources.reduce((sum, source) => sum + source.length, 0);
  const caseIds = [...new Set([...referenceSourceIds].flatMap((key) => [...(caseIndex.get(key) ?? [])]))].sort(cmp);
  return { referenceCount: references.length, sourceCount: referenceSourceIds.size, caseCount: caseIds.length, coveredUnits, eligibleUnits, coverage: eligibleUnits === 0 ? null : coveredUnits / eligibleUnits, referenceIds: references.map((item) => item.id), sourceIds: [...referenceSourceIds].sort(cmp), caseIds, intervals };
}
function cooccurrenceCell(a, b, sources, mode) {
  const sourceIds = [], referenceIds = new Set(); let overlapUnits = 0;
  for (const source of sources) {
    const leftGroup = a.get(source.id), rightGroup = b.get(source.id);
    if (!leftGroup || !rightGroup) continue;
    const left = leftGroup.references, right = rightGroup.references;
    if (mode === 'document') { sourceIds.push(source.id); for (const item of [...left, ...right]) referenceIds.add(item.id); continue; }
    const intersections = [];
    const leftUnion = leftGroup.intervals, rightUnion = rightGroup.intervals;
    let i = 0, j = 0;
    while (i < leftUnion.length && j < rightUnion.length) {
      const start = Math.max(leftUnion[i].start, rightUnion[j].start), end = Math.min(leftUnion[i].end, rightUnion[j].end);
      if (start < end) intersections.push({ start, end });
      if (leftUnion[i].end <= rightUnion[j].end) i++; else j++;
    }
    if (intersections.length) {
      sourceIds.push(source.id); overlapUnits += coveredLength(intersections);
      for (const item of [...left, ...right]) if (intersections.some((interval) => item.start < interval.end && item.end > interval.start)) referenceIds.add(item.id);
    }
  }
  return { value: sourceIds.length, sourceIds, referenceIds: [...referenceIds].sort(cmp), overlapUnits: mode === 'overlap' ? overlapUnits : null };
}

/** Full report is deterministic: no clock, network, model, or hidden sample data. */
export function analyzeSnapshot(raw, query = {}) {
  const { snapshot, options, sources, references, cases, matches, scopeIds } = prepare(raw, query);
  const codes = snapshot.codes.filter((item) => options.codeIds.includes(item.id));
  if (codes.length * (sources.length + cases.length + codes.length) > LIMITS.cells) fail('ANALYSIS_LIMIT', '矩阵超过 250000 单元，请缩小资料/编码范围。');
  const referencesByCode = new Map(codes.map((code) => { const ids = scopeIds(code.id); return [code.id, references.filter((item) => ids.has(item.codeId))]; }));
  const caseIndex = caseIndexFor(cases);
  let outputCitations = 0;
  const tracked = (value) => { outputCitations += value.referenceIds.length; if (outputCitations > LIMITS.outputCitations) fail('ANALYSIS_LIMIT', '结果追溯引用超过 1000000 项，请缩小编码、资料或案例范围。'); return value; };
  const grouped = new Map([...referencesByCode].map(([key, items]) => [key, referencesBySource(items)]));
  const sourceMap = new Map(sources.map((source) => [source.id, source]));
  const codeStats = codes.map((code) => ({ codeId: code.id, name: code.name, scope: options.scope === 'configured' ? (code.aggregate ? 'aggregate' : 'direct') : options.scope, includedCodeIds: [...scopeIds(code.id)].sort(cmp), direct: tracked(stats(references.filter((item) => item.codeId === code.id), sources, caseIndex)), aggregate: tracked(stats(references.filter((item) => scopeIds(code.id, 'aggregate').has(item.codeId)), sources, caseIndex)), selected: tracked(stats(referencesByCode.get(code.id), sources, caseIndex)) }));
  const columns = codes.map((code) => ({ id: code.id, name: code.name }));
  const sourceCode = { metric: 'referenceCount', rows: sources.map((source) => ({ id: source.id, name: source.name })), columns, cells: sources.map((source) => codes.map((code) => tracked(stats(grouped.get(code.id).get(source.id)?.references ?? [], [source], caseIndex)))) };
  const caseCode = { metric: 'referenceCount', association: 'whole-source-links', rows: cases.map((item) => ({ id: item.id, name: item.name, attributes: item.attributes })), columns, cells: cases.map((item) => { const ownSources = item.sourceIds.map((key) => sourceMap.get(key)).filter(Boolean), ownCases = caseIndexFor([item]); return codes.map((code) => tracked(stats(ownSources.flatMap((source) => grouped.get(code.id).get(source.id)?.references ?? []).sort((a, b) => cmp(a.id, b.id)), ownSources, ownCases))); }) };
  const cooccurrence = { metric: 'sourceCount', mode: options.cooccurrence, window: options.cooccurrence === 'document' ? 'same-source' : 'strict-positive-interval-overlap', diagonal: 'same-code-presence', rows: columns, columns, cells: codes.map((left) => codes.map((right) => tracked(cooccurrenceCell(grouped.get(left.id), grouped.get(right.id), sources, options.cooccurrence)))) };
  const fingerprint = digest(snapshot);
  const manifest = { analysisVersion: ANALYSIS_VERSION, project: snapshot.project, origin: snapshot.origin, snapshotSha256: fingerprint, query: options, querySha256: digest(options), coordinateSystem: snapshot.coordinateSystem, sourceVersions: sources.map(({ id, version, sha256, length }) => ({ id, version, sha256, length })), selectedSourceIds: sources.map((item) => item.id), selectedCaseIds: cases.map((item) => item.id), includedReferenceIds: [...new Set([...referencesByCode.values()].flatMap((items) => items.map((item) => item.id)))].sort(cmp), rules: { textFilter: 'literal-substring-selects-entire-source; matches-nonoverlapping', caseInsensitiveSearch: 'unicode-regexp-simple-case-fold-preserves-original-offsets', coverage: 'union-of-selected-reference-intervals-per-source / sum-full-selected-source-text-utf16-length', references: 'unique-reference-ids; identical-ranges-with-distinct-ids-count-separately', cases: 'deduplicate-explicit-whole-source-case-links; shared-source-counts-in-each-case; no-speaker-inference', hierarchy: 'aggregate-includes-all-descendants-once; direct-excludes-descendants', cooccurrence: options.cooccurrence === 'document' ? 'distinct-sources-with-both-codes' : 'distinct-sources-with-strictly-overlapping-union-intervals', cooccurrenceAdjacency: 'touching-half-open-intervals-do-not-cooccur', diagonal: 'same-code-presence' }, warnings: ['Cytisus analyzes only the supplied immutable text snapshot.', 'Whole-source case links do not prove ownership of individual speaker passages.', ...(snapshot.origin.kind === 'synthetic' ? ['SYNTHETIC TEST DATA: not real research results.'] : []), ...(snapshot.origin.kind === 'unknown' ? ['Snapshot origin is unknown; do not claim a verified source application.'] : [])] };
  const report = { manifest, totals: { sources: sources.length, cases: cases.length, codes: codes.length, eligibleTextUnits: sources.reduce((sum, source) => sum + source.length, 0) }, matches, codeStats, sourceCode, caseCode, cooccurrence };
  manifest.resultSha256 = digest(report);
  return report;
}

export function searchSnapshot(raw, { text, sourceIds, caseSensitive = true } = {}) {
  if (typeof text !== 'string' || !text) fail('INVALID_QUERY', '全文检索必须提供非空 text。');
  const { snapshot, sources, matches, options } = prepare(raw, { text, sourceIds, caseSensitive, codeIds: [] });
  return { project: snapshot.project, snapshotSha256: digest(snapshot), query: options, sourceIds: sources.map((item) => item.id), matches };
}

export function collectCodeContext(raw, { codeId, scope = 'configured', contextLength = 80, sourceIds, caseIds, actors } = {}) {
  if (!Number.isSafeInteger(contextLength) || contextLength < 0 || contextLength > 10000) fail('INVALID_QUERY', 'contextLength 必须为 0 至 10000 的整数。');
  const { snapshot, sources, references, scopeIds, options } = prepare(raw, { codeIds: [codeId], sourceIds, caseIds, actors, scope });
  const allowed = scopeIds(codeId), sourceMap = new Map(sources.map((item) => [item.id, item]));
  const items = references.filter((item) => allowed.has(item.codeId)).map((reference) => {
    const source = sourceMap.get(reference.sourceId); let contextStart = Math.max(0, reference.start - contextLength), contextEnd = Math.min(source.length, reference.end + contextLength);
    if (!boundary(source.text, contextStart)) contextStart--; if (!boundary(source.text, contextEnd)) contextEnd++;
    return { ...reference, quote: source.text.slice(reference.start, reference.end), contextStart, contextEnd, before: source.text.slice(contextStart, reference.start), after: source.text.slice(reference.end, contextEnd), sourceSha256: source.sha256 };
  });
  return { project: snapshot.project, snapshotSha256: digest(snapshot), query: options, codeId, includedCodeIds: [...allowed].sort(cmp), items };
}

const xml = (value) => String(value).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '\ufffd').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character]);
const csv = (value) => `"${String(value ?? '').replaceAll('"', '""')}"`;
const metrics = new Set(['referenceCount', 'sourceCount', 'caseCount', 'coveredUnits', 'eligibleUnits', 'coverage']);
const metricNames = { referenceCount: '引用条数', sourceCount: '去重资料数', caseCount: '去重案例数', coveredUnits: '区间并集覆盖（UTF-16）', eligibleUnits: '分母正文长度（UTF-16）', coverage: '覆盖比例（0–1）' };
const scopeNames = { configured: '按编码设置', direct: '仅直接编码', aggregate: '含子编码' };
const tableNames = { sourceCode: '资料×编码', caseCode: '案例×编码', cooccurrence: '编码共现' };
const windowNames = { 'same-source': '同一份资料', 'strict-positive-interval-overlap': '区间严格重叠' };
function assertReport(report) {
  if (!report?.manifest?.snapshotSha256 || !Array.isArray(report.codeStats)) fail('INVALID_REPORT', '需要 analyzeSnapshot 生成的报告。');
  const manifest = { ...report.manifest }; delete manifest.resultSha256;
  if (digest({ ...report, manifest }) !== report.manifest.resultSha256) fail('INVALID_REPORT', '分析结果与 resultSha256 不一致，拒绝绘制修改或损坏的数据；请重新从快照运行查询。');
}
function chartStart(report, width, height, title, description) {
  // The full manifest can contain hundreds of thousands of reference IDs.
  // A visual artifact keeps the digest and counts; CSV retains every ID.
  const manifest = { ...report.manifest, includedReferenceIds: report.manifest.includedReferenceIds?.length ?? 0 };
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="chart-title chart-description"><title id="chart-title">${xml(title)}</title><desc id="chart-description">${xml(description)}</desc><metadata>${xml(canonical(manifest))}</metadata><rect width="100%" height="100%" fill="white"/><style>text{font-family:system-ui,-apple-system,sans-serif;fill:#243047}.title{font-size:20px;font-weight:650}.label{font-size:12px}.small{font-size:10px;fill:#566176}</style><text class="title" x="24" y="32">${xml(title)}</text><text class="small" x="24" y="52">${xml(description)}</text>`;
}
export function renderBarChart(report, { metric = 'sourceCount', title = '编码分布' } = {}) {
  assertReport(report); if (!metrics.has(metric)) fail('INVALID_CHART', '不支持的统计指标。');
  if (typeof title !== 'string' || title.length > 200) fail('INVALID_CHART', '图标题无效。');
  const width = 960, height = Math.max(180, 105 + report.codeStats.length * 42), maximum = Math.max(0, ...report.codeStats.map((item) => item.selected[metric] ?? 0));
  let svg = chartStart(report, width, height, title, `${metricNames[metric]}；项目 ${report.manifest.project.id}；口径：${scopeNames[report.manifest.query.scope] ?? report.manifest.query.scope}；区间并集去重`);
  report.codeStats.forEach((item, index) => { const value = item.selected[metric], y = 76 + index * 42, w = maximum === 0 || value === null ? 0 : value / maximum * 500; svg += `<g data-code-id="${xml(item.codeId)}"><title>${xml(canonical({ codeId: item.codeId, scope: item.scope, metric, value, referenceCount: item.selected.referenceCount, sourceCount: item.selected.sourceCount, caseCount: item.selected.caseCount, eligibleUnits: item.selected.eligibleUnits }))}</title><text class="label" x="24" y="${y + 16}">${xml(item.name.slice(0, 22))}</text><text class="small" x="24" y="${y + 29}">${xml(item.codeId.slice(0, 30))}</text><rect x="305" y="${y}" width="${w.toFixed(3)}" height="24" fill="#315ce8"/><text class="label" x="${(315 + w).toFixed(3)}" y="${y + 17}">${value === null ? '—' : metric === 'coverage' ? value.toFixed(4) : value}</text></g>`; });
  return svg + `<text class="small" x="24" y="${height - 16}">快照 ${report.manifest.snapshotSha256} · 查询 ${report.manifest.querySha256.slice(0, 16)}</text></svg>`;
}
function tableFor(report, table) { assertReport(report); if (!['sourceCode', 'caseCode', 'cooccurrence'].includes(table)) fail('INVALID_CHART', 'table 仅支持 sourceCode、caseCode 或 cooccurrence。'); return report[table]; }
export function renderHeatmap(report, { table = 'sourceCode', metric, title = '编码矩阵' } = {}) {
  const data = tableFor(report, table); metric ??= data.metric;
  if ((table === 'cooccurrence' && !['sourceCount', 'overlapUnits'].includes(metric)) || (table !== 'cooccurrence' && !metrics.has(metric))) fail('INVALID_CHART', '此矩阵不支持所选统计指标。');
  if (table === 'cooccurrence' && metric === 'overlapUnits' && data.mode !== 'overlap') fail('INVALID_CHART', '同文档共现没有 overlapUnits；请选择 overlap 模式。');
  if (typeof title !== 'string' || title.length > 200) fail('INVALID_CHART', '图标题无效。');
  if (data.rows.length > 100 || data.columns.length > 50) fail('CHART_LIMIT', '可读热力图最多 100 行、50 列，请筛选后生成；完整数据仍可导出 CSV。');
  const valueAt = (cell) => table === 'cooccurrence' ? (metric === 'sourceCount' ? cell.value : cell.overlapUnits) : cell[metric];
  const maximum = Math.max(0, ...data.cells.flatMap((row) => row.map((cell) => valueAt(cell) ?? 0))), width = Math.max(660, 240 + data.columns.length * 112), height = Math.max(210, 150 + data.rows.length * 44);
  let svg = chartStart(report, width, height, title, `${tableNames[table] ?? table}；${metricNames[metric] ?? metric}；口径：${scopeNames[report.manifest.query.scope] ?? report.manifest.query.scope}${table === 'cooccurrence' ? `；共现口径：${windowNames[data.window] ?? data.window}` : ''}`);
  data.columns.forEach((column, index) => { svg += `<text class="label" x="${230 + index * 112}" y="80">${xml(column.name.slice(0, 10))}</text><text class="small" x="${230 + index * 112}" y="94">${xml(column.id.slice(0, 15))}</text>`; });
  data.rows.forEach((row, r) => { const y = 108 + r * 44; svg += `<text class="label" x="24" y="${y + 15}">${xml(row.name.slice(0, 22))}</text><text class="small" x="24" y="${y + 29}">${xml(row.id.slice(0, 30))}</text>`; data.columns.forEach((column, c) => { const cell = data.cells[r][c], value = valueAt(cell), intensity = maximum === 0 || value === null ? 0 : value / maximum, lightness = 98 - intensity * 57; const evidence = table === 'cooccurrence' ? { rowId: row.id, codeId: column.id, metric, value, sourceCount: cell.value, overlapUnits: cell.overlapUnits, referenceCount: cell.referenceIds?.length ?? 0, sourceCountEvidence: cell.sourceIds?.length ?? 0 } : { rowId: row.id, codeId: column.id, metric, value, referenceCount: cell.referenceCount, sourceCount: cell.sourceCount, caseCount: cell.caseCount, coveredUnits: cell.coveredUnits, eligibleUnits: cell.eligibleUnits, coverage: cell.coverage }; svg += `<g data-row-id="${xml(row.id)}" data-code-id="${xml(column.id)}"><title>${xml(canonical(evidence))}</title><rect x="${224 + c * 112}" y="${y}" width="108" height="36" fill="hsl(225 70% ${lightness.toFixed(2)}%)"/><text x="${278 + c * 112}" y="${y + 23}" text-anchor="middle" style="font-size:12px;fill:${intensity > .55 ? '#fff' : '#243047'}">${value === null ? '—' : metric === 'coverage' ? value.toFixed(3) : value}</text></g>`; }); });
  return svg + `<text class="small" x="24" y="${height - 16}">快照 ${report.manifest.snapshotSha256} · 查询 ${report.manifest.querySha256.slice(0, 16)}</text></svg>`;
}
/** Long-form CSV retains IDs, exact numeric values, units and manifest hashes. */
export function codeCoverage(state, sourceIds, {offset,limit}) {
  const sources=new Map(sourceIds.map((id,index)=>[id,index]));
  const codes=new Map(state.codes.map(code=>[code.id,code]));
  const roots=new Map();
  const direct=new Map(), aggregate=new Map();
  for(const code of state.codes){
    direct.set(code.id,{count:0,sources:new Set()});
    if(!code.parentId)aggregate.set(code.id,new Set());
  }
  for(const reference of state.codings){
    const index=sources.get(reference.documentId),row=direct.get(reference.codeId);
    if(index===undefined||!row)continue;
    row.count++;
    row.sources.add(index);
    if(!roots.has(reference.codeId)){
      let code=codes.get(reference.codeId);
      while(code.parentId)code=codes.get(code.parentId);
      roots.set(reference.codeId,code.id);
    }
    aggregate.get(roots.get(reference.codeId)).add(index);
  }
  const items=state.codes.slice(offset,offset+limit).map(({id,name,parentId})=>{
    const row=direct.get(id);
    return {codeId:id,name,parentId,directCount:row.count,documentCount:row.sources.size,
      coveredDocumentIndices:[...row.sources].sort((a,b)=>a-b),
      ...(!parentId?{aggregateDocumentCount:aggregate.get(id).size}:{})};
  });
  return {sourceIds,items,total:state.codes.length,offset,hasMore:offset+items.length<state.codes.length};
}

export function reportToCsv(report, { table = 'codeStats' } = {}) {
  assertReport(report);
  const provenance = [report.manifest.project.id, report.manifest.project.version, report.manifest.snapshotSha256, report.manifest.querySha256];
  const header = ['projectId', 'projectVersion', 'snapshotSha256', 'querySha256', 'table', 'variant', 'rowId', 'codeId', 'scope', 'metric', 'value', 'eligibleUnits', 'referenceIds', 'sourceIds', 'caseIds'];
  const rows = [];
  const push = (rowId, codeId, scope, metric, value, cell, variant = 'selected') => rows.push([...provenance, table, variant, rowId, codeId, scope, metric, value, cell.eligibleUnits ?? '', JSON.stringify(cell.referenceIds ?? []), JSON.stringify(cell.sourceIds ?? []), JSON.stringify(cell.caseIds ?? [])]);
  if (table === 'codeStats') { for (const item of report.codeStats) for (const scope of ['direct', 'aggregate', 'selected']) for (const metric of metrics) push(item.codeId, item.codeId, scope === 'selected' ? item.scope : scope, metric, item[scope][metric], item[scope], scope); }
  else { const data = tableFor(report, table); data.rows.forEach((row, r) => data.columns.forEach((column, c) => { const cell = data.cells[r][c]; if (table === 'cooccurrence') { push(row.id, column.id, `${report.manifest.query.scope};${data.window}`, 'sourceCount', cell.value, cell); if (data.mode === 'overlap') push(row.id, column.id, `${report.manifest.query.scope};${data.window}`, 'overlapUnits', cell.overlapUnits, cell); } else for (const metric of metrics) push(row.id, column.id, report.manifest.query.scope, metric, cell[metric], cell); })); }
  return [header, ...rows].map((row) => row.map(csv).join(',')).join('\r\n') + '\r\n';
}
