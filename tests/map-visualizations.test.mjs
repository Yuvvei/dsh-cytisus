import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMapVisualization } from '../src/analysis/map-visualizations.mjs';
const fixture=()=>({schemaVersion:1,coordinateSystem:{unit:'utf16-code-unit',interval:'half-open'},project:{id:'p',name:'合成',version:1},origin:{kind:'synthetic',adapter:'test'},sources:[{id:'s1',name:'访谈甲',version:1,text:'abcdef'},{id:'s2',name:'访谈乙',version:1,text:'ghijkl'}],codes:[{id:'c1',name:'支持'},{id:'c2',name:'挑战'}],references:[{id:'r1',sourceId:'s1',codeId:'c1',start:0,end:2},{id:'r2',sourceId:'s1',codeId:'c1',start:2,end:4},{id:'r3',sourceId:'s2',codeId:'c2',start:0,end:3}],cases:[{id:'person1',name:'受访者',sourceIds:['s1'],attributes:{}}]});

test('手动思维图保留真实绑定、未绑定解释和父子结构',()=>{
 const raw=fixture(),copy=structuredClone(raw),options={kind:'mindmap',nodes:[{id:'a',label:'课堂体验'},{id:'b',label:'支持',parentId:'a',codeId:'c1'},{id:'c',label:'访谈',parentId:'a',sourceId:'s1'}]};
 const result=buildMapVisualization(raw,options); assert.deepEqual(raw,copy); assert.equal(result.data.edges.length,2);
 assert.match(result.data.nodes.find(x=>x.id==='a').provenance,/人工解释/); assert.equal(result.data.nodes.find(x=>x.id==='b').codeId,'c1');
 assert.match(result.data.edges[0].provenance,/不表示因果/); assert.match(result.svg,/marker-end/);
 assert.match(result.svg,/关系列表/); assert.match(result.svg,/N01 课堂体验 → N03 访谈/);
 assert.deepEqual(result,buildMapVisualization(raw,{...options,nodes:[...options.nodes].reverse()}));
});

test('关系较多时保留清晰列表而非生成难以辨认的连线',()=>{
 const nodes=Array.from({length:23},(_,i)=>({id:`n${String(i).padStart(2,'0')}`,label:`节点${i}`}));
 const edges=nodes.slice(1).map(node=>({from:'n00',to:node.id,label:'联系'}));
 const result=buildMapVisualization(fixture(),{kind:'conceptmap',nodes,edges});
 assert.equal(result.data.edges.length,22); assert.match(result.svg,/关系较多，已省略图中连线/); assert.doesNotMatch(result.svg,/marker-end="url\(#arrow\)"/);
 assert.match(result.svg,/N01 节点0 → N23 节点22/);
});

test('概念图保留人工文字，转义恶意内容且不伪造证据',()=>{
 const result=buildMapVisualization(fixture(),{kind:'conceptmap',nodes:[{id:'a',label:'<script>'},{id:'b',label:'&对照'}],edges:[{from:'a',to:'b',label:'假设 <因果>'}]});
 assert.equal(result.data.edges[0].label,'假设 <因果>'); assert.match(result.data.edges[0].provenance,/人工解释/);
 assert.ok(!result.svg.includes('<script>')); assert.match(result.svg,/&lt;script&gt;/); assert.match(result.svg,/&lt;因果&gt;/); assert.match(result.svg,/&amp;对照/);
 assert.match(result.manifest.rules.persistence,/不自动保存/);
});

test('项目图仅按正式引用及真实案例资料链接建立边并提供引用 ID',()=>{
 const result=buildMapVisualization(fixture(),{kind:'projectmap',sourceIds:['s1'],codeIds:['c1','c2']});
 assert.deepEqual(result.data.nodes.map(n=>n.id),['case:person1','code:c1','code:c2','source:s1']);
 const coding=result.data.edges.find(e=>e.type==='formal-coding'); assert.equal(coding.referenceCount,2); assert.deepEqual(coding.referenceIds,['r1','r2']);
 assert.deepEqual(result.data.edges.find(e=>e.type==='case-source'),{from:'case:person1',to:'source:s1',label:'案例关联资料',type:'case-source',caseId:'person1',sourceId:'s1'});
 assert.equal(result.data.edges.length,2); assert.match(result.manifest.rules.projectmap,/不计待审/);
 assert.equal(buildMapVisualization(fixture(),{kind:'projectmap',sourceIds:[],codeIds:[]}).data.nodes.length,0);
});

test('拒绝重复、悬空、自指、循环、未知绑定及非法大小',()=>{
 const raw=fixture(), make=nodes=>({kind:'mindmap',nodes});
 assert.throws(()=>buildMapVisualization(raw,make([{id:'x',label:'x'},{id:'x',label:'again'}])),{code:'INVALID_QUERY'});
 assert.throws(()=>buildMapVisualization(raw,make([{id:'x',label:'x',parentId:'missing'}])),{code:'INVALID_QUERY'});
 assert.throws(()=>buildMapVisualization(raw,make([{id:'x',label:'x',parentId:'x'}])),{code:'INVALID_QUERY'});
 assert.throws(()=>buildMapVisualization(raw,make([{id:'x',label:'x',parentId:'y'},{id:'y',label:'y',parentId:'x'}])),{code:'INVALID_QUERY'});
 assert.throws(()=>buildMapVisualization(raw,make([{id:'x',label:'x',sourceId:'missing'}])),{code:'INVALID_QUERY'});
 assert.throws(()=>buildMapVisualization(raw,{kind:'conceptmap',nodes:[{id:'a',label:'a'},{id:'b',label:'b'}],edges:[{from:'a',to:'b'},{from:'a',to:'b'}]}),{code:'INVALID_QUERY'});
 assert.throws(()=>buildMapVisualization(raw,{kind:'projectmap',sourceIds:['missing']}),{code:'INVALID_QUERY'});
 assert.throws(()=>buildMapVisualization(raw,make(Array.from({length:101},(_,i)=>({id:`n${i}`,label:'x'})))),{code:'INVALID_QUERY'});
});

test('哈希反映范围和快照变化，格式化不影响输入排序',()=>{
 const raw=fixture(),a=buildMapVisualization(raw,{kind:'projectmap',sourceIds:['s2','s1'],codeIds:['c2','c1']}), b=buildMapVisualization(raw,{kind:'projectmap',sourceIds:['s1','s2'],codeIds:['c1','c2']});
 assert.deepEqual(a,b); const c=buildMapVisualization(raw,{kind:'projectmap',sourceIds:['s1'],codeIds:['c1']}); assert.notEqual(a.manifest.queryHash,c.manifest.queryHash);
 raw.sources[0].text+='z'; assert.notEqual(c.manifest.snapshotHash,buildMapVisualization(raw,{kind:'projectmap',sourceIds:['s1'],codeIds:['c1']}).manifest.snapshotHash);
});
