import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStructureVisualization as build } from '../src/analysis/structure-visualizations.mjs';

const fixture=()=>({schemaVersion:1,project:{id:'synthetic',name:'虚构',version:1},coordinateSystem:{unit:'utf16-code-unit',interval:'half-open'},origin:{kind:'synthetic',adapter:'fixture'},sources:[{id:'s1',name:'访谈<一>',version:1,text:'abcdefghij'},{id:'s2',name:'访谈二',version:1,text:'abcdefghij'}],codes:[{id:'p',name:'父',parentId:null},{id:'c',name:'子',parentId:'p'},{id:'g',name:'孙',parentId:'c'},{id:'z',name:'无引用',parentId:null}],references:[{id:'r1',sourceId:'s1',codeId:'p',start:0,end:1},{id:'r2',sourceId:'s1',codeId:'c',start:1,end:2},{id:'r3',sourceId:'s2',codeId:'c',start:1,end:2},{id:'r4',sourceId:'s2',codeId:'g',start:2,end:3}],cases:[]});
const node=(v,id)=>v.data.nodes.find(x=>x.id===id);

test('hierarchy keeps direct references separate and accumulates each descendant exactly once',()=>{
  for(const kind of ['treemap','sunburst']){
    const result=build(fixture(),{kind});
    assert.equal(result.data.total,4);
    assert.deepEqual([node(result,'p').direct,node(result,'p').aggregate],[1,4]);
    assert.deepEqual([node(result,'c').direct,node(result,'c').aggregate],[2,3]);
    assert.deepEqual([node(result,'g').direct,node(result,'g').aggregate],[1,1]);
    assert.deepEqual([node(result,'z').direct,node(result,'z').aggregate],[0,0]);
    assert.deepEqual(result.manifest.referenceIds,['r1','r2','r3','r4']);
    assert.match(result.svg,/直接引用/);
    assert.ok(!/NaN|Infinity/.test(result.svg));
  }
});

test('selection reconnects descendants, excludes omitted codes and scopes source references',()=>{
  const r=build(fixture(),{kind:'treemap',sourceIds:['s2'],codeIds:['p','g']});
  assert.equal(node(r,'g').parentId,'p');
  assert.equal(node(r,'p').aggregate,1);
  assert.equal(r.data.total,1);
  assert.deepEqual(r.manifest.referenceIds,['r4']);
  assert.deepEqual(r.manifest.query.sourceIds,['s2']);
});

test('comparison and explore derive real direct association and cite exact references',()=>{
  const c=build(fixture(),{kind:'comparison',itemType:'code',itemIds:['c','p']});
  assert.deepEqual(c.data.items.map(x=>x.id),['c','p']);
  const s1=c.data.neighbors.find(x=>x.id==='s1');
  assert.deepEqual(s1.values.map(x=>x.referenceIds),[['r2'],['r1']]);
  const s2=c.data.neighbors.find(x=>x.id==='s2');
  assert.deepEqual(s2.values.map(x=>x.count),[1,0]);
  const e=build(fixture(),{kind:'explore',focusType:'source',focusId:'s1'});
  assert.deepEqual(e.data.neighbors.map(x=>x.id),['c','p']);
  assert.deepEqual(e.data.neighbors[0].values[0].referenceIds,['r2']);
  assert.match(e.manifest.rule,/不代表因果或语义相似度/);
});

test('empty selection and zero references are explicit and do not manufacture values',()=>{
  for(const kind of ['treemap','sunburst']) {
    const r=build(fixture(),{kind,sourceIds:[]});assert.equal(r.data.total,0);assert.match(r.svg,/没有正式编码引用/);
  }
  const r=build(fixture(),{kind:'explore',focusType:'code',focusId:'z'});
  assert.equal(r.data.neighbors.length,0);assert.match(r.svg,/没有正式编码关联/);
});

test('SVG safely escapes hostile names, metadata and malformed XML characters',()=>{
  const f=fixture(); f.codes[0].name='<script>"&\u0001\ud800';
  const r=build(f,{kind:'treemap'});
  assert.ok(!r.svg.includes('<script>'));assert.ok(!r.svg.includes('\u0001'));assert.ok(!r.svg.includes('\ud800'));
  assert.match(r.svg,/&lt;script&gt;/);
});

test('validated IDs, mutually exclusive options, and resource limits reject invalid requests',()=>{
  assert.throws(()=>build(fixture(),{kind:'treemap',codeIds:['bad']}),{code:'INVALID_QUERY'});
  assert.throws(()=>build(fixture(),{kind:'comparison',itemType:'code',itemIds:['p','p']}),{code:'INVALID_QUERY'});
  assert.throws(()=>build(fixture(),{kind:'explore',focusType:'code',focusId:'p',codeIds:['c']}),{code:'INVALID_QUERY'});
  assert.throws(()=>build(fixture(),{kind:'treemap',itemIds:['p','c']}),{code:'INVALID_QUERY'});
  assert.throws(()=>build(fixture(),{kind:'not-a-chart'}),{code:'INVALID_QUERY'});
  const f=fixture();f.codes=[];for(let i=0;i<26;i++)f.codes.push({id:`n${i}`,name:`${i}`,parentId:i?`n${i-1}`:null});f.references=[{id:'r',sourceId:'s1',codeId:'n25',start:0,end:1}];
  assert.throws(()=>build(f,{kind:'sunburst'}),{code:'ANALYSIS_LIMIT'});
  assert.equal(build(f,{kind:'treemap'}).data.total,1);
});

test('canonical inputs produce repeatable SVG and source-bound hashes',()=>{
  const f=fixture(),reverse=structuredClone(f);reverse.sources.reverse();reverse.codes.reverse();reverse.references.reverse();
  const a=build(f,{kind:'treemap',sourceIds:['s2','s1']}),b=build(reverse,{kind:'treemap',sourceIds:['s1','s2']});
  assert.deepEqual(a,b);assert.match(a.manifest.snapshotSha256,/^[a-f0-9]{64}$/);
  reverse.sources[0].text='changed';assert.notEqual(build(reverse,{kind:'treemap'}).manifest.snapshotSha256,a.manifest.snapshotSha256);
});

test('sunburst labels the otherwise blank portion representing parent direct references',()=>{
  const r=build(fixture(),{kind:'sunburst'});
  assert.match(r.svg,/fill="#d4dce0"/);
  assert.match(r.svg,/父：自身直接引用 1/);
  assert.match(r.svg,/浅灰色为父项自身直接引用/);
  const f=fixture();f.references=f.references.filter(x=>x.codeId!=='p');
  const onlyDescendants=build(f,{kind:'sunburst'});
  assert.doesNotMatch(onlyDescendants.svg,/父：自身直接引用/);
});

test('case comparisons count direct references from explicitly linked whole sources and retain evidence',()=>{
  const f=fixture();f.cases=[{id:'ca',name:'案例 A',sourceIds:['s2','s1'],attributes:{}},{id:'cb',name:'案例 B',sourceIds:['s2'],attributes:{}},{id:'empty',name:'无资料',sourceIds:[],attributes:{}}];
  const r=build(f,{kind:'comparison',itemType:'case',itemIds:['cb','ca']});
  assert.equal(r.data.focusType,'case');
  assert.deepEqual(r.data.items.map(x=>[x.id,x.sourceIds]),[['ca',['s1','s2']],['cb',['s2']]]);
  const c=r.data.neighbors.find(x=>x.id==='c');
  assert.deepEqual(c.values,[{count:2,referenceIds:['r2','r3'],sourceIds:['s1','s2']},{count:1,referenceIds:['r3'],sourceIds:['s2']}]);
  assert.match(r.manifest.rule,/共享资料分别计入各案例/);assert.match(r.manifest.rule,/不推断说话人/);
  assert.match(r.svg,/共享资料分别计入各案例/);
});

test('case exploration intersects source/code/case selection without inferring case ownership',()=>{
  const f=fixture();f.cases=[{id:'ca',sourceIds:['s1','s2'],attributes:{}},{id:'cb',sourceIds:['s2'],attributes:{}},{id:'empty',sourceIds:[],attributes:{}}];
  let r=build(f,{kind:'explore',focusType:'case',focusId:'ca',sourceIds:['s2'],codeIds:['c'],caseIds:['ca']});
  assert.deepEqual(r.data.items[0].sourceIds,['s2']);assert.deepEqual(r.data.neighbors.map(x=>x.id),['c']);
  assert.deepEqual(r.data.neighbors[0].values[0],{count:1,referenceIds:['r3'],sourceIds:['s2']});
  assert.deepEqual(r.manifest.query.caseIds,['ca']);assert.deepEqual(r.manifest.referenceIds,['r3']);
  r=build(f,{kind:'explore',focusType:'case',focusId:'empty'});
  assert.deepEqual(r.data.neighbors,[]);assert.match(r.svg,/没有正式编码关联/);
  r=build(f,{kind:'explore',focusType:'case',focusId:'cb',sourceIds:['s1']});
  assert.deepEqual(r.data.items[0].sourceIds,[]);assert.deepEqual(r.data.neighbors,[]);
  assert.throws(()=>build(f,{kind:'explore',focusType:'case',focusId:'ca',caseIds:['cb']}),{code:'INVALID_QUERY'});
  assert.throws(()=>build(f,{kind:'explore',focusType:'case',focusId:'ca',caseIds:['missing']}),{code:'INVALID_QUERY'});
  assert.throws(()=>build(f,{kind:'explore',focusType:'source',focusId:'s1',caseIds:['ca']}),{code:'INVALID_QUERY'});
  assert.throws(()=>build(f,{kind:'treemap',caseIds:['ca']}),{code:'INVALID_QUERY'});
});
