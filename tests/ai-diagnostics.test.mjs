import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {__test} from '../index.js';
import {createAIMonitor} from '../src/server/ai-monitor.mjs';
import {createDshAI} from '../src/server/dsh-ai.mjs';
import {createResearchAssistantModel} from '../src/server/research-assistants/runner.mjs';

const URL='http://127.0.0.1:65535/plugins/cytisus/ai/complete';
const TOKEN='b'.repeat(64);
const payload=JSON.stringify({items:[{key:'a',parentKey:null,name:'第一类',definition:'定义',inclusion:'纳入',exclusion:'排除',examples:[]}],gaps:[]});

test('slow-call receipts keep first text, first paragraph, upstream usage and sanitized metadata',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'cytisus-ai-diagnostics-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  let reason='stop';
  const stream=async function*(){
    yield {type:'text-delta',index:0,text:'先说明。'};
    await new Promise(resolve=>setTimeout(resolve,3));
    yield {type:'text-delta',index:0,text:'继续说明。\n\n'+payload};
    yield {type:'usage',usage:{inputTokens:21,outputTokens:7,totalTokens:28,cachedTokens:999}};
    yield {type:'finish',reason};
  };
  const ctx={
    llm:{listProviders:()=>[{id:'synthetic'}],resolveModelInfo:async()=>({reasoning:{efforts:['low']}}),stream},
    agentDefaultModel:{currentSelection:()=>({provider:'synthetic',model:'synthetic/model'})},
    sessionController:{resolveAgent:async()=>null},
  };
  const service=__test.createAIService(ctx,()=>{});
  const ai=createDshAI({url:URL,token:service.token,transport:async(_url,options)=>{
    assert.equal(options.headers['x-cytisus-ai-token'],service.token);
    return service.complete(new Request(URL,{method:'POST',headers:options.headers,body:options.body,signal:options.signal}));
  }});
  const monitor=await createAIMonitor(dir);
  const model=createResearchAssistantModel({ai,monitor});
  const result=await model.generateCodebook({question:'合成问题'},{assistant:'literature'});
  assert.equal(result.items[0].key,'a');
  await monitor.flush();
  const receipt=monitor.snapshot().items.find(item=>item.phase==='model.codebook');
  assert.ok(receipt,'model.codebook receipt missing');
  assert.equal(receipt.model,'synthetic/model');
  assert.equal(receipt.provider,'synthetic');
  assert.ok(Number.isSafeInteger(receipt.firstTextMs)&&receipt.firstTextMs>=0);
  assert.ok(Number.isSafeInteger(receipt.firstParagraphMs)&&receipt.firstParagraphMs>=receipt.firstTextMs);
  assert.deepEqual(receipt.usage,{inputTokens:21,outputTokens:7,totalTokens:28});
  assert.equal(receipt.effectiveMaxTokens,128000);
  assert.ok(receipt.outputBytes>0);
  reason='length';
  await assert.rejects(model.generateCodebook({question:'模拟截断'},{assistant:'literature'}),{code:'AI_OUTPUT_LIMIT'});
  await monitor.flush();
  const truncated=monitor.snapshot().items.find(r=>r.code==='AI_OUTPUT_LIMIT');
  assert.equal(truncated.finishReason,'length');
  assert.deepEqual(truncated.usage,receipt.usage);
  assert.ok(Number.isSafeInteger(truncated.firstParagraphMs));
  assert.ok(!JSON.stringify(truncated).includes('先说明'));
  assert.ok(!JSON.stringify(receipt).includes('先说明'));
});
