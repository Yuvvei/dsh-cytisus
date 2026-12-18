import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import { Readable } from 'node:stream';
import { existsSync } from 'node:fs';
import { __test, apply } from '../index.js';

const { createAIService } = __test;
const defaultSelection = {currentSelection:()=>({provider:'deepseek-official',model:'deepseek-flash'})};

function fakeLlm({ providers = [{ id: 'deepseek-official', name: 'DeepSeek' }], models = [{ id: 'deepseek-flash' }], chunks } = {}) {
  const calls = [];
  return {
    calls,
    listProviders: () => providers,
    listModels: async () => models,
    stream: async function* (options) {
      calls.push(options);
      for (const chunk of chunks ?? [{ type: 'text-delta', text: '{"suggestion":null}' }, { type: 'usage', usage: { inputTokens: 5, outputTokens: 2 } }]) {
        yield chunk;
      }
    },
  };
}

function post(service, body, token = service.token, sessionId) {
  return service.complete(new Request('http://127.0.0.1:58441/plugins/cytisus/ai/complete', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-cytisus-ai-token': token, ...(sessionId ? {'x-cytisus-dsh-session':sessionId} : {}) },
    body: JSON.stringify(body),
  }));
}

test('host AI route calls ctx.llm with the DSH default model and returns text', async () => {
  const llm = fakeLlm();
  const service = createAIService({ llm, agentDefaultModel:defaultSelection }, () => {});
  assert.match(service.token, /^[0-9a-f]{64}$/);
  const response = await post(service, { prompt: '你好', system: '仅输出 JSON', maxTokens: 320, temperature: 0.1 });
  assert.equal(response.status, 200);
  const {firstTextMs,...result}=await response.json();
  assert.ok(Number.isSafeInteger(firstTextMs)&&firstTextMs>=0);
  assert.deepEqual(result, {
    text: '{"suggestion":null}', provider: 'deepseek-official', model: 'deepseek-flash',
    usage: { inputTokens: 5, outputTokens: 2 },
    attempts:1,effectiveMaxTokens:320,finishReason:null,
  });
  assert.equal(llm.calls.length, 1);
  assert.equal(llm.calls[0].provider, 'deepseek-official');
  assert.equal(llm.calls[0].model, 'deepseek-flash');
  assert.equal(llm.calls[0].maxTokens, 320);
  assert.deepEqual(llm.calls[0].messages, [{ role: 'user', content: [{ type: 'text', text: '仅输出 JSON\n\n---\n\n你好' }] }]);
});

test('expert chat can leave the output budget to the DSH provider', async () => {
  const llm=fakeLlm();
  const service=createAIService({llm,agentDefaultModel:defaultSelection},()=>{});
  const response=await post(service,{prompt:'请详述证据',providerOutputBudget:true});
  assert.equal(response.status,200);
  assert.equal(Object.hasOwn(llm.calls[0],'maxTokens'),false);
});

test('host AI requests use the current model of their own conversation', async () => {
  const llm=fakeLlm();
  const selections=new Map([['left','model-A'],['other','model-B']]);
  const sessionController={async resolveAgent(id){
    if(!selections.has(id))return {error:new Error('missing session')};
    return {agent:{model:{current:()=>({provider:'deepseek-official',model:selections.get(id),reasoningEffort:'high'})}}};
  }};
  const service=createAIService({llm,sessionController,agentDefaultModel:defaultSelection},()=>{});
  const call=async id=>(await post(service,{prompt:'synthetic',sessionReasoning:id==='left'},service.token,id)).json();
  assert.deepEqual((await Promise.all([call('left'),call('other')])).map(value=>value.model),['model-A','model-B']);
  selections.set('left','model-C');
  assert.equal((await call('left')).model,'model-C');
  assert.equal((await call()).model,'deepseek-flash');
  assert.equal((await post(service,{prompt:'synthetic'},service.token,'missing')).status,503);
  assert.equal(llm.calls.length,4);
  assert.equal(llm.calls.find(call=>call.model==='model-A').reasoningEffort,'high');
  assert.equal(llm.calls.find(call=>call.model==='model-B').reasoningEffort,undefined);
});

test('host AI route rejects missing or wrong tokens before touching the model', async () => {
  const llm = fakeLlm();
  const service = createAIService({ llm, agentDefaultModel:defaultSelection }, () => {});
  const missing = await service.complete(new Request('http://127.0.0.1:58441/plugins/cytisus/ai/complete', { method: 'POST', body: '{}' }));
  assert.equal(missing.status, 403);
  const wrong = await post(service, { prompt: '你好' }, 'b'.repeat(64));
  assert.equal(wrong.status, 403);
  const get = await service.status(new Request('http://127.0.0.1:58441/plugins/cytisus/ai/status', { headers: { 'x-cytisus-ai-token': 'b'.repeat(64) } }));
  assert.equal(get.status, 403);
  assert.equal(llm.calls.length, 0);
});

test('host AI route reports unavailable when no provider or model is configured', async () => {
  const none = createAIService({ llm: fakeLlm({ providers: [] }),agentDefaultModel:defaultSelection }, () => {});
  const response = await post(none, { prompt: '你好' });
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /DeepSeek Harness 对话中选择可用的模型/);

  const noModel = createAIService({ llm: fakeLlm({ models: [] }) }, () => {});
  const second = await post(noModel, { prompt: '你好' });
  assert.equal(second.status, 503);
  assert.match((await second.json()).error, /DeepSeek Harness 对话中选择可用的模型/);

  const status = await noModel.status(new Request('http://127.0.0.1:58441/plugins/cytisus/ai/status', { headers: { 'x-cytisus-ai-token': noModel.token } }));
  assert.equal(status.status, 503);
  assert.equal((await status.json()).available, false);
});

test('host AI route treats empty model output and bad requests as errors', async () => {
  const empty = createAIService({ llm: fakeLlm({ chunks: [{ type: 'text-delta', text: '  ' }] }),agentDefaultModel:defaultSelection }, () => {});
  const blank = await post(empty, { prompt: '你好' });
  assert.equal(blank.status, 502);

  const service = createAIService({ llm: fakeLlm() }, () => {});
  assert.equal((await post(service, { prompt: '' })).status, 400);
  assert.equal((await post(service, { prompt: 'x', maxTokens: 0 })).status, 400);
  assert.equal((await post(service, { prompt: 'x', temperature: 3 })).status, 400);
  const get = await service.complete(new Request('http://127.0.0.1:58441/plugins/cytisus/ai/complete', {
    method: 'GET', headers: { 'x-cytisus-ai-token': service.token },
  }));
  assert.equal(get.status, 405);
});

test('expert chat retries reasoning-only output once on the same model', async () => {
  const llm=fakeLlm();
  llm.resolveModelInfo=async()=>({reasoning:{efforts:['low','high']}});
  llm.stream=async function* (options) {
    llm.calls.push(options);
    if(options.reasoningEffort==='high'){
      yield {type:'reasoning-delta',text:'思考'};
      yield {type:'finish',reason:{kind:'length'}};
    }else yield {type:'text-delta',text:'{"message":"资料甲的原话提供了直接证据。"}'};
  };
  const selection={provider:'deepseek-official',model:'deepseek-flash',reasoningEffort:'high'};
  const sessionController={resolveAgent:async()=>({agent:{model:{current:()=>selection}}})};
  const service=createAIService({llm,sessionController},()=>{});
  const request={prompt:'哪份资料最有价值',sessionReasoning:true,maxTokens:8192};
  const blank=await post(service,request,service.token,'left');
  assert.equal(blank.status,502);
  assert.match((await blank.json()).error,/达到输出上限/);
  llm.calls.length=0;
  const retry=await post(service,{...request,retryEmptyReasoning:true},service.token,'left');
  assert.equal(retry.status,200);
  assert.match((await retry.json()).text,/资料甲/);
  assert.deepEqual(llm.calls.map(call=>[call.model,call.reasoningEffort,call.maxTokens]),[
    ['deepseek-flash','high',8192],['deepseek-flash','low',8192],
  ]);
});

test('the shared model bridge recovers from a DSH terminal transport failure', async () => {
  const llm=fakeLlm();
  llm.stream=async function* (options) {
    llm.calls.push(options);
    if(llm.calls.length===1){
      yield {type:'text-delta',index:0,text:'未完成 JSON'};
      yield {type:'finish',reason:{kind:'error',failure:{code:'STREAM_CLOSED',message:'socket closed'}}};
      return;
    }
    yield {type:'block-end',index:0,block:{type:'text',text:'{"answer":"完成"}'}};
    yield {type:'finish',reason:{kind:'stop'}};
  };
  const service=createAIService({llm,agentDefaultModel:defaultSelection},()=>{});
  const response=await post(service,{prompt:'综合材料',providerOutputBudget:true});
  assert.equal(response.status,200);
  assert.equal((await response.json()).text,'{"answer":"完成"}');
  assert.deepEqual(llm.calls.map(({provider,model,maxTokens})=>[provider,model,maxTokens]),[
    ['deepseek-official','deepseek-flash',undefined],['deepseek-official','deepseek-flash',undefined],
  ]);
});

test('DSH terminal failures retain safe classifications and stop retrying', async () => {
  for(const [failure,status,code,calls] of [
    [{code:'AUTH',message:'sample secret'},503,'AI_MODEL_AUTH',1],
    [{code:'QUOTA',status:429},402,'AI_MODEL_QUOTA',1],
    [{code:'RATE_LIMIT',status:429,providerRetryAfterMs:5000},429,'AI_RATE_LIMIT',1],
    [{code:'CONTEXT_WINDOW_EXCEEDED',status:400},422,'AI_CONTEXT_LIMIT',1],
    [{code:'CONTENT_REFUSED',status:400},422,'AI_CONTENT_FILTER',1],
    [{code:'SERVER',status:503},502,'AI_MODEL_TEMPORARY',2],
    [undefined,502,'AI_UPSTREAM_FAILED',2],
  ]){
    const llm=fakeLlm({chunks:[{type:'finish',reason:{kind:'error',failure}}]});
    const logs=[];
    const service=createAIService({llm,agentDefaultModel:defaultSelection},(...item)=>logs.push(item.join(' ')));
    const response=await post(service,{prompt:'任意问题'});
    assert.equal(response.status,status,JSON.stringify(failure));
    const receipt=await response.json();
    assert.equal(receipt.code,code);
    assert.equal(llm.calls.length,calls);
    assert.doesNotMatch(JSON.stringify({receipt,logs}),/sample secret/);
  }
});

test('an unsupported inherited reasoning setting retries without changing the selected model', async () => {
  const llm=fakeLlm();
  const selection={provider:'deepseek-official',model:'deepseek-flash',reasoningEffort:'high'};
  const sessionController={resolveAgent:async()=>({agent:{model:{current:()=>selection}}})};
  llm.stream=async function* (options){
    llm.calls.push(options);
    if(options.reasoningEffort)yield {type:'finish',reason:{kind:'error',failure:{code:'UNSUPPORTED_REASONING_EFFORT'}}};
    else yield {type:'text-delta',text:'完成'};
  };
  const service=createAIService({llm,sessionController},()=>{});
  const response=await post(service,{prompt:'任意问题',sessionReasoning:true},service.token,'left');
  assert.equal((await response.json()).text,'完成');
  assert.deepEqual(llm.calls.map(({model,reasoningEffort})=>[model,reasoningEffort]),[
    ['deepseek-flash','high'],['deepseek-flash',undefined],
  ]);
});

test('apply registers the runtime, AI, and status routes and disposes them together', async (t) => {
  const directory = await mkdtemp(join(tmpdir(),'cytisus-host-'));
  const previous = process.env.CYTISUS_DSH_DATA_DIR;
  process.env.CYTISUS_DSH_DATA_DIR = directory;
  t.after(async()=>{
    if (previous===undefined) delete process.env.CYTISUS_DSH_DATA_DIR;
    else process.env.CYTISUS_DSH_DATA_DIR=previous;
    await rm(directory,{recursive:true,force:true});
  });
  const routes = [];
  const offs = [];
  const registered = [];
  const definitions = new Map();
  const logs = [];
  let dispose;
  const ctx = {
    llm: fakeLlm(),
    tools: { register(definition) { registered.push(definition.name); definitions.set(definition.name,definition); return () => {}; } },
    logger: { info(...entry) { logs.push(entry.join(' ')); }, warn(...entry) { logs.push(entry.join(' ')); }, error(...entry) { logs.push(entry.join(' ')); } },
    webServer: { register(route) { routes.push(route); return () => offs.push(route.path); }, getOrigin: () => 'http://127.0.0.1:58441' },
    effect(fn) { dispose = fn(); },
  };
  const plugin = apply(ctx);
  const cleanup=async()=>{
    dispose?.();
    dispose=null;
    await plugin.stop();
  };
  t.after(cleanup);
  assert.deepEqual(routes.map(route => route.path), ['/plugins/cytisus/runtime', '/plugins/cytisus/ai/complete', '/plugins/cytisus/ai/status']);
  assert.equal(registered.length,0);
  assert.equal(typeof plugin.start, 'function');
  assert.equal(typeof plugin.stop, 'function');
  const runtime = await plugin.start();
  assert.equal(runtime.dataDir,directory);
  const page=await fetch(runtime.url);
  assert.equal(page.status,200);
  assert.match(page.headers.get('Content-Security-Policy'),/frame-ancestors 'self' http:\/\/127\.0\.0\.1:58441 dsh-app:;/);
  await page.body.cancel();
  const runtimeRequest=new Request('http://127.0.0.1:58441/plugins/cytisus/runtime');
  const assistantMode=process.env.CYTISUS_DSH_RESEARCH_ASSISTANTS;
  try {
    process.env.CYTISUS_DSH_RESEARCH_ASSISTANTS='0';
    assert.equal((await (await routes[0].resource(runtimeRequest)).json()).researchAssistants,undefined);
    process.env.CYTISUS_DSH_RESEARCH_ASSISTANTS='1';
    const hasAssistants=existsSync(new URL('../src/server/research-assistants/chat.mjs',import.meta.url));
    assert.equal((await (await routes[0].resource(runtimeRequest)).json()).researchAssistants,hasAssistants?true:undefined);
    delete process.env.CYTISUS_DSH_RESEARCH_ASSISTANTS;
    assert.equal((await (await routes[0].resource(runtimeRequest)).json()).researchAssistants,hasAssistants?true:undefined);
  } finally {
    if (assistantMode===undefined) delete process.env.CYTISUS_DSH_RESEARCH_ASSISTANTS;
    else process.env.CYTISUS_DSH_RESEARCH_ASSISTANTS=assistantMode;
  }
  const deadline=Date.now()+15000;
  while (registered.length<62 && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,40));
  assert.equal(registered.length,62,logs.join('\n'));
  assert.equal(new Set(registered).size,62);
  assert.ok(registered.includes('cytisus_chat_workflow'));
  const schema=definitions.get('cytisus_chat_propose_batch').parameters;
  assert.equal(schema.type,'object');
  assert.equal(schema.properties.proposals.items.properties.start.type,'integer');
  assert.ok(schema.required.includes('chatId'));
  assert.equal((await definitions.get('cytisus_chat_workflow').execute({})).data.steps.length,6);
  assert.equal((await definitions.get('cytisus_get_state').execute({})).data.statistics.documents,0);
  await assert.rejects(definitions.get('cytisus_get_state').execute({unexpected:true}),{code:'INVALID_ARGUMENT'});
  assert.ok(!registered.includes('cytisus_documents'));
  assert.ok(!registered.includes('cytisus_codes'));
  await cleanup();
  assert.deepEqual(offs, ['/plugins/cytisus/runtime', '/plugins/cytisus/ai/complete', '/plugins/cytisus/ai/status']);
});


test('host AI POST handler bridges node requests into a JSON reply', async () => {
  const llm = fakeLlm({ chunks: [{ type: 'text-delta', text: 'hi' }] });
  const service = createAIService({ llm, agentDefaultModel:defaultSelection }, () => {});
  const req = Readable.from([Buffer.from(JSON.stringify({ prompt: '你好' }))]);
  req.method = 'POST';
  req.headers = { 'x-cytisus-ai-token': service.token };
  const captured = { status: 0, headers: null, body: '' };
  const res = {
    writeHead(status, headers) { captured.status = status; captured.headers = headers; },
    end(body) { captured.body = body ? String(body) : ''; },
  };
  await service.completeNode(req, res);
  assert.equal(captured.status, 200);
  assert.equal(JSON.parse(captured.body).text, 'hi');
  assert.equal(llm.calls.length, 1);

  const denied = Readable.from([]);
  denied.method = 'POST';
  denied.headers = { 'x-cytisus-ai-token': 'b'.repeat(64) };
  const second = { status: 0, body: '', writeHead(status) { this.status = status; }, end(body) { this.body = String(body || ''); } };
  await service.completeNode(denied, second);
  assert.equal(second.status, 403);
  assert.match(second.body, /未授权/);
});

test('host AI uses 25 minutes for reading and synthesis and 10 otherwise',async t=>{
  const deadlines=[];
  t.mock.method(AbortSignal,'timeout',ms=>{deadlines.push(ms);return new AbortController().signal;});
  const service=createAIService({llm:fakeLlm(),agentDefaultModel:defaultSelection},()=>{});
  assert.equal((await post(service,{prompt:'普通阅读'})).status,200);
  assert.equal((await post(service,{prompt:'码本综合',codebookSynthesis:true})).status,200);
  assert.equal((await post(service,{prompt:'通读',codebookReading:true})).status,200);
  assert.deepEqual(deadlines,[600_000,1_500_000,1_500_000]);
});

test('host AI preserves reported usage and does not count a partial paragraph after stream failure',async ()=>{
  const llm=fakeLlm({chunks:[
    {type:'text-delta',text:'\n\n'},
    {type:'text-delta',text:'Partial response'},
    {type:'usage',usage:{inputTokens:17,outputTokens:2}},
    {type:'finish',reason:'aborted'},
  ]});
  const service=createAIService({llm,agentDefaultModel:defaultSelection},()=>{});
  const response=await post(service,{prompt:'合成中断'});
  const receipt=await response.json();
  assert.equal(receipt.code,'AI_CANCELLED');
  assert.ok(Number.isSafeInteger(receipt.firstTextMs));
  assert.equal(receipt.firstParagraphMs,undefined);
  assert.deepEqual(receipt.usage,{inputTokens:17,outputTokens:2});
});

test('research switches model capabilities and adapts effort and budget without another network retry loop',async()=>{
  let model='full';
  const llm=fakeLlm();
  llm.resolveModelInfo=async(_,id)=>({reasoning:{efforts:id==='none'?[]:id==='light'?['low']:['high',{id:'medium'}]}});
  llm.stream=async function*(options){
    llm.calls.push(options);
    if(model==='limited'&&options.reasoningEffort)throw Object.assign(Error('unsupported reasoning effort'),{status:400});
    if(model==='limited'&&options.temperature!==undefined)throw Object.assign(Error('unsupported temperature'),{status:400});
    if(model==='limited'&&options.maxTokens)throw Object.assign(Error('unsupported max_tokens'),{status:400});
    if(model==='busy')throw Object.assign(Error('timeout'),{status:504});
    yield {type:'text-delta',text:'[]'};
  };
  const service=createAIService({llm,agentDefaultModel:{currentSelection:()=>({provider:'deepseek-official',model,reasoningEffort:'max'})}},()=>{});
  const send=researchPhase=>post(service,{prompt:'模拟',researchPhase,managedCoding:true,sessionReasoning:true,maxTokens:32000});
  for(const [id,stage,expected] of [['full','coding','medium'],['full','comparison','high'],['full','report','max'],
    ['light','pilot','low'],['none','coding',undefined],['limited','coding',undefined]]){
    model=id;
    assert.equal((await send(stage)).status,200);
    assert.equal(llm.calls.at(-1).reasoningEffort,expected);
  }
  assert.equal(llm.calls.at(-1).maxTokens,undefined);
  assert.equal(llm.calls.at(-1).temperature,undefined);
  model='busy';
  assert.equal((await send('coding')).status,504);
  assert.equal(llm.calls.filter(x=>x.model==='busy').length,1);
});

test('research truncation retries the shorter request once, never hands partial JSON to the editor',async()=>{
  const llm=fakeLlm();
  let truncate=true;
  llm.stream=async function*(options){
    llm.calls.push(options);
    const short=options.maxTokens===16384||truncate;
    yield {type:'text-delta',text:short?'[{' : '[]'};
    yield {type:'finish',reason:{kind:short?'length':'stop'}};
  };
  const service=createAIService({llm,agentDefaultModel:defaultSelection},()=>{});
  const send=maxTokens=>post(service,{prompt:'模拟',researchPhase:'coding',managedCoding:true,maxTokens});
  assert.equal((await (await send(16384)).json()).code,'AI_OUTPUT_LIMIT');
  assert.deepEqual(llm.calls.map(item=>item.maxTokens),[16384,32000]);
  assert.equal((await (await send(8192)).json()).code,'AI_OUTPUT_LIMIT');
  truncate=false;
  assert.equal((await (await send(16384)).json()).text,'[]');
});

test('synthesis ignores advertised caps, detects truncation and lowers only the retry effort',async()=>{
  const llm=fakeLlm({chunks:[{type:'text-delta',text:'{"items":['},{type:'finish',reason:{kind:'max-tokens'}}]});
  llm.resolveModelInfo=async()=>({maxOutputTokens:24000,reasoning:{efforts:['medium','high']}});
  const service=createAIService({llm,agentDefaultModel:{currentSelection:()=>({...defaultSelection.currentSelection(),reasoningEffort:'high'})}},()=>{});
  for(const compactRetry of [false,true]){
    const result=await post(service,{prompt:'模拟',researchPhase:'synthesis',sessionReasoning:true,maxTokens:128000,compactRetry});
    assert.equal((await result.json()).code,'AI_OUTPUT_LIMIT');
  }
  assert.deepEqual(llm.calls.map(c=>[c.maxTokens,c.reasoningEffort]),[[128000,'high'],[128000,'medium']]);
});

test('unknown synthesis cap falls back to previous budget on parameter rejection',async()=>{
  const llm=fakeLlm();
  llm.stream=async function*(options){
    llm.calls.push(options);
    if(options.maxTokens>32000)throw Object.assign(Error('invalid max_tokens'),{status:400});
    yield {type:'text-delta',text:'{}'};
  };
  const service=createAIService({llm,agentDefaultModel:defaultSelection},()=>{});
  const result=await post(service,{prompt:'模拟',researchPhase:'synthesis',maxTokens:128000});
  assert.equal(result.status,200);
  assert.deepEqual(llm.calls.map(c=>c.maxTokens),[128000,64000,32000]);
});
