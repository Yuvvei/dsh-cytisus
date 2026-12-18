import test from 'node:test';
import assert from 'node:assert/strict';
import {AUTO_CODING_METHODS, autoCodingMethodRules} from '../src/server/auto-coding-methods.mjs';
import {researchProtocolSchema} from '../src/server/research-schema.mjs';

test('automatic coding uses the confirmed priority and preserves existing manual methods',()=>{
  assert.deepEqual(AUTO_CODING_METHODS,['content-analysis','framework','thematic-reflexive']);
  assert.deepEqual(autoCodingMethodRules(),autoCodingMethodRules('content-analysis'));
  for (const method of AUTO_CODING_METHODS) {
    assert.equal(researchProtocolSchema.shape.method.safeParse(method).success,true);
    assert.equal(autoCodingMethodRules(method).length,3);
  }
  for (const method of ['grounded-theory','structured-observation']) {
    assert.equal(researchProtocolSchema.shape.method.safeParse(method).success,true);
    assert.throws(()=>autoCodingMethodRules(method),{code:'AUTO_CODING_METHOD_UNAVAILABLE'});
  }
  assert.match(autoCodingMethodRules('framework').join('\n'),/未问、未提及、明确否定/);
  assert.match(autoCodingMethodRules('thematic-reflexive').join('\n'),/不得以研究者身份/);
});
