/**
 * dsh-cytisus host half.
 *
 * Owns one private Cytisus runtime per DeepSeek Harness process:
 * - spawns the bundled Cytisus HTTP server on 127.0.0.1:0 with an explicit
 *   data directory (never the desktop app's default workspace);
 * - exposes `GET /plugins/cytisus/runtime` so the client half can mount the
 *   workbench in an iframe with its one-time UI token;
 * - tears the child down when the plugin is disposed.
 *
 * AI calls go through the host `ctx.llm` bridge; a small read/propose tool set
 * lets the DSH chat start assistant work while human approval stays in the
 * workbench. No account backend or cloud configuration is used.
 */
import { IPC_URL, attachAIHost } from './src/server/dsh-ipc.mjs';
import { spawn } from 'node:child_process';
import { createDshTools } from './src/server/dsh-tools.mjs';
import { modelFailure } from './model-errors.js';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

import {researchStage,preferredEffort,RESEARCH_MS,CHAT_MS} from './src/shared/dsh-policy.mjs';
export const name = 'dsh-cytisus';
export const inject = ['webServer', 'llm', 'agentDefaultModel', 'sessionController', 'tools'];

const HERE = dirname(fileURLToPath(import.meta.url));
const {version:PLUGIN_VERSION}=JSON.parse(readFileSync(join(HERE,'package.json'),'utf8'));
const RUNTIME_DIR = HERE;
const SERVER_ENTRY = join(RUNTIME_DIR, 'src', 'server', 'server.mjs');
const UI_DIR = join(RUNTIME_DIR, 'dist');
const assistantEntry = join(RUNTIME_DIR, 'src', 'server', 'research-assistants', 'chat.mjs');
const ROUTE = '/plugins/cytisus/runtime';
const AI_ROUTE = '/plugins/cytisus/ai/complete';
const AI_STATUS_ROUTE = '/plugins/cytisus/ai/status';
const START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 5_000;

/** Host-owned data directory. Kept outside the desktop app's workspace. */
function defaultDataDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(home, 'cytisus-data');
}

/** Drop any inherited cloud/account configuration so the child stays local. */
function runtimeEnv(origin, aiToken) {
  const env = { ...process.env };
  for (const key of [
    'CYTISUS_AUTH_URL',
    'CYTISUS_AUTH_PUBLISHABLE_KEY',
    'CYTISUS_TRIAL_GATEWAY_URL',
    'CYTISUS_HOSTED_AI',
    'CYTISUS_HOSTED_AUTO_CODING',
    'CYTISUS_SESSION_KEYCHAIN_HELPER',
    'CYTISUS_APP_BUILD',
  ]) delete env[key];
  env.CYTISUS_DSH_DESKTOP_DIR ||= join(homedir(), 'Desktop');
  env.CYTISUS_FRAME_ANCESTOR = origin;
  env.CYTISUS_DSH_AI_URL = IPC_URL;
  env.CYTISUS_DSH_AI_TOKEN = aiToken;
  env.CYTISUS_DSH_PLUGIN_VERSION = PLUGIN_VERSION;
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

function createAIService(ctx, log) {
  const aiToken = randomBytes(32).toString('hex');

  const selectionError = '请先在 DeepSeek Harness 对话中选择可用的模型，然后重试。';
  async function aiTarget(sessionId) {
    const session = sessionId ? await ctx.sessionController.resolveAgent(sessionId) : null;
    const selection = sessionId ? session?.agent?.model.current() : ctx.agentDefaultModel?.currentSelection?.();
    if (!selection?.provider || !selection.model || !ctx.llm.listProviders().some(item => item.id === selection.provider)) {
      throw new Error(selectionError);
    }
    return selection;
  }

  const aiAuthorized = (request) => {
    const token = request.headers.get('x-cytisus-ai-token');
    return typeof token === 'string' && Buffer.byteLength(token) === aiToken.length
      && timingSafeEqual(Buffer.from(token), Buffer.from(aiToken));
  };

  const effortCache = new Map();

  /** 按当前模型声明的能力选择档位。缺少能力声明时省略可选参数。 */
  async function callEffort(provider, model, preferred='off') {
    const key = `${provider}/${model}/${preferred}`;
    if (effortCache.has(key)) return effortCache.get(key);
    let effort;
    try {
      const info = await ctx.llm.resolveModelInfo?.(provider, model);
      const ids = (info?.reasoning?.efforts ?? [])
        .map((item) => (typeof item === 'string' ? item : item?.id))
        .filter(Boolean);
      const order=preferred==='high'?['high','medium','low','off']:
        preferred==='medium'?['medium','low','off','high']:['off','low'];
      effort=order.find(id=>ids.includes(id));
    } catch (error) {
      log('warn', '读取模型推理档位失败');
    }
    if(effort)effortCache.set(key, effort);
    return effort;
  }

  async function complete(request) {
    if (!aiAuthorized(request)) return Response.json({ error: '未授权的 AI 请求' }, { status: 403 });
    if (request.method.toUpperCase() !== 'POST') {
      return Response.json({ error: '只支持 POST' }, { status: 405, headers: { Allow: 'POST' } });
    }
    const raw = await request.text();
    if (Buffer.byteLength(raw) > 262_144) return Response.json({ error: 'AI 请求过大' }, { status: 413 });
    let body;
    try { body = JSON.parse(raw); } catch { return Response.json({ error: 'AI 请求不是 JSON' }, { status: 400 }); }
    const prompt = typeof body?.prompt === 'string' ? body.prompt : '';
    const system = typeof body?.system === 'string' ? body.system : '';
    const maxTokens = body?.providerOutputBudget===true?undefined:Number.isSafeInteger(body?.maxTokens)?body.maxTokens:768;
    const temperature = typeof body?.temperature === 'number' ? body.temperature : 0.2;
    // 模型消耗的是研究者自己的 DSH 额度，宿主不再设 token 预算上限：只挡住空内容、
    // 非法数值这类真的会让请求失败的情况。
    if (!prompt.trim() || maxTokens!==undefined&&(maxTokens < 1 || !Number.isFinite(maxTokens))
      || temperature < 0 || temperature > 2) {
      return Response.json({ error: 'AI 请求字段无效' }, { status: 400 });
    }
    let target;
    try { target = await aiTarget(request.headers.get('x-cytisus-dsh-session')); } catch (error) {
      return Response.json({ error: selectionError }, { status: 503 });
    }
    // 系统提示合并进首条用户消息：宿主把它当独立字段传给 ctx.llm.stream 时，
    // 部分提供方（实测 ChatECNU）会直接回空流，表现为「DSH 模型没有返回文本」。
    const instruction = system.trim();
    const messages = [{ role: 'user', content: [{ type: 'text', text: instruction ? `${instruction}\n\n---\n\n${prompt}` : prompt }] }];
    const stage=researchStage(body);
    const budget=maxTokens;
    let preferred=preferredEffort(stage);
    if(stage==='synthesis'&&body.compactRetry===true){
      try{
        const info=await ctx.llm.resolveModelInfo?.(target.provider,target.model);
        if(['high','max','xhigh'].includes(target.reasoningEffort)&&
            info?.reasoning?.efforts?.some(e=>(e?.id??e)==='medium'))preferred='medium';
      }catch{ /* The adapter may not advertise limits. */ }
    }
    const managedRetry=body.codebookReading===true||body.managedCoding===true;
    const reasoningEffort=preferred&&preferred!=='session'
      ?await callEffort(target.provider,target.model,preferred)
      :body.sessionReasoning===true&&typeof target.reasoningEffort==='string'
        ?target.reasoningEffort:await callEffort(target.provider,target.model);
    const deadline=AbortSignal.timeout(stage?RESEARCH_MS:CHAT_MS);
    const signal = AbortSignal.any([request.signal, deadline]);
    let includeTemperature=true;
    let text = '';
    let usage = null;
    let finishReason = null;
    let reasoningChars = 0;
    let firstTextMs, firstParagraphMs;
    let failure,attempts=0,effectiveMaxTokens,effectiveReasoning;
    async function readReply(budget,effort) {
      signal.throwIfAborted();
      attempts++;
      effectiveMaxTokens=budget;
      effectiveReasoning=effort;
      text='';usage=null;finishReason=null;reasoningChars=0;failure=null;firstTextMs=undefined;firstParagraphMs=undefined;
      const startedAt=performance.now();
      const elapsed=()=>Math.max(0,Math.round(performance.now()-startedAt));
      const blocks=new Map();
      const closedBlocks=new Set();
      try {
        for await (const chunk of ctx.llm.stream({
          provider: target.provider,
          model: target.model,
          messages,
          ...(includeTemperature?{temperature}:{}),
          ...(budget===undefined?{}:{maxTokens:budget}),
          ...(effort ? { reasoningEffort:effort } : {}),
          signal,
        })) {
          if(chunk?.type==='text-delta'&&typeof chunk.text==='string'){
            const index=chunk.index??0;
            if(closedBlocks.has(index))continue;
            const text=(blocks.get(index)??'')+chunk.text;
            blocks.set(index,text);
            if(chunk.text.trim())firstTextMs??=elapsed();
            if(firstParagraphMs===undefined&&/\r?\n[^\S\r\n]*\r?\n/u.test(text.trimStart()))firstParagraphMs=elapsed();
          }else if(chunk?.type==='block-end'&&chunk.block?.type==='text'&&typeof chunk.block.text==='string'){
            const index=chunk.index??0;
            blocks.set(index,chunk.block.text);
            closedBlocks.add(index);
            if(chunk.block.text.trim()){
              firstTextMs??=elapsed();
              firstParagraphMs??=elapsed();
            }
          }
          else if (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string') reasoningChars += chunk.text.length;
          else if (chunk?.type === 'usage' && chunk.usage) usage = chunk.usage;
          else if (chunk?.type === 'error') failure=modelFailure(chunk);
          else if (chunk?.type === 'finish') {
            const reason=typeof chunk.reason==='string'?chunk.reason:chunk.reason?.kind;
            if(typeof reason==='string')finishReason=reason;
            if(reason==='error'&&(chunk.reason?.failure||chunk.reason?.error||chunk.reason?.providerError||!failure)){
              failure=modelFailure(chunk.reason);
            }
            if(['content-filter','content_filter'].includes(reason))failure=modelFailure({kind:'content-filter'});
            if(['cancelled','aborted','abort'].includes(reason))failure={code:'AI_CANCELLED',status:499,error:'模型请求已取消。'};
          }
        }
      }catch(error){failure=modelFailure(error);}
      text=[...blocks.values()].join('');
      if(deadline.aborted)failure=modelFailure(deadline.reason);
      else if(request.signal.aborted)failure={code:'AI_CANCELLED',status:499,error:'模型请求已取消。'};
      if(!failure&&finishReason==='stop'&&text.trim())firstParagraphMs??=elapsed();
    }
    const outputLimit=()=>['length','max-tokens','max_tokens'].includes(finishReason);
    await readReply(budget,reasoningEffort);
    // Some providers reject both optional fields. Remove each at most once.
    if(stage){
      const changes=new Set();
      while(!signal.aborted&&failure){
        // Compatibility only after an explicit rejection. A completed but
        // truncated answer belongs to the workflow's split/recovery path.
        if(effectiveMaxTokens>16384&&!text.trim()&&
           (failure.retry==='omit-budget'||failure.code==='AI_CONTEXT_LIMIT')){
          const fallback=effectiveMaxTokens>64000?64000:effectiveMaxTokens>32000?32000:16384;
          await readReply(fallback,effectiveReasoning);
          continue;
        }
        if(!failure.retry||changes.has(failure.retry))break;
        changes.add(failure.retry);
        if(failure.retry==='omit-temperature'){
          includeTemperature=false;
          await readReply(effectiveMaxTokens,effectiveReasoning);
        }else if(failure.retry==='omit-reasoning'&&effectiveReasoning)await readReply(effectiveMaxTokens,undefined);
        else if(failure.retry==='omit-budget'&&effectiveMaxTokens!==undefined)await readReply(undefined,effectiveReasoning);
        else if(failure.retry==='add-budget'&&effectiveMaxTokens===undefined)await readReply(8192,effectiveReasoning);
        else break;
      }
    }
    if(!signal.aborted){
      // Reading and formal coding own retries that can shrink the failed section.
      if((!managedRetry||failure?.code==='AI_RATE_LIMIT')&&(failure?.retry==='transient'||failure?.retry==='unknown'&&!text.trim())){
        await delay(failure.wait??250,undefined,{signal}).catch(()=>{});
        if(!signal.aborted)await readReply(effectiveMaxTokens,effectiveReasoning);
      }else if(!stage&&failure?.retry==='omit-reasoning'&&reasoningEffort){
        await readReply(maxTokens,undefined);
      }else if(!stage&&failure?.retry==='omit-budget'&&maxTokens!==undefined){
        await readReply(undefined,reasoningEffort);
      }else if(!stage&&failure?.retry==='add-budget'&&maxTokens===undefined){
        // Some adapters require an explicit value even when their default should apply.
        await readReply(8192,reasoningEffort);
      }else if(!failure&&!text.trim()&&body.retryEmptyReasoning===true&&(outputLimit()||reasoningChars>0)){
        const fallback=await callEffort(target.provider,target.model);
        const lower=fallback==='off'&&reasoningEffort!=='off'||
          fallback==='low'&&!['off','low'].includes(reasoningEffort);
        const budget=lower||maxTokens===undefined?maxTokens:Math.max(maxTokens,Math.min(maxTokens*2,16384));
        if(lower||budget>maxTokens)await readReply(budget,lower?fallback:reasoningEffort);
      }else if(!managedRetry&&!failure&&!text.trim()&&!reasoningChars&&!outputLimit()){
        await readReply(effectiveMaxTokens,effectiveReasoning);
      }
    }
    if(stage&&stage!=='synthesis'&&budget===16384&&!failure&&outputLimit()&&effectiveMaxTokens===16384&&!signal.aborted){
      // A truncated reply is not a complete research result.
      await readReply(32000,effectiveReasoning);
      if(failure?.retry==='omit-budget'&&!signal.aborted)await readReply(undefined,effectiveReasoning);
    }
    if(stage==='synthesis'&&!failure&&outputLimit()){
      failure={status:502,code:'AI_OUTPUT_LIMIT',error:'码本综合达到模型输出上限。可降低推理档位或换模型后重试综合。'};
    }
    if(['reading','coding','pilot','comparison'].includes(stage)&&!failure&&outputLimit()){
      failure={status:502,code:'AI_OUTPUT_LIMIT',error:'输出被截断，请缩小本次材料。'};
    }
    const diagnostics={provider:target.provider,model:target.model,attempts,effectiveMaxTokens,
      reasoningEffort:effectiveReasoning,finishReason,
      ...(firstTextMs===undefined?{}:{firstTextMs}),...(firstParagraphMs===undefined?{}:{firstParagraphMs})};
    if(failure){
      const {status,code,error,upstreamStatus}=failure;
      log('warn',`AI 上游失败：${code} upstream=${upstreamStatus??'未知'}`);
      return Response.json({code,error,upstreamStatus,usage,...diagnostics},{status});
    }
    if (!text.trim()) {
      const code=outputLimit()?'AI_OUTPUT_LIMIT':'AI_EMPTY_RESPONSE';
      log('warn',`AI 上游失败：${code}`);
      return Response.json({
        code,
        error:outputLimit()?'DSH 模型达到输出上限，还未生成回答。请降低推理等级后再试。':
          '当前 DSH 模型本次没有返回可用回答。请稍后重试，或在 DSH 主对话检查当前模型。',
        usage,...diagnostics,
      }, { status: 502 });
    }
    return Response.json({ text, usage, ...diagnostics }, {
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  async function completeNode(req, res) {
    const token = req.headers['x-cytisus-ai-token'];
    if (typeof token !== 'string' || Buffer.byteLength(token) !== aiToken.length
      || !timingSafeEqual(Buffer.from(token), Buffer.from(aiToken))) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: '未授权的 AI 请求' }));
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST', 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '只支持 POST' }));
      return;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 262_144) {
        res.writeHead(413, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'AI 请求过大' }));
        return;
      }
      chunks.push(chunk);
    }
    if(res.destroyed)return;
    const abort=new AbortController();
    const disconnected=()=>abort.abort();
    res.once?.('close',disconnected);
    let response;
    try {
      response = await complete(new Request('http://127.0.0.1' + AI_ROUTE, {
        method: 'POST',
        headers: { 'x-cytisus-ai-token': token, 'content-type': 'application/json',
          ...(typeof req.headers['x-cytisus-dsh-session'] === 'string' ? { 'x-cytisus-dsh-session': req.headers['x-cytisus-dsh-session'] } : {}) },
        body: Buffer.concat(chunks),signal:abort.signal,
      }));
    }catch{
      if(res.destroyed)return;
      log('warn', 'AI 本机转发失败');
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: 'DSH 模型调用失败。' }));
      return;
    }finally{res.removeListener?.('close',disconnected);}
    if(res.destroyed)return;
    const headers = Object.fromEntries(response.headers);
    res.writeHead(response.status, headers);
    res.end(Buffer.from(await response.arrayBuffer()));
  }

  async function aiStatus(request) {
    if (!aiAuthorized(request)) return Response.json({ error: '未授权的 AI 请求' }, { status: 403 });
    try {
      const target = await aiTarget(request.headers.get('x-cytisus-dsh-session'));
      return Response.json({ available: true, ...target }, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
      return Response.json({ available: false, error: selectionError }, { status: 503 });
    }
  }

  return { token: aiToken, complete, completeNode, status: aiStatus };
}

export function apply(ctx) {
  const log = (level, ...args) => {
    try {
      const logger = ctx.logger;
      const fn = logger && typeof logger[level] === 'function' ? logger[level].bind(logger) : undefined;
      if (fn) fn('[cytisus]', ...args);
      else (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)('[cytisus]', ...args);
    } catch {
      /* logging must never break the panel */
    }
  };

  const state = { child: null, info: null, starting: null, controller: null, stopping: null };
  const dataDirPath = () => resolve(process.env.CYTISUS_DSH_DATA_DIR || defaultDataDir());
  const aiService = createAIService(ctx, log);

  const dshOrigin = () => {
    try {
      return ctx.webServer.getOrigin();
    } catch {
      return 'http://127.0.0.1';
    }
  };

  const stop = async () => {
    if (state.stopping) return state.stopping;
    state.controller?.abort(new Error('Cytisus 服务启动已取消。'));
    const child = state.child;
    state.child = null;
    state.info = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    state.stopping = new Promise(done => {
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
        done();
      }, STOP_TIMEOUT_MS);
      timer.unref?.();
      child.once('exit', () => { clearTimeout(timer); done(); });
      try { child.kill('SIGTERM'); } catch { clearTimeout(timer); done(); }
    }).finally(() => { state.stopping = null; });
    return state.stopping;
  };

  const start = async (signal) => {
    const dataDir = dataDirPath();
    const entry = resolve(process.env.CYTISUS_DSH_SERVER_ENTRY || SERVER_ENTRY);
    const uiDir = resolve(process.env.CYTISUS_DSH_UI_DIR || UI_DIR);
    if (!existsSync(entry)) throw new Error(`插件缺少 Cytisus 服务端：${entry}`);
    if (!existsSync(uiDir)) throw new Error(`插件缺少 Cytisus 界面构建：${uiDir}`);
    await mkdir(dataDir, { recursive: true, mode: 0o700 });

    signal.throwIfAborted();
    const origin = dshOrigin();
    const child = spawn(process.execPath, [entry, '--data-dir', dataDir, '--ui-dir', uiDir, '--port', '0'], {
      cwd: RUNTIME_DIR,
      env: runtimeEnv(origin, aiService.token),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    attachAIHost(child, aiService.complete);
    state.child = child;

    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    const capture = chunk => { stdout = (stdout + chunk).slice(-8000); };
    child.stdout.on('data', capture);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-8_000);
      for (const line of String(chunk).split('\n')) {
        if (line.trim()) log('warn', line.trim());
      }
    });

    const exited = new Promise((_, reject) => {
      child.once('error', (error) => reject(new Error(`无法启动 Cytisus 服务：${error.message}`)));
      child.once('exit', (code, signal) => {
        if (state.child !== child) return;
        if (!state.info) {
          reject(new Error(`Cytisus 服务启动即退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）${stderr ? `\n${stderr.trim()}` : ''}`));
        }
        log('warn', `Cytisus 服务已退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`);
        state.child = null;
        state.info = null;
      });
    });

    let timer, poll, cancel;
    const ready = new Promise((resolveReady, rejectReady) => {
      cancel = () => rejectReady(signal.reason);
      signal.addEventListener('abort', cancel, {once: true});
      timer = setTimeout(() => rejectReady(new Error(`Cytisus 服务在 ${START_TIMEOUT_MS / 1000} 秒内未就绪`)), START_TIMEOUT_MS);
      timer.unref?.();
      poll = setInterval(async () => {
        try {
          const parsed = JSON.parse(stdout.trim().split('\n').filter(Boolean).at(-1) || 'null');
          if (!parsed?.port) return;
          const runtimePath = join(dataDir, 'runtime.json');
          const info = JSON.parse(await readFile(runtimePath, 'utf8'));
          if (info.pid !== child.pid || typeof info.uiToken !== 'string' || !info.uiToken) return;
          resolveReady({
            url: `http://127.0.0.1:${info.port}/`,
            token: info.uiToken,
            port: info.port,
            dataDir,
            version: String(info.version || ''),
            product: String(info.product || 'Cytisus'),
          });
        } catch {
          /* not ready yet */
        }
      }, 120);
      poll.unref?.();
    });

    try {
      const info = await Promise.race([ready, exited]);
      signal.throwIfAborted();
      state.info = info;
      log('info', `Cytisus 工作台已启动：${info.url}（数据目录 ${dataDir}）`);
      return info;
    } catch (error) {
      if (state.child === child) await stop();
      throw error;
    } finally {
      clearTimeout(timer);
      clearInterval(poll);
      signal.removeEventListener('abort', cancel);
      child.stdout.off('data', capture);
      child.stdout.resume();
    }
  };

  const ensure = async () => {
    if (state.stopping) await state.stopping;
    if (disposed) throw new Error('Cytisus 插件已停止。');
    if (state.info) return state.info;
    if (state.starting) return state.starting;
    state.controller = new AbortController();
    state.starting = start(state.controller.signal).finally(() => {
      state.starting = null;
      state.controller = null;
    });
    return state.starting;
  };

  const route = {
    kind: 'exact',
    path: ROUTE,
    resource: async (request) => {
      const method = request.method.toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        return Response.json({ error: '只支持 GET/HEAD' }, { status: 405, headers: { Allow: 'GET, HEAD' } });
      }
      const requestOrigin = request.headers.get('origin');
      if (requestOrigin && requestOrigin !== dshOrigin()) {
        return Response.json({ error: '不受信任的来源' }, { status: 403 });
      }
      try {
        const info = await ensure();
        const researchAssistants=process.env.CYTISUS_DSH_RESEARCH_ASSISTANTS!=='0'&&existsSync(assistantEntry);
        return Response.json(researchAssistants?{...info,researchAssistants}:info, { headers: { 'Cache-Control': 'no-store' } });
      } catch (error) {
        log('error', `启动失败：${error?.stack || error}`);
        return Response.json({ error: error?.message || String(error) }, { status: 500, headers: { 'Cache-Control': 'no-store' } });
      }
    },
  };

  const aiRoute = { kind: 'exact', path: AI_ROUTE, handler: aiService.completeNode };
  const statusRoute = { kind: 'exact', path: AI_STATUS_ROUTE, resource: aiService.status };

  const toolRender = (_args, value) => [{
    type: 'text',
    text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
  }];
  const tool = (definition) => ({ ...definition, output: { schema: { type: 'object', additionalProperties: true, properties: {} }, render: toolRender } });

  const toolOffs = [];
  let disposed = false;
  const toolsReady = ensure().then(() => {
    if (disposed || !ctx.tools?.register) return;
    for (const item of createDshTools(dataDirPath())) {
      toolOffs.push(ctx.tools.register(tool({
        ...item,
        ...(item.name==='cytisus_prepare_research_coding'?{timeoutMs:250_000}:{}),
        async execute(args, execution) {
          if (disposed) throw new Error('Cytisus 插件已停止。');
          await ensure();
          return item.execute(args ?? {}, execution?.agent?.session?.id);
        },
      })));
    }
    log('info', '已注册 Cytisus 工具：'+toolOffs.length);
  }).catch(error => {
    for (const off of toolOffs.splice(0)) off();
    log('error', '初始化 Cytisus 工具失败：'+error.message);
  });

  ctx.effect(() => {
    const offs = [
      ctx.webServer.register(route),
      ctx.webServer.register(aiRoute),
      ctx.webServer.register(statusRoute),
    ];
    return () => {
      for (const off of offs) off();
      disposed = true;
      for (const off of toolOffs) off();
      void stop();
      void toolsReady.then(stop);
    };
  });

  return { start: ensure, stop };
}

export const __test = { createAIService };
