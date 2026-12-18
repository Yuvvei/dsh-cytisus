// Provider errors may contain request bodies, credentials, and source text.
export function modelFailure(cause) {
  const detail=cause?.failure??cause?.providerError??cause?.error??cause;
  const code=detail?.code;
  const httpCode=typeof code==='string'?/^HTTP_(\d{3})$/u.exec(code)?.[1]:undefined;
  const upstreamStatus=Number(detail?.status??detail?.statusCode??detail?.response?.status??cause?.status??httpCode);
  const signature=[detail?.kind,detail?.type,detail?.code,detail?.name,detail?.message,
    typeof detail==='string'?detail:undefined,cause?.kind,cause?.code,cause?.message]
    .filter(value=>typeof value==='string').join(' ').slice(0,4096).toLowerCase();
  const failure=(code,status,error,retry)=>({code,status,error,retry,
    ...(Number.isInteger(upstreamStatus)&&upstreamStatus>=400&&upstreamStatus<=599?{upstreamStatus}:{})});
  const status=upstreamStatus;
  if(/context.length|context.window|context_length_exceeded|too many input tokens|input is too long|maximum context|上下文.{0,8}(?:过长|超|不足)/u.test(signature)){
    return failure('AI_CONTEXT_LIMIT',422,'当前模型的上下文空间不足。可以缩小本次纳入的资料范围，或在 DSH 选择支持更长上下文的模型。');
  }
  if(['QUOTA','ACCOUNT_QUOTA'].includes(code)||/insufficient.quota|quota.exceeded|credit.balance|insufficient.balance|payment.required|余额不足|额度耗尽/u.test(signature)||status===402){
    return failure('AI_MODEL_QUOTA',402,'当前 DSH 模型的账户额度不足。请查看模型提供方的余额或配额。');
  }
  if(['AUTH','ACCOUNT_SIGN_IN_REQUIRED','ACCOUNT_TOKEN_INVALID','INVALID_CREDENTIAL','MISSING_CREDENTIAL'].includes(code)||
      status===401||status===403||/unauthori[sz]ed|forbidden|invalid.api.key|authentication|permission.denied/u.test(signature)){
    return failure('AI_MODEL_AUTH',503,'当前 DSH 模型的认证或访问权限有问题。请检查 DSH 中的模型连接。');
  }
  if(status===429||/rate.limit|too many requests/u.test(signature)){
    const wait=detail?.providerRetryAfterMs;
    return {...failure('AI_RATE_LIMIT',429,'当前 DSH 模型暂时限流。请稍后重试。'),
      ...(Number.isFinite(wait)&&wait>=0&&wait<=2000?{retry:'transient',wait}:{})};
  }
  if(/content.filter|content.refused|content.policy|content.management|safety.violation/u.test(signature)){
    return failure('AI_CONTENT_FILTER',422,'当前模型的提供方拦截了这次请求或回答。');
  }
  if(['NO_ADAPTER','MODEL_UNSUPPORTED'].includes(code)||status===404||/model.not.found|model.not.available|unknown.model/u.test(signature)){
    return failure('AI_MODEL_UNAVAILABLE',503,'当前模型在提供方不可用。请检查 DSH 中选择的模型。');
  }
  if(code==='UNSUPPORTED_REASONING_EFFORT'||/[\s_](?:unsupported|invalid).{0,20}reasoning[._ ]effort/u.test(' '+signature)||
      status===400||status===422||/invalid.request|unsupported.parameter|unknown.parameter/u.test(signature)){
    const budget=/max.tokens|max.completion.tokens|max.output.tokens/u.test(signature);
    const reasoning=/reasoning.effort|thinking.budget|reasoning.level/u.test(signature);
    const required=/required|missing|must provide/u.test(signature);
    return failure('AI_MODEL_PARAMETERS',422,'当前模型拒绝了请求参数。请检查 DSH 的模型和推理设置，或选择其他模型。',
      /temperature/u.test(signature)&&!required?'omit-temperature':budget?(required?'add-budget':'omit-budget'):reasoning?(required?undefined:'omit-reasoning'):undefined);
  }
  if(status===408||status===504||/timeout|timed.out|etimedout/u.test(signature)){
    return failure('AI_TIMEOUT',504,'当前 DSH 模型未能在等待时间内返回。请稍后重试。','transient');
  }
  if(['SERVER','TRANSPORT','EMPTY_RESPONSE','STREAM_CLOSED','MALFORMED_RESPONSE'].includes(code)||status>=500||
      /overload|temporar|econnreset|econnrefused|eai_again|socket|network|fetch failed|connection.reset/u.test(signature)){
    return failure('AI_MODEL_TEMPORARY',502,'当前 DSH 模型或网络暂时不可用。请稍后重试。','transient');
  }
  if(status>=400)return failure('AI_UPSTREAM_FAILED',502,'当前模型的提供方拒绝了请求。请到 DSH 检查该模型是否可用。');
  return failure('AI_UPSTREAM_FAILED',502,'DSH 模型提前终止，提供方没有给出可识别的原因。请稍后重试，或在 DSH 主对话检查当前模型。','unknown');
}
