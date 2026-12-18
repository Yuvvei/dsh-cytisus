import test from 'node:test';
import assert from 'node:assert/strict';
import { buildClusterVisualization as build } from '../src/analysis/cluster-visualizations.mjs';

const fixture=()=>({schemaVersion:1,project:{id:'p',version:1},coordinateSystem:{unit:'utf16-code-unit',interval:'half-open'},origin:{kind:'synthetic',adapter:'fixture'},sources:[{id:'s1',name:'一',version:1,text:'abcdef'},{id:'s2',name:'二',version:1,text:'abcdef'},{id:'s3',name:'三',version:1,text:'abcdef'},{id:'s4',name:'空',version:1,text:'abcdef'}],codes:[{id:'a',name:'甲'},{id:'b',name:'乙'},{id:'z',name:'空'}],references:[{id:'r1',sourceId:'s1',codeId:'a',start:0,end:1},{id:'r2',sourceId:'s1',codeId:'b',start:1,end:2},{id:'r3',sourceId:'s2',codeId:'a',start:0,end:1},{id:'r4',sourceId:'s3',codeId:'b',start:0,end:1},{id:'r5',sourceId:'s1',codeId:'a',start:2,end:3}],cases:[]});
const opts={kind:'cluster',itemType:'source'};

test('Jaccard and average linkage produce independently calculable merge distances',()=>{
  const r=build(fixture(),opts);
  assert.deepEqual(r.data.items.map(x=>x.supportIds),[['a','b'],['a'],['b'],[]]);
  assert.deepEqual(r.data.items[0].referenceIds,['r1','r2','r5']);
  assert.equal(r.data.merges.length,2);
  assert.deepEqual(r.data.merges[0].members,['s1','s2']);assert.equal(r.data.merges[0].distance,0.5);
  // d({s1,s2},s3) = (d(s1,s3)+d(s2,s3))/2 = (0.5+1)/2.
  assert.equal(r.data.merges[1].distance,0.75);
  assert.deepEqual(r.data.unclusteredIds,['s4']);
  assert.match(r.manifest.rules.presence,/不按引用次数加权/);
});

test('code clustering compares source presence, not the number of references',()=>{
  const r=build(fixture(),{kind:'cluster',itemType:'code'});
  assert.deepEqual(r.data.items.map(x=>x.supportIds),[['s1','s2'],['s1','s3'],[]]);
  assert.ok(Math.abs(r.data.merges[0].distance-2/3)<1e-12);
  assert.deepEqual(r.data.unclusteredIds,['z']);
});

test('scope selection controls all supports and excludes zero-association items',()=>{
  const r=build(fixture(),{...opts,sourceIds:['s1','s2'],codeIds:['b']});
  assert.deepEqual(r.data.items.map(x=>x.supportIds),[['b'],[]]);
  assert.deepEqual(r.data.unclusteredIds,['s2']);assert.equal(r.data.merges.length,0);assert.equal(r.data.root,'s1');
  assert.deepEqual(r.manifest.referenceIds,['r2']);
});

test('empty sets, zero or one object are explicit and finite',()=>{
  let r=build(fixture(),{...opts,sourceIds:[]});assert.equal(r.data.root,null);assert.match(r.svg,/均无可用于聚类/);
  r=build(fixture(),{...opts,codeIds:[]});assert.deepEqual(r.data.unclusteredIds,['s1','s2','s3','s4']);assert.equal(r.data.merges.length,0);
  r=build(fixture(),{...opts,sourceIds:['s1']});assert.equal(r.data.root,'s1');assert.ok(!/NaN|Infinity/.test(r.svg));
});

test('stable ties and hashes under input permutation, including hostile SVG text',()=>{
  const f=fixture();f.sources[0].name='<script>"&\u0001\ud800';
  const g=structuredClone(f);g.sources.reverse();g.codes.reverse();g.references.reverse();
  const a=build(f,opts),b=build(g,opts);assert.deepEqual(a,b);
  assert.ok(!a.svg.includes('<script>'));assert.ok(!a.svg.includes('\u0001'));assert.ok(!a.svg.includes('\ud800'));assert.match(a.svg,/&lt;script&gt;/);
  assert.match(a.manifest.snapshotSha256,/^[a-f0-9]{64}$/);
});

test('cluster IDs cannot collide with user-supplied IDs',()=>{
  const f=fixture();f.sources[0].id='merge:1';for(const ref of f.references)if(ref.sourceId==='s1')ref.sourceId='merge:1';
  const r=build(f,opts);assert.notEqual(r.data.merges[0].id,'merge:1');assert.ok(r.svg.endsWith('</svg>'));
});

test('invalid requests and size limits fail clearly',()=>{
  assert.throws(()=>build(fixture(),{kind:'cluster',itemType:'other'}),{code:'INVALID_QUERY'});
  assert.throws(()=>build(fixture(),{...opts,sourceIds:['bad']}),{code:'INVALID_QUERY'});
  assert.throws(()=>build(fixture(),{...opts,scope:'aggregate'}),{code:'INVALID_QUERY'});
  const f=fixture();f.sources=Array.from({length:61},(_,i)=>({id:`s${i}`,version:1,text:'x'}));f.references=[];
  assert.throws(()=>build(f,opts),{code:'ANALYSIS_LIMIT'});
});

test('static dendrogram shows a 0–1 distance scale with exact tick positions',()=>{
  const r=build(fixture(),opts);
  assert.match(r.svg,/Jaccard 距离<\/text>/);
  for(const [value,x] of [[0,265],[0.25,430],[0.5,595],[0.75,760],[1,925]]) assert.match(r.svg,new RegExp(`<text x="${x}"[^>]*>${value}<\\/text>`));
  // The fixture merges at .5 and .75, so their dendrogram verticals match ticks.
  assert.match(r.svg,/H 595 V/);assert.match(r.svg,/H 760 V/);
});
