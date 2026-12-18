import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import http from 'node:http';
import {Readable} from 'node:stream';
import test from 'node:test';
import { createDshAI } from '../src/server/dsh-ai.mjs';

const URL = 'http://127.0.0.1:58441/plugins/cytisus/ai/complete';
const TOKEN = 'a'.repeat(64);

test('DSH loopback waits for the configured deadline and reads the host reply',async t=>{
  const caller=new AbortController();
  t.mock.method(http,'request',(url,options,onResponse)=>{
    assert.equal(url,URL);
    assert.equal(options.timeout,0);
    assert.equal(options.method,'POST');
    assert.equal(options.headers['x-cytisus-ai-token'],TOKEN);
    const request=new EventEmitter();
    request.end=body=>{
      assert.equal(JSON.parse(body).prompt,'你好');
      const reply=Buffer.from(JSON.stringify({text:'你好'}));
      const split=reply.indexOf(Buffer.from('你'))+1;
      const response=Readable.from([reply.subarray(0,split),reply.subarray(split)]);
      response.statusCode=200;
      onResponse(response);
    };
    return request;
  });
  const ai=createDshAI({url:URL,token:TOKEN});
  assert.equal((await ai.complete({prompt:'你好',signal:caller.signal})).text,'你好');
  caller.abort();
  assert.equal(http.request.mock.calls[0].arguments[1].signal.aborted,true);
});

test('DSH bridge posts the prompt with its private token and returns model text', async () => {
  let seen;
  const ai = createDshAI({ url: URL, token: TOKEN, transport: async (url, options) => {
    seen = { url, options };
    return Response.json({ text: '{"suggestion":null}', provider: 'deepseek-official', model: 'deepseek-flash' });
  } });
  assert.equal(ai.available, true);
  const result = await ai.complete({ prompt: '你好', system: '只输出 JSON', maxTokens: 320, temperature: 0.1 });
  assert.equal(result.text, '{"suggestion":null}');
  assert.equal(ai.modelLabel, 'DSH · deepseek-flash');
  assert.equal(seen.url, URL);
  assert.equal(seen.options.headers['x-cytisus-ai-token'], TOKEN);
  assert.deepEqual(JSON.parse(seen.options.body), { prompt: '只输出 JSON\n\n---\n\n你好', system: '', maxTokens: 320, temperature: 0.1 });
});

test('DSH bridge surfaces an unavailable model and refuses to call without configuration', async () => {
  const unavailable = createDshAI({ url: URL, token: TOKEN, transport: async () => Response.json({ error: 'DSH 尚未配置任何模型提供方。' }, { status: 503 }) });
  await assert.rejects(unavailable.complete({ prompt: '你好' }), { code: 'AI_UNAVAILABLE', status: 503 });

  const missing = createDshAI({});
  assert.equal(missing.available, false);
  await assert.rejects(missing.complete({ prompt: '你好' }), { code: 'AI_UNAVAILABLE' });
});

test('DSH bridge maps rate limits and malformed replies to stable codes', async () => {
  const limited = createDshAI({ url: URL, token: TOKEN, transport: async () => Response.json({ error: '限流' }, { status: 429 }) });
  await assert.rejects(limited.complete({ prompt: '你好' }), { code: 'AI_RATE_LIMIT', status: 429 });

  const broken = createDshAI({ url: URL, token: TOKEN, transport: async () => Response.json({ text: '  ' }) });
  await assert.rejects(broken.complete({ prompt: '你好' }), { code: 'AI_INVALID_RESPONSE', status: 502 });
});

test('DSH bridge preserves a classified provider failure without blind budget retries',async ()=>{
  const messages=[];
  const ai=createDshAI({url:URL,token:TOKEN,transport:async(_url,options)=>{
    messages.push(JSON.parse(options.body));
    return Response.json({code:'AI_CONTEXT_LIMIT',error:'资料超过模型上下文容量。'},{status:422});
  }});
  await assert.rejects(ai.complete({prompt:'读取资料',maxTokens:32000}),{
    code:'AI_CONTEXT_LIMIT',status:422,message:'资料超过模型上下文容量。',
  });
  assert.equal(messages.length,1);
});

test('DSH bridge keeps timing and usage diagnostics on classified failures',async()=>{
  const ai=createDshAI({url:URL,token:TOKEN,transport:async()=>Response.json({code:'AI_TIMEOUT',error:'超时',
    firstTextMs:12,firstParagraphMs:40,usage:{inputTokens:9,outputTokens:0,totalTokens:9}},{status:504})});
  await assert.rejects(ai.complete({prompt:'综合'}),error=>{
    assert.equal(error.code,'AI_TIMEOUT');
    assert.equal(error.firstTextMs,12);
    assert.equal(error.firstParagraphMs,40);
    assert.deepEqual(error.usage,{inputTokens:9,outputTokens:0,totalTokens:9});
    return true;
  });
});

test('reading and synthesis have separate bridge deadlines and flags',async t=>{
  const deadlines=[],requests=[];
  t.mock.method(AbortSignal,'timeout',ms=>{deadlines.push(ms);return new AbortController().signal;});
  const ai=createDshAI({url:URL,token:TOKEN,transport:async(_url,options)=>{
    requests.push(JSON.parse(options.body));
    return Response.json({text:'{}'});
  }});
  await ai.complete({prompt:'常规请求'});
  await ai.complete({prompt:'码本综合',codebookSynthesis:true});
  await ai.complete({prompt:'通读',codebookReading:true});
  assert.deepEqual(deadlines,[620_000,1_520_000,1_520_000]);
  assert.equal(requests[2].codebookReading,true);
  assert.equal(requests[0].codebookSynthesis,undefined);
  assert.equal(requests[1].codebookSynthesis,true);
});

test('both assistants apply medium during reading only, preserving the selected effort for synthesis',async()=>{
  const {__test}=await import('../index.js');
  const {createResearchAssistantModel}=await import('../src/server/research-assistants/runner.mjs');
  const efforts=[];
  const service=__test.createAIService({
    agentDefaultModel:{currentSelection:()=>({provider:'fake',model:'demo',reasoningEffort:'max'})},
    llm:{listProviders:()=>[{id:'fake'}],resolveModelInfo:async()=>({reasoning:{efforts:['low','medium','max']}}),
      async *stream(options){
        efforts.push(options.reasoningEffort);
        yield {type:'text-delta',text:JSON.stringify({summary:'摘要',quotes:[],items:[{}]})};
      }}
  },()=>{});
  const ai=createDshAI({url:URL,token:service.token,transport:async(url,options)=>service.complete(new Request(url,options))});
  const model=createResearchAssistantModel({ai});
  for(const assistant of ['literature','qualitative']){
    await model.inspectMaterial({mode:'read'},{assistant,codebookReading:true});
    await model.generateCodebook({},{assistant});
  }
  assert.deepEqual(efforts,['medium','max','medium','max']);
});

test('unclassified host failures stop at the bridge and spare the provider retry budget',async()=>{
  const responses = [[401,'AUTH'],[403,'AUTH'],[302,'ROUTE'],[404,'ROUTE'],[405,'ROUTE'],[502,'FAILED']];
  for (const [status,kind] of responses) {
    let calls=0;
    const ai=createDshAI({url:URL,token:TOKEN,transport:async()=>{
      calls++;
      return Response.json({error:'hidden host details'},{status});
    }});
    await assert.rejects(ai.complete({prompt:'x'.repeat(26973),maxTokens:16384,codebookReading:true}),error=>{
      assert.equal(error.code,'AI_BRIDGE_'+kind);
      assert.equal(error.bridgeStatus,status);
      assert.equal(error.upstreamStatus,undefined);
      assert.doesNotMatch(error.message,/hidden/);
      return true;
    });
    assert.equal(calls,1);
  }
  const ai=createDshAI({url:URL,token:TOKEN,transport:async()=>Response.json({
    code:'AI_MODEL_AUTH',upstreamStatus:401,attempts:1,model:'mock',provider:'test',
  },{status:401})});
  await assert.rejects(ai.complete({prompt:'synthetic'}),{code:'AI_MODEL_AUTH',upstreamStatus:401,attempts:1});
});

test('IPC unavailable never falls back to web or discloses internal connection details',async t=>{
  const network=t.mock.method(http,'request',()=>{throw Error('unexpected HTTP');});
  const ai=createDshAI({url:'ipc:cytisus',token:TOKEN});
  await assert.rejects(ai.complete({prompt:'synthetic'}),{code:'AI_BRIDGE_DISCONNECTED',status:503});
  assert.equal(network.mock.callCount(),0);
  const reset=createDshAI({url:URL,token:TOKEN,transport:async()=>{
    throw Object.assign(new Error('hidden text'),{code:'ECONNRESET'});
  }});
  await assert.rejects(reset.complete({prompt:'test'}),error=>{
    assert.deepEqual(error.cause,{code:'ECONNRESET'});
    assert.doesNotMatch(error.message,/hidden/);
    return true;
  });
});

test('an old bridge budget rejection never reduces subsequent research requests',async()=>{
  const budgets=[];
  const ai=createDshAI({url:URL,token:TOKEN,transport:async(_url,options)=>{
    budgets.push(JSON.parse(options.body).maxTokens);
    return budgets.length===1?Response.json({error:'输出预算'},{status:400}):Response.json({text:'ok'});
  }});
  await ai.complete({prompt:'模拟',researchPhase:'coding',maxTokens:64000});
  await ai.complete({prompt:'模拟',researchPhase:'report',maxTokens:128000});
  assert.deepEqual(budgets,[64000,8192,128000]);
});
