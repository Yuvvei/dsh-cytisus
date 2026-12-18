import assert from 'node:assert/strict';
import test from 'node:test';
import {codingCursor} from '../src/ui/coding-intervals.mjs';
import {shouldApplySnapshot} from '../src/ui/workspace-state.mjs';

test('half-open coding ranges preserve source order across overlaps, formatting and emoji',()=>{
  const text='甲🌱乙💡丙丁戊己庚辛壬癸';
  const offsets=[0];
  for(const letter of text)offsets.push(offsets.at(-1)+letter.length);
  let seed=20261215;
  function pick(n){
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    return seed%n;
  }
  for(let size=0;size<=100;size++){
    const codings=Array.from({length:size},(_,id)=>{
      const i=pick(offsets.length-1);
      return {id,start:offsets[i],end:offsets[i+1+pick(offsets.length-1-i)]};
    });
    const at=codingCursor(codings);
    offsets.forEach((start,i)=>{
      const end=offsets[i+1]??start;
      const expected=codings.filter(c=>c.start<end&&c.end>start);
      assert.deepEqual(at(start),expected);
    });
  }
});

test('polls skip unchanged snapshots, keep navigation, and ignore late same-revision responses',()=>{
  const state={project:{id:'A',revision:2},activity:[{id:'1'}],selection:{documentId:'D',start:0,end:0}};
  assert.equal(shouldApplySnapshot(state,structuredClone(state)),false);
  const moved={...state,selection:{...state.selection,start:1,end:3}};
  assert.equal(shouldApplySnapshot(state,moved),true);
  assert.equal(shouldApplySnapshot(state,{...state,activity:[{id:'2'}]}),true);
  assert.equal(shouldApplySnapshot(moved,state,state),false);
  assert.equal(shouldApplySnapshot(moved,{...state,project:{id:'A',revision:3}},state),true);
  assert.equal(shouldApplySnapshot(moved,{...state,project:{id:'A',revision:1}}),false);
  assert.equal(shouldApplySnapshot(state,{...state,project:{id:'B',revision:2}}),true);
});
