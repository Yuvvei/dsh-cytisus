import assert from 'node:assert/strict';
import test from 'node:test';
import {__test} from '../index.js';
import {createDshAI} from '../src/server/dsh-ai.mjs';
import {createResearchAssistantModel} from '../src/server/research-assistants/runner.mjs';

const URL='http://127.0.0.1:65535/plugins/cytisus/ai/complete';
const payload=JSON.stringify({items:[{key:'a',parentKey:null,name:'第一类',definition:'定义',inclusion:'纳入',exclusion:'排除',examples:[]}],gaps:[]});

test('streamed codebook responses parse successfully and reject truncated output',async()=>{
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
  const model=createResearchAssistantModel({ai});
  const result=await model.generateCodebook({question:'合成问题'},{assistant:'literature'});
  assert.equal(result.items[0].key,'a');
  reason='length';
  await assert.rejects(model.generateCodebook({question:'模拟截断'},{assistant:'literature'}),{code:'AI_OUTPUT_LIMIT'});
});
