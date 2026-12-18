import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {listScenes, querySceneMatrix, readSceneCell, readSceneContext, sceneMatrixCSV} from '../src/analysis/scenes.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');
const source = (id, text, role) => ({id, text, role, name: id, version: sha(text), sha256: sha(text)});
const anchor = (document, quote) => {
  const start = document.text.indexOf(quote);
  assert.notEqual(start, -1);
  return {documentId: document.id, start, end: start + quote.length, quote, sha256: document.sha256};
};
const person = (id, name, attributes = {}) => ({id, name, attributes, sourceIds: ['interview']});

// The fixture deliberately retains a legacy snapshot shape: `caseReferences` is
// no longer a scene-analysis input and must be ignored without failing validation.
function example() {
  const transcript = source('interview', '问：大致如何？\n甲：都还行😀。\n问：报销怎么走？\n甲：要跑三趟才办完。\n乙：我问问同事。\n甲：已经报完了。', 'transcript');
  const observation = source('note', '负责人走了。问了上次经历。另一天又来过。', 'field-note');
  const linked = (id, quote, fields = {}) => ({
    id, anchor: anchor(observation, quote), kind: 'observation', target: 'interview', scope: 'segment', origin: 'independent', ...fields,
  });
  const scene = (id, title, quote, conditions, notes = [], status = 'confirmed') => ({
    id, title, anchor: anchor(transcript, quote), conditions, notes, status,
  });
  const attribution = (id, caseId, quote) => ({id, caseId, ...anchor(transcript, quote)});
  const reference = (id, codeId, document, quote) => {
    const {start,end} = anchor(document, quote);
    return {id, codeId, sourceId: document.id, start, end};
  };
  const scenes = [
    scene('one', '在场', '甲：都还行😀。', [{name:'负责人', value:'在场'}]),
    scene('two', '已离场', '要跑三趟才办完。', [{name:'负责人',value:'离场'}], [
      linked('field', '负责人走了。'),
      linked('same', '负责人走了。'),
      linked('elsewhere', '另一天又来过。', {target: 'other', scope: 'theme'}),
      linked('interpretation', '问了上次经历。', {kind:'interpretation'}),
    ]),
    scene('three', '无条件字段', '甲：已经报完了。', []),
    scene('draft', '草稿', '乙：我问问同事。', [{name:'负责人', value:'在场'}], [], 'draft'),
  ];
  return {
    schemaVersion:1, project:{id:'project', name:'合成场景', version:1},
    coordinateSystem:{unit:'utf16-code-unit', interval:'half-open'},
    origin:{kind:'synthetic', adapter:'scene-tests'},
    sources:[transcript, observation], scenes,
    sceneComparisons:[{id:'comparison', sceneIds:['two'], question:'反馈的情境为何不同？',
      left:anchor(transcript,'要跑三趟'), right:{sceneId:'two',noteId:'field'}, outcome:'partial', status:'confirmed'}],
    cases:[person('a','甲',{组:'A'}), person('b','乙',{组:'B'}), person('c','丙')],
    caseReferences:[attribution('a1','a','都还行😀。'), attribution('a2','a','要跑三趟才办完。'),
      attribution('a3','a','已经报完了。'), attribution('b1','b','我问问同事。')],
    codes:[{id:'parent',name:'流程',aggregate:true},{id:'topic',name:'困难',parentId:'parent'}],
    references:[reference('speech','topic',transcript,'要跑三趟'), reference('second','topic',transcript,'才办完。\n乙：我问问同事。'),
      reference('field-note','topic',observation,'负责人走了'), reference('unrelated-observation','topic',observation,'另一天又来过'),
      reference('interpretation','topic',observation,'问了上次经历')],
  };
}

function cellFor(matrix, rowValue, codeId = 'topic') {
  const row = matrix.rows.findIndex(item => item.value === rowValue);
  const col = matrix.columns.findIndex(item => item.id === codeId);
  assert.ok(row >= 0 && col >= 0);
  return matrix.cells[row][col];
}

test('scene condition rows preserve zero, unknown and no eligible material with evidence-backed counts', () => {
  const snapshot = example();
  const matrix = querySceneMatrix(snapshot,{conditionName:'负责人',codeIds:['topic','parent']});
  assert.deepEqual(matrix.rows.map(row => [row.value, row.label]), [['在场','在场'],['离场','离场'],[null,'条件未记录']]);
  assert.ok(!JSON.stringify(matrix).includes('发言归属未确认'));
  const leave = cellFor(matrix,'离场');
  assert.equal(leave.value, 1);
  assert.equal(leave.denominator, 1);
  assert.equal(leave.sceneCount, 1);
  assert.equal(leave.referenceCount, 2);
  assert.equal(leave.eligibleSceneCount, 1);
  assert.equal(leave.transcriptReferenceCount, 2);
  assert.equal(leave.fieldNoteReferenceCount, 0);
  assert.ok(!('personCount' in leave) && !('eligiblePersonCount' in leave));
  assert.equal(cellFor(matrix,'在场').status, 'zero');
  assert.equal(cellFor(matrix,'在场').value, 0);
  assert.equal(cellFor(matrix,null).status, 'zero');
  assert.equal(matrix.excluded.draft, 1);
  assert.equal(matrix.excluded.stale, 0);
  assert.equal(matrix.excluded.unknownCondition, 1);
  assert.equal(cellFor(matrix,'离场','parent').referenceCount, 2);
  const direct = querySceneMatrix(snapshot,{conditionName:'负责人',codeIds:['parent'],scope:'direct'});
  assert.equal(cellFor(direct,'离场','parent').status,'zero');
  assert.ok(!JSON.stringify(matrix.query).includes('"caseIds"'));

  const field = querySceneMatrix(snapshot,{conditionName:'负责人',codeIds:['topic'],sourceRole:'field-note'});
  assert.equal(cellFor(field,'在场').status,'no-material');
  assert.equal(cellFor(field,'在场').value,null);
  assert.equal(cellFor(field,'在场').denominator,0);
  assert.equal(cellFor(field,'离场').referenceCount,1,'duplicate, outside-event and interpretive notes do not create more counted passages');
  assert.equal(cellFor(field,'离场').sceneCount,1);
  assert.equal(cellFor(field,'离场').fieldNoteReferenceCount,1);
  assert.equal(cellFor(field,'离场').transcriptReferenceCount,0);
  assert.equal(cellFor(field,'离场').value,1);
  assert.equal(cellFor(field,'离场').denominator,1);

  const refs = querySceneMatrix(snapshot,{conditionName:'负责人',codeIds:['topic'],metric:'references'});
  assert.equal(cellFor(refs,'离场').value,2);
  assert.equal(cellFor(refs,'离场').denominator,null);
  assert.equal(cellFor(refs,'离场').status,'match');

  const both = querySceneMatrix(snapshot,{conditionName:'负责人',codeIds:['topic'],sourceRole:'all',metric:'references'});
  assert.equal(cellFor(both,'离场').value,3);
  assert.equal(cellFor(both,'离场').denominator,null);
  assert.equal(cellFor(both,'离场').sceneCount,1);
  assert.equal(cellFor(both,'离场').transcriptReferenceCount,2);
  assert.equal(cellFor(both,'离场').fieldNoteReferenceCount,1);
  assert.equal(cellFor(both,'在场').status,'zero','eligible transcript scenes without matching references are zero, not no-material');
  assert.equal(cellFor(both,'在场').denominator,null,'reference metric never has a scene denominator');
});

test('condition-only rows reject legacy speaker and attribute dimensions and normalize query output', () => {
  const snapshot = example();
  for (const args of [
    {mode:'case', codeIds:['topic']},
    {mode:'attribute', attribute:'组', codeIds:['topic']},
    {mode:'case'},
    {mode:'anything'},
    {metric:'people', codeIds:['topic']},
    {attribute:'组', codeIds:['topic']},
    {caseIds:['a'], conditionName:'负责人', codeIds:['topic']},
    {caseIds:[], codeIds:['topic']},
  ]) {
    assert.throws(() => querySceneMatrix(snapshot, args), {code:'INVALID_SCENE_QUERY'}, JSON.stringify(args));
  }
  const explicit = querySceneMatrix(snapshot,{mode:'condition',conditionName:'负责人',codeIds:['topic']});
  const implicit = querySceneMatrix(snapshot,{conditionName:'负责人',codeIds:['topic']});
  assert.deepEqual(explicit, implicit,'mode=condition is a compatibility no-op and omitted from the query');
  assert.deepEqual(Object.keys(explicit.query).sort(), ['codeIds','conditionName','metric','scope','sourceRole'].sort());
  assert.equal(explicit.query.metric,'scenes');
  assert.equal(explicit.query.scope,'configured');
  assert.equal(explicit.query.sourceRole,'transcript');
  assert.ok(!('mode' in explicit.query) && !('attribute' in explicit.query) && !('caseIds' in explicit.query));
  assert.deepEqual(explicit.rows.map(row => row.id), querySceneMatrix(snapshot,{conditionName:'负责人',codeIds:['topic']}).rows.map(row => row.id));
});

test('condition name and value defaults stay explicit when omitted or unmatched', () => {
  const snapshot = example();
  const defaulted = querySceneMatrix(snapshot,{codeIds:['topic']});
  assert.equal(defaulted.query.conditionName,'负责人','the lexicographically first confirmed condition name is the default');
  assert.equal(defaulted.rows.length,3);
  const noConditions = querySceneMatrix(snapshot,{sceneIds:['three'],codeIds:['topic']});
  assert.ok(!('conditionName' in noConditions.query));
  assert.deepEqual(noConditions.rows.map(row => [row.value, row.label]), [[null,'全部场景']]);
  const unknown = querySceneMatrix(snapshot,{conditionName:'负责人',conditionValue:null,codeIds:['topic']});
  assert.equal(unknown.query.conditionName,'负责人');
  assert.equal(unknown.query.conditionValue,null);
  assert.deepEqual(unknown.rows.map(row => [row.value, row.label]), [[null,'条件未记录']]);
  assert.equal(cellFor(unknown,null).status,'zero');
  const absent = querySceneMatrix(snapshot,{conditionName:'负责人',conditionValue:'不会出现',codeIds:['topic']});
  assert.equal(absent.rows.length,0);
  assert.equal(absent.cells.length,0);
});

test('legacy caseReferences and missing cases are ignored without attribution output', () => {
  const legacy = structuredClone(example());
  legacy.caseReferences.push({id:'stale', caseId:'missing', documentId:'missing', start:0, end:1, quote:'x', sha256:'0'.repeat(64)});
  const clean = structuredClone(legacy);
  delete clean.caseReferences;
  const matrix = querySceneMatrix(legacy,{conditionName:'负责人',codeIds:['topic']});
  assert.deepEqual(querySceneMatrix(clean,{conditionName:'负责人',codeIds:['topic']}), matrix,
    'legacy attribution entries (even malformed ones) must neither validate nor influence results');

  const withoutCases = structuredClone(clean);
  delete withoutCases.cases;
  const cleanBoth = querySceneMatrix(clean,{conditionName:'负责人',codeIds:['topic','parent']});
  const bare = querySceneMatrix(withoutCases,{conditionName:'负责人',codeIds:['topic','parent']});
  assert.deepEqual(bare.rows, cleanBoth.rows);
  assert.deepEqual(bare.cells, cleanBoth.cells);
  assert.deepEqual(bare.query, cleanBoth.query);

  const listed = listScenes(legacy,{status:'confirmed',limit:2});
  const context = readSceneContext(legacy,{sceneId:'two',contextTurns:1,snapshotSha256:listed.snapshotSha256});
  const turnKeys = ['citation','end','firstLine','kind','label','lastLine','position','start'];
  for (const turn of context.items.filter(item => item.kind==='turn')) {
    assert.deepEqual(Object.keys(turn).sort(), [...turnKeys].sort());
    assert.ok(!('caseIds' in turn) && !('assignments' in turn) && !('assignmentTotal' in turn));
  }
  const rowId = matrix.rows.find(row => row.value==='离场').id;
  const request = {query:matrix.query,rowId,codeId:'topic',snapshotSha256:matrix.snapshotSha256,querySha256:matrix.querySha256,limit:1};
  const cell = readSceneCell(legacy,request);
  assert.deepEqual(Object.keys(cell.cell).sort(),
    ['codeId','denominator','eligibleSceneCount','fieldNoteReferenceCount','referenceCount','rowId','sceneCount','status','transcriptReferenceCount','value'].sort());
  assert.ok(!('caseIds' in cell.items[0]));
});

test('context and cell evidence are bound to deterministic inputs and page through clipped matches', () => {
  const snapshot = example();
  const listed = listScenes(snapshot,{status:'confirmed',limit:2});
  assert.equal(listed.total,3);
  assert.equal(listed.nextOffset,2);
  const context = readSceneContext(snapshot,{sceneId:'two',contextTurns:1,snapshotSha256:listed.snapshotSha256});
  assert.equal(context.items.find(item => item.kind==='note' && item.note.id==='elsewhere').note.target,'other');
  assert.equal(context.items.find(item => item.kind==='comparison').comparison.outcome,'partial');
  const turns = context.items.filter(item => item.kind==='turn');
  assert.equal(turns.find(item => item.position==='before').citation.quote,'报销怎么走？');
  const inside = turns.find(item => item.position==='inside');
  assert.equal(inside.label,'甲');
  assert.equal(inside.citation.quote,'要跑三趟才办完。');
  assert.equal(turns.find(item => item.position==='after').label,'乙');

  const matrix = querySceneMatrix(snapshot,{conditionName:'负责人',codeIds:['topic']});
  const rowId = matrix.rows.find(row => row.value==='离场').id;
  const request = {query:matrix.query,rowId,codeId:'topic',snapshotSha256:matrix.snapshotSha256,querySha256:matrix.querySha256,limit:1};
  const first = readSceneCell(snapshot,request);
  assert.equal(first.items[0].citation.quote,'要跑三趟');
  assert.equal(first.items[0].role,'transcript');
  const next = readSceneCell(snapshot,{...request,offset:first.nextOffset});
  assert.equal(next.items[0].citation.quote,'才办完。');
  assert.equal(next.items[0].originalRange.end > next.items[0].citation.end,true);
  assert.deepEqual(first.cell,cellFor(matrix,'离场'));
  assert.deepEqual(querySceneMatrix({...snapshot,project:{...snapshot.project,version:18}},matrix.query),matrix,
    'unrelated workspace revision changes do not change visible analysis');
  assert.throws(()=>readSceneCell({...snapshot,scenes:[]},request),{code:'STALE_SCENE_QUERY'});

  const csv = sceneMatrixCSV(matrix);
  assert.ok(csv.includes(matrix.resultSha256));
  const [header] = csv.replace(/^\ufeff/,'').split('\r\n');
  assert.equal(header, '"analysisVersion","snapshotSha256","querySha256","resultSha256","sourceRole","metric","rowId","rowLabel","codeId","codeLabel","value","denominator","status","sceneCount","referenceCount","eligibleSceneCount","transcriptReferenceCount","fieldNoteReferenceCount"');
  assert.ok(!/"(mode|personCount|eligiblePersonCount)"/.test(header));
  assert.ok(csv.includes('"transcript","scenes","'));
  assert.ok(csv.includes('"离场","topic","困难","1","1","match","1","2","1","2","0"'));
});
