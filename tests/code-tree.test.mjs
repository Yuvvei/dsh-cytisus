import test from 'node:test';
import assert from 'node:assert/strict';
import * as treeModule from '../src/ui/code-tree.mjs';
const {codeTreeRows} = treeModule;

const codes = [
  {id:'a', parentId:null, name:'一级'},
  {id:'b', parentId:'a', name:'二级'},
  {id:'c', parentId:'b', name:'目标三级'},
  {id:'d', parentId:'a', name:'同级'},
  {id:'e', parentId:null, name:'另一顶层'},
];
const ids = rows => rows.map(row => row.code.id);

test('编码树按展开状态逐级展示，折叠父级不改变子级展开状态', () => {
  const expanded = new Set(['a', 'b']);
  assert.deepEqual(ids(codeTreeRows(codes, '', new Set())), ['a', 'e']);
  assert.deepEqual(ids(codeTreeRows(codes, '', expanded)), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(ids(codeTreeRows(codes, '', new Set(['b']))), ['a', 'e']);
  assert.deepEqual(codeTreeRows(codes, '', expanded).map(row => row.depth), [0, 1, 2, 1, 0]);
});

test('搜索深层编码保留祖先，可收起结果路径且无匹配时为空', () => {
  assert.deepEqual(ids(codeTreeRows(codes, '目标', new Set())), ['a', 'b', 'c']);
  assert.deepEqual(ids(codeTreeRows(codes, '目标', new Set(), new Set(['b']))), ['a', 'b']);
  assert.deepEqual(ids(codeTreeRows(codes, '不存在', new Set())), []);
  assert.deepEqual(ids(codeTreeRows(codes, '一级', new Set())), ['a', 'b', 'c', 'd']);
});

test('深层编码无需递归调用栈', () => {
  const deep = Array.from({length: 12000}, (_, i) => ({id: String(i), parentId:i ? String(i-1) : null, name:i===11999?'目标':'编码'}));
  const rows = codeTreeRows(deep, '目标', new Set());
  assert.equal(rows.length, deep.length);
  assert.equal(rows.at(-1).depth, 11999);
});

test('窄窗缩进在指定层级后封顶，负数和非法值不影响布局', () => {
  const {codeTreeIndent, CODE_TREE_INDENT} = treeModule;
  assert.equal(codeTreeIndent(0), 6);
  assert.equal(codeTreeIndent(1), 16);
  assert.equal(codeTreeIndent(3), 36);
  assert.equal(codeTreeIndent(6), 6 + 6 * 10);
  assert.equal(codeTreeIndent(9), 6 + 6 * 10);
  assert.equal(codeTreeIndent(-2), 6);
  assert.equal(codeTreeIndent(Number.NaN), 6);
  assert.equal(CODE_TREE_INDENT.maxDepth, 6);
});

test('行提示包含完整层级路径，超长或有环时安全截断', () => {
  const {codeTreePath} = treeModule;
  const chain = Array.from({length: 12}, (_, i) => ({id: String(i), parentId: i ? String(i - 1) : null, name: `第${i + 1}级`}));
  const byId = new Map(chain.map(code => [code.id, code]));
  assert.deepEqual(codeTreePath(chain[2], byId), {names: ['第1级', '第2级'], truncated: false});
  const capped = codeTreePath(chain[11], byId);
  assert.equal(capped.names.length, 8);
  assert.equal(capped.truncated, true);
  assert.deepEqual(capped.names.slice(-1), ['第11级']);
  const cycle = [{id: 'x', parentId: 'y', name: '甲'}, {id: 'y', parentId: 'x', name: '乙'}];
  const cyclic = codeTreePath(cycle[0], new Map(cycle.map(code => [code.id, code])));
  assert.deepEqual(cyclic.names, ['乙']);
  assert.equal(cyclic.truncated, true);
  assert.deepEqual(codeTreePath({id: 'z', parentId: 'missing', name: '丙'}, new Map()), {names: [], truncated: false});
});

test('搜索命中父级时保留整棵子树，并临时显示当前选择路径', () => {
  // 命中 a 时其后代仍可展开；收起 a 后只显示父级。
  assert.deepEqual(ids(codeTreeRows(codes, '一级', new Set())), ['a', 'b', 'c', 'd']);
  assert.deepEqual(ids(codeTreeRows(codes, '一级', new Set(), new Set(['a']))), ['a']);
  // 选中不匹配的深层编码时保留其路径，不清空搜索。
  assert.deepEqual(ids(codeTreeRows(codes, '不存在', new Set(), new Set(), 'c')), ['a', 'b', 'c']);
  // 选中不匹配的顶层编码只补自己，不牵出无关分支。
  assert.deepEqual(ids(codeTreeRows(codes, '目标', new Set(), new Set(), 'e')), ['a', 'b', 'c', 'e']);
});
