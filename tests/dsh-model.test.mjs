import assert from 'node:assert/strict';
import test from 'node:test';
import { createDshModel } from '../src/server/dsh-model.mjs';

function fakeAI(reply) {
  const calls = [];
  return {
    calls,
    modelLabel: 'DSH · deepseek-flash',
    async complete(input) {
      calls.push(input);
      return typeof reply === 'function' ? reply(input) : { text: reply };
    },
  };
}

test('DSH model parses a fenced batch reply and forwards the abort signal', async () => {
  const ai = fakeAI('```json\n[{"windowId":"w1","candidates":[]}]\n```');
  const model = createDshModel({ ai });
  const controller = new AbortController();
  const result = await model.generateBatch({ windows: [] }, { signal: controller.signal });
  assert.deepEqual(result, [{ windowId: 'w1', candidates: [] }]);
  assert.equal(model.modelLabel, 'DSH · deepseek-flash');
  assert.equal(ai.calls.length, 1);
  assert.equal(ai.calls[0].maxTokens, 64000);
  assert.equal(ai.calls[0].signal, controller.signal);
  assert.match(ai.calls[0].system, /只输出一个 JSON 数组/);
});

test('DSH model rejects a codebook reply without items', async () => {
  const model = createDshModel({ ai: fakeAI('{"gaps":[]}') });
  await assert.rejects(model.generateCodebook({}), { code: 'INVALID_AUTO_CODEBOOK_DRAFT' });
  const broken = createDshModel({ ai: fakeAI('不是 JSON') });
  await assert.rejects(broken.generateCodebook({}), { code: 'INVALID_AUTO_CODEBOOK_DRAFT' });
});

test('DSH model rejects a non-object report and accepts a valid one', async () => {
  await assert.rejects(createDshModel({ ai: fakeAI('[]') }).generateReport({}), { code: 'INVALID_AUTO_CODING_REPORT_DRAFT' });
  const valid = createDshModel({ ai: fakeAI('{"overview":"概览","methodDescription":"方法"}') });
  assert.equal((await valid.generateReport({})).overview, '概览');
});
