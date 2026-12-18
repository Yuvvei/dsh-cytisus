import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWordVisualization } from '../src/analysis/word-visualizations.mjs';
const fixture = () => ({ schemaVersion: 1, coordinateSystem: {unit:'utf16-code-unit',interval:'half-open'}, project:{id:'p',name:'虚构',version:1}, origin:{kind:'synthetic',adapter:'test'}, sources:[{id:'s1',name:'访谈1',version:1,text:'😀 苹果 apple APPLE 苹果 <script>'},{id:'s2',name:'访谈2',version:1,text:'苹果 apple，支持。'}], codes:[], references:[], cases:[] });

test('词频按实际词次统计并记录每处原文 UTF-16 坐标与哈希', () => {
  const raw=fixture(), backup=structuredClone(raw), result=buildWordVisualization(raw,{kind:'wordcloud',stopWords:['SCRIPT'],stopCategories:[]});
  assert.deepEqual(raw,backup);
  const apple=result.data.entries.find(x=>x.word==='apple'); assert.equal(apple.count,3);
  assert.equal(result.data.entries.find(x=>x.word==='苹果').count,3);
  assert.equal(result.data.entries.some(x=>x.word==='script'),false);
  for(const entry of result.data.entries) for(const p of entry.positions) {const s=raw.sources.find(x=>x.id===p.sourceId); assert.equal(s.text.slice(p.start,p.end),p.text); assert.match(p.sourceSha256,/^[a-f0-9]{64}$/);}
  assert.equal(result.data.entries.find(x=>x.word==='苹果').positions[0].start,3);
  assert.match(result.manifest.rules.tokenizer,/Segmenter/); assert.match(result.manifest.rules.note,/统计规则/);
  assert.deepEqual(result,buildWordVisualization(raw,{kind:'wordcloud',stopWords:['script'],stopCategories:[]}));
  assert.match(result.svg,/font-size="30"[^>]*><title>apple；3 次/);
  assert.match(result.svg,/font-size="15"[^>]*><title>支持；1 次/);
});

test('词树仅逐字匹配，保留表情邻近范围以及准确上下文',()=>{
 const raw=fixture(); const result=buildWordVisualization(raw,{kind:'wordtree',sourceIds:['s1'],term:'苹果',contextLength:2,maxWords:1});
 assert.equal(result.data.count,2); assert.equal(result.data.displayedCount,1); assert.equal(result.data.truncated,true);
 const [a,b]=result.data.matches; assert.deepEqual([a.start,a.end,a.text],[3,5,'苹果']); assert.equal(a.left,' '); assert.equal(a.right,' a');
 assert.equal(raw.sources[0].text.slice(b.start,b.end),'苹果'); assert.match(result.svg,/逐字匹配/);
 assert.equal(buildWordVisualization(raw,{kind:'wordtree',term:'missing'}).data.count,0);
});

test('SVG 安全转义、筛选资料且快照与条件哈希反映变更',()=>{
 const raw=fixture(); raw.sources[0].text='恶意 <script> & script';
 const one=buildWordVisualization(raw,{kind:'wordtree',sourceIds:['s1'],term:'<script>'});
 assert.ok(!one.svg.includes('<script>')); assert.match(one.svg,/&lt;script&gt;/); assert.equal(one.data.count,1);
 const two=buildWordVisualization(raw,{kind:'wordtree',sourceIds:['s1'],term:'script'});
 assert.notEqual(one.manifest.queryHash,two.manifest.queryHash);
 raw.sources[0].text+='x'; assert.notEqual(one.manifest.snapshotHash,buildWordVisualization(raw,{kind:'wordtree',sourceIds:['s1'],term:'script'}).manifest.snapshotHash);
 assert.deepEqual(buildWordVisualization(raw,{kind:'wordcloud',sourceIds:[]}).data.entries,[]);
});

test('拒绝错误查询、过期哈希及过大输入，且完整词频不因展示上限改变',()=>{
 const raw=fixture(); assert.throws(()=>buildWordVisualization(raw,{kind:'bad'}),{code:'INVALID_QUERY'});
 assert.throws(()=>buildWordVisualization(raw,{kind:'wordtree',term:''}),{code:'INVALID_QUERY'});
 assert.throws(()=>buildWordVisualization(raw,{kind:'wordcloud',sourceIds:['missing']}),{code:'INVALID_QUERY'});
 assert.throws(()=>buildWordVisualization(raw,{kind:'wordcloud',maxWords:101}),{code:'INVALID_QUERY'});
 raw.sources[0].sha256='fake'; assert.throws(()=>buildWordVisualization(raw,{kind:'wordcloud'}),{code:'STALE_SNAPSHOT'});
 delete raw.sources[0].sha256; raw.sources[0].text='a '.repeat(100001); assert.throws(()=>buildWordVisualization(raw,{kind:'wordcloud'}),{code:'ANALYSIS_LIMIT'});
 const small=buildWordVisualization(fixture(),{kind:'wordcloud',maxWords:1,stopCategories:[]}); assert.equal(small.data.entries[0].count,3); assert.equal(small.data.truncated,true);
});

test('词树按上下文路径合并共享分支，分支计数能追到每次匹配',()=>{
 const raw=fixture(); raw.sources=[{id:'s',version:1,text:'参与 学习 小组。参与 学习 小组。参与 学习 任务。'}];
 const result=buildWordVisualization(raw,{kind:'wordtree',term:'参与',contextLength:7,maxWords:10});
 assert.equal(result.data.count,3);
 assert.deepEqual(result.data.branches.map(b=>b.count),[2,1]);
 for (const b of result.data.branches) for (const i of b.matchIndexes) assert.equal(result.data.matches[i].text,'参与');
 assert.match(result.svg,/学习 \(3\)/);
 assert.match(result.svg,/wordTreeBranches/);
 const limited=buildWordVisualization(raw,{kind:'wordtree',term:'参与',contextLength:7,maxWords:1});
 assert.equal(limited.data.truncated,true); assert.equal(limited.data.count,3); assert.equal(limited.data.branches.length,2);
});


test('词长筛选按字素簇统计且保留原文 UTF-16 范围',()=>{
 const raw=fixture(); raw.sources=[{id:'s',version:1,text:'😀 我 吧 支持 支持 数据 x e\u0301 𠀀'}];
 const filtered=buildWordVisualization(raw,{kind:'wordcloud'});
 assert.equal(filtered.manifest.query.minWordLength,2);
 assert.ok(filtered.data.entries.some(e=>e.word==='支持'));
 assert.ok(!filtered.data.entries.some(e=>['我','吧','x','e\u0301','𠀀'].includes(e.word)));
 const one=buildWordVisualization(raw,{kind:'wordcloud',minWordLength:1,maxWordLength:1,stopCategories:[]});
 assert.ok(one.data.entries.some(e=>e.word==='我'));
 assert.ok(one.data.entries.some(e=>e.word==='e\u0301'));
 assert.ok(one.data.entries.some(e=>e.word==='𠀀'));
 assert.ok(!one.data.entries.some(e=>e.word==='支持'));
 for(const entry of one.data.entries) for(const pos of entry.positions) assert.equal(raw.sources[0].text.slice(pos.start,pos.end),pos.text);
 assert.throws(()=>buildWordVisualization(raw,{kind:'wordcloud',minWordLength:3,maxWordLength:2}),{code:'INVALID_QUERY'});
 assert.throws(()=>buildWordVisualization(raw,{kind:'wordcloud',minWordLength:0}),{code:'INVALID_QUERY'});
 assert.notEqual(one.manifest.queryHash,filtered.manifest.queryHash);
});


test('默认停用分类、逐词保留和自定义停用词均可追溯',()=>{
 const raw=fixture(); raw.sources=[{id:'s',version:1,text:'我们 觉得 照护 照护 因为 123 apple 吧'}];
 const result=buildWordVisualization(raw,{kind:'wordcloud',minWordLength:1});
 assert.deepEqual(result.data.entries.map(e=>e.word),['照护']);
 assert.equal(result.data.filtered.categories.pronoun,1);
 assert.equal(result.data.filtered.categories.subjective,1);
 assert.equal(result.data.filtered.categories.connector,1);
 assert.equal(result.data.filtered.categories.number,1);
 assert.equal(result.data.filtered.categories.foreign,1);
 assert.equal(result.data.filtered.categories.particle,1);
 assert.equal(result.data.totalTokens,8);
 assert.equal(result.manifest.query.stopCategories.length,6);
 const keep=buildWordVisualization(raw,{kind:'wordcloud',minWordLength:1,keepWords:['觉得','APPLE']});
 assert.ok(keep.data.entries.some(e=>e.word==='觉得'));
 assert.ok(keep.data.entries.some(e=>e.word==='apple'));
 assert.notEqual(result.manifest.queryHash,keep.manifest.queryHash);
 const custom=buildWordVisualization(raw,{kind:'wordcloud',minWordLength:1,keepWords:['觉得'],stopWords:['觉得']});
 assert.ok(!custom.data.entries.some(e=>e.word==='觉得'));
 assert.equal(custom.data.filtered.stopWords,1);
 const bypassLength=buildWordVisualization(raw,{kind:'wordcloud',keepWords:['吧']});
 assert.ok(!bypassLength.data.entries.some(e=>e.word==='吧'));
 const all=buildWordVisualization(raw,{kind:'wordcloud',minWordLength:1,stopCategories:[]});
 assert.ok(all.data.entries.some(e=>e.word==='我们'));
 assert.ok(all.data.entries.some(e=>e.word==='123'));
 assert.throws(()=>buildWordVisualization(raw,{kind:'wordcloud',stopCategories:['wrong']}),{code:'INVALID_QUERY'});
});


test('常见人称所有格默认过滤且可按词保留',()=>{
 const raw=fixture();raw.sources=[{id:'s',version:1,text:'我的 你的 他的 她的 它的 我们的 你们的 他们的 照护'}];
 const result=buildWordVisualization(raw,{kind:'wordcloud'});
 assert.deepEqual(result.data.entries.map(e=>e.word),['照护']);
 assert.equal(result.data.filtered.categories.pronoun,8);
 const keep=buildWordVisualization(raw,{kind:'wordcloud',keepWords:['我的']});
 assert.ok(keep.data.entries.some(e=>e.word==='我的'));
});


test('数字分类过滤含“一”的完整分词，并支持分类关闭和逐词豁免',()=>{
 const raw=fixture();raw.sources=[{id:'s',version:1,text:'一个 一些 一种 一个人 唯一 照护'}];
 // 验证当前分词器的实际切分，尤其“一个人”并不一定是单词。
 const pieces=[...new Intl.Segmenter('zh',{granularity:'word'}).segment(raw.sources[0].text)].filter(x=>x.isWordLike).map(x=>x.segment);
 assert.deepEqual(pieces,['一个','一些','一种','一个','人','唯一','照护']);
 const options={kind:'wordcloud',minWordLength:1,stopCategories:['number']};
 const result=buildWordVisualization(raw,options);
 assert.deepEqual(result.data.entries.map(e=>e.word),['人','照护']);
 assert.equal(result.data.filtered.categories.number,5);
 assert.match(result.manifest.rules.stopCategoryRules,/含“一”/);
 const disabled=buildWordVisualization(raw,{...options,stopCategories:[]});
 for(const word of ['一个','一些','一种','唯一']) assert.ok(disabled.data.entries.some(e=>e.word===word));
 assert.equal(disabled.data.entries.find(e=>e.word==='一个').count,2);
 const keep=buildWordVisualization(raw,{...options,keepWords:['一个']});
 assert.equal(keep.data.entries.find(e=>e.word==='一个').count,2);
 assert.equal(keep.data.filtered.categories.number,3);
 const custom=buildWordVisualization(raw,{...options,keepWords:['一个'],stopWords:['一个']});
 assert.ok(!custom.data.entries.some(e=>e.word==='一个'));
 assert.equal(custom.data.filtered.stopWords,2);
 const short=buildWordVisualization(raw,{...options,minWordLength:3,keepWords:['一个']});
 assert.ok(!short.data.entries.some(e=>e.word==='一个'));
 assert.notEqual(result.manifest.queryHash,keep.manifest.queryHash);
});
