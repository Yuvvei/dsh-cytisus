/** DSH model bridge used by the local Cytisus runtime. */
import {researchStage,RESEARCH_MS,CHAT_MS,BRIDGE_GRACE_MS} from '../shared/dsh-policy.mjs';
import http from 'node:http';
import {IPC_URL, createIPCTransport} from './dsh-ipc.mjs';

export class AIError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const fail = (code, message, status) => { throw new AIError(code, message, status); };
function bridgeFailure(code, message, bridgeStatus, cause) {
  const error = new AIError(code, message, 503);
  if (bridgeStatus) error.bridgeStatus = bridgeStatus;
  if (['ECONNREFUSED','ECONNRESET','EPIPE','ERR_IPC_CHANNEL_CLOSED','ETIMEDOUT'].includes(cause?.code)) {
    error.cause = {code:cause.code};
  }
  throw error;
}

const RESPONSE_LIMIT = 4 * 1024 * 1024;
const timing=value=>Number.isSafeInteger(value)&&value>=0&&value<=86_400_000?value:undefined;
const transportDetails=({provider,model,upstreamStatus,attempts,effectiveMaxTokens,reasoningEffort,finishReason,
  firstTextMs,firstParagraphMs,usage})=>({provider,model,upstreamStatus,attempts,effectiveMaxTokens,reasoningEffort,finishReason,
  firstTextMs:timing(firstTextMs),firstParagraphMs:timing(firstParagraphMs),usage});
const HOST_ERRORS=new Set(['AI_CONTEXT_LIMIT','AI_MODEL_QUOTA','AI_MODEL_AUTH','AI_RATE_LIMIT','AI_CONTENT_FILTER',
  'AI_MODEL_UNAVAILABLE','AI_MODEL_PARAMETERS','AI_TIMEOUT','AI_MODEL_TEMPORARY','AI_OUTPUT_LIMIT','AI_EMPTY_RESPONSE',
  'AI_UPSTREAM_FAILED','AI_CANCELLED']);

function postToHost(url, {method,headers,body,signal}) {
  return new Promise((resolve,reject)=>{
    // DSH sends headers after generation. The caller's deadline must cover the full host deadline.
    const request=http.request(url,{method,headers,signal,timeout:0},response=>{
      const status=response.statusCode;
      if (status>=300&&status<400) {
        response.resume();
        resolve({ok:false,status,text:async()=>''});
        return;
      }
      resolve({ok:status>=200&&status<300,status,async text(){
        let raw='';
        for await (const chunk of response.setEncoding('utf8')) raw+=chunk;
        return raw;
      }});
    });
    request.once('error',reject);
    request.end(body);
  });
}

export function createDshAI({ url, token, transport, getContext, timeoutMs = CHAT_MS+BRIDGE_GRACE_MS } = {}) {
  const available = typeof url === 'string' && (url === IPC_URL || /^http:\/\/127\.0\.0\.1:\d+\//.test(url))
    && typeof token === 'string' && token.length >= 32;
  transport ??= available && url === IPC_URL ? createIPCTransport() : postToHost;
  const defaultModelLabel = 'DSH 已配置模型';
  const localContext = {};
  async function complete({ prompt, system = '', maxTokens = 768, temperature = 0.2, sessionReasoning = false, retryEmptyReasoning = false, providerOutputBudget = false, compactRetry = false, codebookSynthesis = false, codebookReading = false, researchPhase, managedCoding, signal } = {}) {
    if (!available) fail('AI_UNAVAILABLE', '当前工作台没有连接 DSH 模型。', 503);
    if (typeof prompt !== 'string' || !prompt.trim()) fail('INVALID_AI_REQUEST', 'AI 请求缺少内容。', 400);
    const askedMaxTokens = maxTokens;
    const stage=researchStage({researchPhase,codebookReading,codebookSynthesis});
    const timeout = AbortSignal.timeout(stage?RESEARCH_MS+BRIDGE_GRACE_MS:timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    // 系统提示并进用户消息再发送：宿主把它当独立字段转给提供方时，ChatECNU 会回
    // 空流（实测码本请求 300 ms 返回空正文），合并后各家提供方都能正常出结果。
    const instruction = typeof system === 'string' ? system.trim() : '';
    const mergedPrompt = instruction ? `${instruction}\n\n---\n\n${prompt}` : prompt;
    const context = getContext ? getContext() : localContext;
    const {sessionId} = context ?? {};
    let response;
    try {
      response = await transport(url, {
        method: 'POST', redirect: 'error', signal: requestSignal,
        headers: { 'Content-Type': 'application/json', 'x-cytisus-ai-token': token,
          ...(sessionId ? { 'x-cytisus-dsh-session': sessionId } : {}) },
        body: JSON.stringify({ prompt: mergedPrompt, system: '', ...(providerOutputBudget?{providerOutputBudget:true}:{maxTokens:askedMaxTokens}), temperature,
          ...(compactRetry?{compactRetry:true}:{}),...(managedCoding?{managedCoding:true}:{}),...(researchPhase?{researchPhase}:{}),...(sessionReasoning?{sessionReasoning:true}:{}),...(retryEmptyReasoning?{retryEmptyReasoning:true}:{}),...(codebookReading?{codebookReading:true}:{}),...(codebookSynthesis?{codebookSynthesis:true}:{}) }),
      });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (timeout.aborted || error?.name === 'TimeoutError') fail('AI_TIMEOUT', '等待 DSH 模型超时。你可以继续手工编码。', 504);
      bridgeFailure('AI_BRIDGE_DISCONNECTED', '工作台与本机 DSH 的连接已中断。请重新打开 DSH 和工作台后继续。', undefined, error);
    }
    let raw;
    try{raw=await response.text();}
    catch(error){
      if(signal?.aborted)throw signal.reason;
      if(timeout.aborted)fail('AI_TIMEOUT','等待 DSH 模型超时。',504);
      bridgeFailure('AI_BRIDGE_DISCONNECTED','读取本机 DSH 回执时连接中断。请重新打开工作台后继续。', undefined, error);
    }
    if (!providerOutputBudget&&raw.length > RESPONSE_LIMIT) fail('AI_INVALID_RESPONSE', 'DSH 模型返回内容过长。', 502);
    if (!response.ok) {
      let receipt;
      try { receipt=JSON.parse(raw); } catch { /* non-JSON */ }
      const message=typeof receipt?.error==='string'?receipt.error:'';
      if(HOST_ERRORS.has(receipt?.code))throw Object.assign(new AIError(receipt.code,message||'DSH 模型未能完成请求。',response.status),
        transportDetails(receipt));
      if(!providerOutputBudget&&response.status===400&&askedMaxTokens>8192&&/token|输出预算|^AI 请求字段无效$/iu.test(message)){
        // Old bridge compatibility is scoped to this request.
        return complete({prompt,system,maxTokens:8192,temperature,sessionReasoning,retryEmptyReasoning,compactRetry,codebookSynthesis,codebookReading,researchPhase,managedCoding,signal});
      }
      if ([401,403].includes(response.status)) bridgeFailure('AI_BRIDGE_AUTH','本机 DSH 拒绝了工作台的连接。请完全退出并重新打开 DSH 后继续。', response.status);
      if ([404,405].includes(response.status) || (response.status >= 300 && response.status < 400))
        bridgeFailure('AI_BRIDGE_ROUTE','未找到本机 DSH 模型接口。请检查插件版本并重新打开 DSH。', response.status);
      if (response.status === 413) fail('AI_CONTEXT_LIMIT','本次请求超出本机接口的容量。请缩小材料范围。',413);
      if (response.status === 503) fail('AI_UNAVAILABLE', '请先在 DSH 当前对话中选择可用的模型，然后重试。', 503);
      if (response.status === 429) fail('AI_RATE_LIMIT', 'DSH 模型暂时限流，请稍后再试。', 429);
      if (response.status === 504) fail('AI_TIMEOUT', '等待 DSH 模型超时。你可以继续手工编码。', 504);
      bridgeFailure('AI_BRIDGE_FAILED', '本机 DSH 没有返回可识别的模型回执。请检查 DSH 模型连接后继续。', response.status);
    }
    let data;
    try { data = JSON.parse(raw); } catch { bridgeFailure('AI_BRIDGE_FAILED', '本机 DSH 返回了无法解析的回执。请重新打开 DSH 后继续。'); }
    if (typeof data?.text !== 'string' || !data.text.trim()) {
      fail('AI_INVALID_RESPONSE', 'DSH 模型没有返回可用文本。', 502);
    }
    if (context && typeof data.model === 'string' && data.model.trim()) context.modelLabel = `DSH · ${data.model.trim()}`;
    return {text:data.text,...transportDetails(data)};
  }

  return {
    complete,
    get available() { return available; },
    get bridge() {
      if (!available) return undefined;
      return url === IPC_URL ? (process.connected ? 'ipc' : 'disconnected') : 'http';
    },
    get modelLabel() { return (getContext ? getContext() : localContext)?.modelLabel ?? defaultModelLabel; },
  };
}
