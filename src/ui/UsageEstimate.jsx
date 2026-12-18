import React,{useEffect,useState} from 'react';
import {request} from './api.js';
import {estimateSummary} from './usage-estimate.mjs';

const key='cytisus:estimate-prices';
const labels={reading:'阅读',comparison:'对照',synthesis:'码本综合',pilot:'试编码',coding:'编码',report:'报告'};
function prices(){
  try{return JSON.parse(sessionStorage.getItem(key))??{};}catch{return {};}
}
async function estimate(id,body,signal){
  const {result}=await request('/api/research-runs/'+encodeURIComponent(id)+'/estimate',{
    method:'POST',body:JSON.stringify(body),signal,
  });
  return result;
}
export async function estimateText(id,phase,action){
  try{
    return estimateSummary(await estimate(id,{phase,action}),prices())+'。拆分、补充对照或重试会增加用量。';
  }catch{return '暂时无法预估调用次数和费用。';}
}

export function PlannedUsage({run,phase='coding',action='start',reference='',resume=false}){
  const [data,setData]=useState(null);
  const id=run?.protocol.assistant?run.id:null;
  const revision=run?.revision;
  useEffect(()=>{
    if(!id)return;
    setData(null);
    const controller=new AbortController();
    const timer=setTimeout(()=>{
      estimate(id,{phase,action,reference,resume},controller.signal).then(value=>{
        if(!controller.signal.aborted)setData(value);
      }).catch(()=>{if(!controller.signal.aborted)setData(false);});
    },phase==='report'?250:0);
    return ()=>{clearTimeout(timer);controller.abort();};
  },[id,revision,phase,action,reference,resume]);
  if(!id)return null;
  if(!data)return <p className="muted small">{data===false?'暂时无法预估调用次数和费用。':'正在预估用量…'}</p>;
  return <UsageEstimate value={data}/>;
}

export function UsageEstimate({value}){
  const [rates,setRates]=useState(prices);
  if(!value)return null;
  function change(name,price){
    const next={...rates,[name]:price};
    setRates(next);
    try{sessionStorage.setItem(key,JSON.stringify(next));}catch{/* session storage may be disabled */}
  }
  const next=value.coding;
  const combined=next&&{phase:'combined',calls:value.calls+next.calls,inputTokens:value.inputTokens+next.inputTokens,
    outputTokens:value.outputTokens+next.outputTokens};
  return <div className="usage-estimate">
    <strong>{estimateSummary(value,rates)}</strong>
    <div>约 {value.inputTokens.toLocaleString()} 输入 / {value.outputTokens.toLocaleString()} 输出 token。拆分、额外对照和重试另计。</div>
    {next?<div>批准后另有 {next.windows} 个窗口，自动分 {next.pages} 批。{estimateSummary(combined,rates)}。报告按复核后的证据另估。</div>:null}
    <details><summary>填写单价与查看估算依据</summary>
      <div className="usage-prices">{['input','output'].map(name=><label key={name}>{name==='input'?'输入':'输出'}（元 / 百万 token）
        <input type="number" min="0" step="any" placeholder="未填写" value={rates[name]??''} onChange={e=>change(name,e.target.value)}/>
      </label>)}</div>
      <div>{Object.entries(value.steps).map(([stage,n])=>labels[stage]+' '+n+' 次').join(' · ')}</div>
      <div>{next?'预估后续编码时，暂按每次附带 10 KB 码本计算，审批时重新估算。':null}输入按每 2.5 字节约 1 token 加每次 1,000 提示 token 粗估，含预估的中间材料。输出按阶段每次约 900 至 6,000 token 估算，本阶段请求上限合计 {value.ceiling.toLocaleString()} token。费用按输入与输出分别乘单价相加。单价仅本页签记忆，换模型请核对。未计缓存折扣和推理费用，以实际账单为准。</div>
    </details>
  </div>;
}
