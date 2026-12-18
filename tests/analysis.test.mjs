import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSnapshot, analyzeSnapshot, searchSnapshot, collectCodeContext, unionIntervals, renderBarChart, renderHeatmap, reportToCsv } from '../src/analysis/index.mjs';

// Every fixture is explicitly synthetic. No private project or research result is
// manufactured by the production module when an adapter snapshot is absent.
const fixture = () => ({
  schemaVersion: 1, project: { id: 'test-project', name: '合成访谈', version: 7 },
  coordinateSystem: { unit: 'utf16-code-unit', interval: 'half-open' }, origin: { kind: 'synthetic', adapter: 'node-test-fixture' },
  sources: [{ id: 's1', name: '访谈一', version: 'v1', text: 'abcdefghij' }, { id: 's2', name: '访谈二', version: 'v2', text: 'klmnopqrst' }, { id: 's3', version: 'v3', text: 'unrelated' }],
  codes: [{ id: 'a', name: '支持', parentId: null, aggregate: true }, { id: 'a1', name: '邻里支持', parentId: 'a', aggregate: false }, { id: 'b', name: '困难', parentId: null, aggregate: false }],
  references: [
    { id: 'r1', sourceId: 's1', codeId: 'a', start: 0, end: 4, actor: '甲' },
    { id: 'r2', sourceId: 's1', codeId: 'a1', start: 2, end: 6, actor: '乙' },
    { id: 'r3', sourceId: 's1', codeId: 'a1', start: 2, end: 6, actor: '甲' },
    { id: 'r4', sourceId: 's2', codeId: 'a1', start: 0, end: 2, actor: '乙' },
    { id: 'r5', sourceId: 's1', codeId: 'b', start: 6, end: 9, actor: '甲' },
    { id: 'r6', sourceId: 's2', codeId: 'b', start: 1, end: 4, actor: '甲' },
  ],
  cases: [{ id: 'c1', name: '受访者一', sourceIds: ['s1'], attributes: { age: 60, group: 'A' } }, { id: 'c2', name: '受访者二', sourceIds: ['s2'], attributes: { age: null, group: 'B' } }, { id: 'c3', name: '共享资料案例', sourceIds: ['s1', 's2'], attributes: { group: 'A' } }],
});

test('analysis requires a snapshot and rejects unverified native coordinate systems', () => {
  assert.throws(() => analyzeSnapshot(), { code: 'SNAPSHOT_REQUIRED' });
  const raw = fixture(); raw.coordinateSystem.unit = 'unsupported-native-range';
  assert.throws(() => analyzeSnapshot(raw), { code: 'UNSUPPORTED_COORDINATES' });
  delete raw.coordinateSystem; assert.throws(() => normalizeSnapshot(raw), { code: 'UNSUPPORTED_COORDINATES' });
});

test('normalization rejects stale text, foreign references, parent cycles, duplicate IDs and split emoji', () => {
  const mutations = [
    [raw => { raw.sources[0].sha256 = '0'.repeat(64); }, 'STALE_SNAPSHOT'],
    [raw => { raw.references[0].sourceVersion = 'old'; }, 'STALE_SNAPSHOT'],
    [raw => { raw.references[0].quote = 'invented'; }, 'STALE_SNAPSHOT'],
    [raw => { raw.references[0].sourceId = 'missing'; }, 'INVALID_SNAPSHOT'],
    [raw => { raw.codes[0].parentId = 'a1'; }, 'INVALID_SNAPSHOT'],
    [raw => { raw.codes.push(structuredClone(raw.codes[0])); }, 'INVALID_SNAPSHOT'],
    [raw => { raw.cases[0].sourceIds.push('missing'); }, 'INVALID_SNAPSHOT'],
    [raw => { raw.sources[0].text = '😀abcdefghi'; raw.references[0].start = 1; }, 'INVALID_RANGE'],
  ];
  for (const [mutate, code] of mutations) { const raw = fixture(); mutate(raw); assert.throws(() => normalizeSnapshot(raw), { code }); }
  const raw = fixture(); delete raw.sources[0].version;
  assert.throws(() => normalizeSnapshot(raw), { code: 'INVALID_SNAPSHOT' });
});

test('direct versus aggregate statistics preserve distinct references but union duplicate and overlapping coverage', () => {
  const raw = fixture(), before = structuredClone(raw), report = analyzeSnapshot(raw);
  const a = report.codeStats.find(item => item.codeId === 'a');
  assert.equal(a.direct.referenceCount, 1); assert.equal(a.direct.coveredUnits, 4);
  assert.equal(a.aggregate.referenceCount, 4); assert.equal(a.aggregate.coveredUnits, 8);
  assert.equal(a.selected.referenceCount, 4); assert.equal(a.selected.sourceCount, 2); assert.equal(a.selected.caseCount, 3);
  assert.equal(a.selected.eligibleUnits, 29); assert.equal(a.selected.coverage, 8 / 29);
  assert.deepEqual(a.selected.intervals, [{ sourceId: 's1', intervals: [{ start: 0, end: 6 }] }, { sourceId: 's2', intervals: [{ start: 0, end: 2 }] }]);
  assert.deepEqual(raw, before, 'analysis must not mutate adapter data');
  const direct = analyzeSnapshot(raw, { scope: 'direct' }); assert.equal(direct.codeStats[0].selected.referenceCount, 1);
  assert.equal(report.sourceCode.cells[0][0].referenceCount, 3); assert.equal(report.sourceCode.cells[0][0].coverage, .6);
});

test('document and strict overlap cooccurrence differ; adjacent half-open intervals do not overlap', () => {
  const doc = analyzeSnapshot(fixture(), { codeIds: ['a', 'b'], cooccurrence: 'document' });
  const overlap = analyzeSnapshot(fixture(), { codeIds: ['a', 'b'], cooccurrence: 'overlap' });
  assert.equal(doc.cooccurrence.cells[0][1].value, 2);
  assert.deepEqual(doc.cooccurrence.cells[0][1].sourceIds, ['s1', 's2']);
  assert.equal(overlap.cooccurrence.cells[0][1].value, 1);
  assert.deepEqual(overlap.cooccurrence.cells[0][1].sourceIds, ['s2']);
  assert.equal(overlap.cooccurrence.cells[0][1].overlapUnits, 1);
  assert.deepEqual(overlap.cooccurrence.cells[0][1].referenceIds, ['r4', 'r6']);
  assert.deepEqual(overlap.cooccurrence.cells[0][1], overlap.cooccurrence.cells[1][0]);
  assert.equal(overlap.cooccurrence.cells[0][0].overlapUnits, 8);
  assert.equal(doc.cooccurrence.cells[0][0].value, 2);
});

test('source and case matrices deduplicate source association, filter attributes explicitly, and do not infer speakers', () => {
  const raw = fixture(); raw.cases[0].sourceIds.push('s1');
  const report = analyzeSnapshot(raw, { codeIds: ['a', 'b'] });
  assert.equal(report.caseCode.rows.length, 3);
  assert.equal(report.caseCode.cells[0][0].referenceCount, 3); assert.equal(report.caseCode.cells[0][0].eligibleUnits, 10);
  assert.equal(report.caseCode.cells[2][0].referenceCount, 4); assert.equal(report.caseCode.cells[2][0].coverage, .4);
  assert.equal(report.caseCode.association, 'whole-source-links');
  const filtered = analyzeSnapshot(raw, { caseAttributes: { group: 'B' }, actors: ['乙'] });
  assert.deepEqual(filtered.manifest.selectedSourceIds, ['s2']); assert.deepEqual(filtered.manifest.selectedCaseIds, ['c2']);
  assert.equal(filtered.codeStats[0].selected.referenceCount, 1); assert.equal(filtered.codeStats[0].selected.coverage, .2);
  const nullCase = analyzeSnapshot(raw, { caseAttributes: { age: null } });
  assert.deepEqual(nullCase.manifest.selectedCaseIds, ['c2'], 'missing property must not equal an explicit null');
  assert.equal(analyzeSnapshot(raw, { caseIds: [] }).totals.sources, 0);
  assert.ok(report.manifest.rules.cases.includes('no-speaker-inference'));
  assert.ok(report.manifest.warnings.some(warning => warning.includes('Whole-source case links do not prove ownership of individual speaker passages.')));
});

test('legacy caseReferences is ignored by normalization and never returned or validated', () => {
  const raw = fixture();
  raw.caseReferences = [
    { id: 'cr1', caseId: 'missing', documentId: 's1', start: 0, end: 2, quote: 'invented', sha256: '0'.repeat(64) },
    { id: 'cr2', caseId: 'c1', documentId: 'nope', start: 0, end: 1, quote: 'a', sha256: '0'.repeat(64) },
  ];
  const normalized = normalizeSnapshot(raw);
  assert.ok(!('caseReferences' in normalized));
  assert.equal(normalized.cases.length, 3);
  assert.equal(normalized.cases[2].sourceIds.length, 2, 'whole-source case associations remain available');
  const report = analyzeSnapshot(raw, { codeIds: ['a'] });
  assert.equal(report.caseCode.rows.length, 3);
  assert.equal(report.caseCode.association, 'whole-source-links');
  assert.equal(report.caseCode.cells[0][0].referenceCount, 3);
  assert.equal(report.caseCode.cells[2][0].referenceCount, 4, 'shared source is counted in each linked case');
  assert.ok(!JSON.stringify(report).includes('caseReferences'));

  const withoutCases = fixture();
  delete withoutCases.cases;
  delete withoutCases.caseReferences;
  const empty = normalizeSnapshot(withoutCases);
  assert.deepEqual(empty.cases, []);
  const bare = analyzeSnapshot(withoutCases, { codeIds: ['a'] });
  assert.equal(bare.totals.cases, 0);
  assert.equal(bare.caseCode.rows.length, 0);
  assert.equal(bare.manifest.rules.cases, report.manifest.rules.cases);
});

test('full text literal search returns original UTF16 coordinates and text filtering selects whole sources', () => {
  const raw = fixture(); raw.sources.push({ id: 's4', version: 'v4', text: '前😀 İi Éé a.b A.B 后😀' });
  const result = searchSnapshot(raw, { text: '😀' });
  assert.deepEqual(result.matches.map(match => [match.start, match.end, match.text]), [[1, 3, '😀'], [19, 21, '😀']]);
  const literal = searchSnapshot(raw, { text: 'a.b', caseSensitive: false }); assert.deepEqual(literal.matches.map(match => match.text), ['a.b', 'A.B']);
  const folded = searchSnapshot(raw, { text: 'i', caseSensitive: false }); assert.deepEqual(folded.matches.filter(match => match.sourceId === 's4').map(match => [match.start, match.end]), [[5, 6]]);
  const filtered = analyzeSnapshot(raw, { text: 'abc', codeIds: ['a'] });
  assert.deepEqual(filtered.manifest.selectedSourceIds, ['s1']); assert.equal(filtered.codeStats[0].selected.coveredUnits, 6);
  assert.equal(filtered.codeStats[0].selected.eligibleUnits, 10);
  assert.throws(() => searchSnapshot(raw, { text: '' }), { code: 'INVALID_QUERY' });
});

test('code contexts retain source and reference provenance and do not split emoji at context boundaries', () => {
  const raw = fixture(); raw.sources.push({ id: 's4', version: 'v4', text: 'a😀bc😀z' });
  raw.references.push({ id: 'r7', sourceId: 's4', codeId: 'a1', start: 3, end: 5, actor: '甲' });
  const context = collectCodeContext(raw, { codeId: 'a', contextLength: 1 });
  assert.equal(context.items.length, 5);
  const item = context.items.find(reference => reference.id === 'r7');
  assert.equal(item.quote, 'bc'); assert.equal(item.before, '😀'); assert.equal(item.after, '😀');
  assert.equal(item.contextStart, 1); assert.equal(item.contextEnd, 7); assert.match(item.sourceSha256, /^[a-f0-9]{64}$/);
  assert.equal(collectCodeContext(raw, { codeId: 'a', scope: 'direct' }).items.length, 1);
});

test('manifest and exports are reproducible across arbitrary input ordering; changing source version changes identity', () => {
  const raw = fixture(), first = analyzeSnapshot(raw, { codeIds: ['b', 'a', 'a'], sourceIds: ['s2', 's1'] });
  for (const key of ['sources', 'codes', 'references', 'cases']) raw[key].reverse();
  const second = analyzeSnapshot(raw, { sourceIds: ['s1', 's2'], codeIds: ['a', 'b'] });
  assert.deepEqual(first, second); assert.equal(renderBarChart(first), renderBarChart(second));
  assert.equal(renderHeatmap(first), renderHeatmap(second)); assert.equal(reportToCsv(first), reportToCsv(second));
  assert.match(first.manifest.resultSha256, /^[a-f0-9]{64}$/);
  assert.ok(first.manifest.warnings.some(warning => warning.includes('SYNTHETIC')));
  raw.sources[0].version = 'changed'; assert.notEqual(analyzeSnapshot(raw).manifest.snapshotSha256, first.manifest.snapshotSha256);
  assert.throws(() => analyzeSnapshot(raw, { codeIds: ['unknown'] }), { code: 'INVALID_QUERY' });
});

test('SVG escapes names and embeds tracing IDs and semantics; CSV retains precise counts and query hashes', () => {
  const raw = fixture(); raw.codes[0].name = '<script>alert("x")</script> & 编码';
  const report = analyzeSnapshot(raw, { codeIds: ['a', 'b'], cooccurrence: 'overlap' });
  const svg = renderBarChart(report), heatmap = renderHeatmap(report, { table: 'cooccurrence', metric: 'overlapUnits' });
  assert.ok(svg.startsWith('<svg')); assert.ok(svg.includes('&lt;script&gt;')); assert.ok(!svg.includes('<script>'));
  assert.ok(svg.includes('data-code-id="a"')); assert.ok(svg.includes(report.manifest.snapshotSha256));
  assert.ok(heatmap.includes('区间严格重叠')); assert.ok(heatmap.includes('data-row-id="a"'));
  const text = reportToCsv(report, { table: 'cooccurrence' });
  assert.ok(text.includes(report.manifest.querySha256)); assert.ok(text.includes('"overlapUnits","1"')); assert.ok(text.endsWith('\r\n'));
  const tampered = structuredClone(report); tampered.codeStats[0].selected.sourceCount = 999;
  assert.throws(() => renderBarChart(tampered), { code: 'INVALID_REPORT' });
  assert.throws(() => reportToCsv(tampered), { code: 'INVALID_REPORT' });
  assert.throws(() => renderBarChart(report, { metric: 'made-up' }), { code: 'INVALID_CHART' });
  assert.throws(() => renderHeatmap(analyzeSnapshot(raw), { table: 'cooccurrence', metric: 'overlapUnits' }), { code: 'INVALID_CHART' });
});

test('empty selected project uses null coverage and finite deterministic charts; interval union does not mutate input', () => {
  const raw = fixture(), report = analyzeSnapshot(raw, { sourceIds: [] });
  assert.equal(report.codeStats[0].selected.coverage, null); assert.equal(report.codeStats[0].selected.coveredUnits, 0);
  assert.ok(!/NaN|Infinity/.test(renderBarChart(report, { metric: 'coverage' })));
  assert.ok(!/NaN|Infinity/.test(renderHeatmap(report)));
  const intervals = [{ start: 4, end: 9 }, { start: 0, end: 2 }, { start: 2, end: 5 }], before = structuredClone(intervals);
  assert.deepEqual(unionIntervals(intervals), [{ start: 0, end: 9 }]); assert.deepEqual(intervals, before);
  assert.throws(() => unionIntervals([{ start: 3, end: 3 }]), { code: 'INVALID_RANGE' });
});
