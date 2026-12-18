export function estimatedCost({inputTokens,outputTokens},rates){
  const values=['input','output'].map(key=>String(rates?.[key]??'').trim());
  if(values.some(v=>!v||!Number.isFinite(Number(v))||Number(v)<0))return null;
  const amount=(inputTokens*Number(values[0])+outputTokens*Number(values[1]))/1e6;
  return Number.isFinite(amount)?amount:null;
}

export function estimateSummary(value,rates){
  const amount=estimatedCost(value,rates);
  const price=amount===null?'费用未知（需填单价）':amount>0&&amount<0.01?'预计不足 ¥0.01':'预计 ¥'+amount.toFixed(2);
  const scope={combined:'草案与编码合计',report:'报告分析',coding:'具体编码',codebook:'码本草案'}[value.phase];
  const batches=value.phase==='coding'?` · 本次 ${value.windows} 个窗口 · 任务共 ${value.pages} 批`:'';
  return `${scope}${batches} · 预计 ${value.calls} 次调用 · ${price}`;
}
