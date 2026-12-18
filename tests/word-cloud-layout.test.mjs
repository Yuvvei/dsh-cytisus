import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWordVisualization, layoutWordCloud } from '../src/analysis/word-visualizations.mjs';

const snapshot = { schemaVersion: 1, coordinateSystem: {unit:'utf16-code-unit',interval:'half-open'}, project:{id:'p',name:'图',version:1}, origin:{kind:'synthetic',adapter:'test'}, sources:[{id:'s',name:'文本',version:1,text:'苹果 苹果 苹果 香蕉 香蕉 西瓜'}], codes:[], references:[], cases:[] };

test('词云保留完整词语和精确次数，频率越高字号越大颜色越深', () => {
  const result = buildWordVisualization(snapshot, {kind:'wordcloud', layout:'cloud'});
  assert.match(result.svg, /<title>苹果；3 次<\/title>/);
  const cloud = layoutWordCloud(result.data.entries);
  assert.ok(cloud.words[0].size > cloud.words[1].size);
  const rgb = item => item.color.match(/\d+/g).map(Number);
  assert.ok(rgb(cloud.words[0])[0] < rgb(cloud.words[1])[0]);
  assert.deepEqual(cloud, layoutWordCloud(result.data.entries));
  assert.notEqual(result.manifest.queryHash, buildWordVisualization(snapshot, {kind:'wordcloud',layout:'frequency'}).manifest.queryHash);
  const frequency = buildWordVisualization(snapshot, {kind:'wordcloud',layout:'frequency'});
  assert.match(frequency.svg, /<title>苹果；3 次<\/title>/);
  assert.match(frequency.svg, /3 次<\/text>/);
});

test('词云在 100 个长词下有界完成、没有丢词或重叠', () => {
  const entries = Array.from({length:100}, (_, i) => ({word: `支持材料案例研究分析讨论${i}`, count:100-i}));
  const {words,height}=layoutWordCloud(entries);
  assert.equal(words.length,entries.length);
  for (const [i,a] of words.entries()) {
    assert.ok(a.x >= 0 && a.x+a.w <= 1000 && a.y >= 76 && a.y+a.h <= height);
    for (const b of words.slice(i+1)) assert.ok(a.x+a.w <= b.x || b.x+b.w <= a.x || a.y+a.h <= b.y || b.y+b.h <= a.y);
  }
});

test('词频排名前三为橙色，其余为灰色，两类图均按词频加深', () => {
  const entries = [9, 7, 5, 3, 1].map((count, i) => ({ word: ['苹果','香蕉','西瓜','梨子','草莓'][i], count }));
  const cloud = layoutWordCloud(entries);
  const colors = cloud.words.map(item => item.color.match(/\d+/g).map(Number));
  assert.ok(colors.slice(0, 3).every(([r,g,b]) => r > g && g > b));
  assert.ok(colors.slice(3).every(([r,g,b]) => r === g && g === b));
  assert.ok(colors[0][0] < colors[1][0] && colors[1][0] < colors[2][0]);
  assert.ok(colors[3][0] < colors[4][0]);
  const raw = structuredClone(snapshot);
  raw.sources[0].text = entries.map(entry => `${entry.word} `.repeat(entry.count)).join('');
  for (const layout of ['cloud', 'frequency']) {
    const result = buildWordVisualization(raw, {kind:'wordcloud',layout});
    assert.equal(result.data.entries.length, 5);
    for (const item of result.data.entries.slice(0, 3)) {
      const found = result.svg.match(new RegExp(`style="fill:rgb\\((\\d+),(\\d+),(\\d+)\\)"><title>${item.word}；`));
      assert.ok(found); assert.ok(+found[1] > +found[2] && +found[2] > +found[3]);
    }
  }
});
