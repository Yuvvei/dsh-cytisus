import React,{useEffect,useState} from 'react';
import {copyText,errorMessage,request} from './api.js';

const phases={
  chat:'研究助手对话','chat.check':'对话引文校验',codebook:'生成码本草案','codebook.prepare':'准备码本草案',
  'codebook.check':'码本结构与引文校验','coding.run':'自动编码任务','coding.report':'生成编码方法报告','coding.batch':'批量编码与证据校验',
  report:'AI 全量分析','report.check':'报告字段与证据校验',
  'model.chat':'模型 · 助手对话','model.material':'模型 · 材料阅读','model.codebook':'模型 · 码本草案',
  'model.batch':'模型 · 批量编码','model.report':'模型 · AI 分析','model.methodReport':'模型 · 方法报告',
};
const outcomes={running:'运行中',success:'成功',failed:'失败',warning:'需核对',cancelled:'已暂停',interrupted:'运行中断'};
const checks={
  'window-capacity':'本段建议数量超过本地容量，请检查编码密度。',
  'report-json-normalized':'已在本机修正报告格式。',
  'report-lines':'已按分行格式解析报告。',
  'report-lines-invalid':'本段重试后仍无法解析。可更换模型后继续分析，已通过校验的进度保留。',
  'report-truncated':'模型回复已被截断，未采用不完整的报告。',
  'invalid-json':'模型回复无法解析为 JSON。',
  'material-summary':'材料摘要缺少有效的 summary 或 quotes。',
  'codebook-items':'模型未给出非空的 items 数组。',
  'codebook-schema':'码本字段缺失、类型错误或超出限制。',
  'codebook-evidence':'没有能在样本中逐字核实的码本例证。',
  'findings-limit':'findings 数组超过当前构建允许的条数。',
  'findings-array':'findings 缺失或类型有误。',
  'findings-schema':'报告字段缺失或不符合格式要求。',
  'evidence-unknown':'报告使用了证据目录之外的编号。',
  'evidence-overlap':'同一编号被同时用作支撑和反例。',
};
const errors={
  AI_UNAVAILABLE:'检查 DSH 当前是否已选模型且连接正常。',
  AI_BRIDGE_AUTH:'本机 DSH 拒绝了工作台连接。请完全退出并重新打开 DSH 后继续，无需缩小材料。',
  AI_BRIDGE_ROUTE:'请检查本机插件版本并重新打开 DSH。',
  AI_BRIDGE_DISCONNECTED:'工作台与 DSH 断开。请重新打开 DSH 后继续。',
  AI_BRIDGE_FAILED:'未收到有效的本机回执。请检查 DSH 插件后继续。',
  AI_UPSTREAM_FAILED:'检查 DSH 模型连接和上游状态码。',
  AI_MODEL_AUTH:'检查 DSH 模型的鉴权设置。',
  AI_MODEL_QUOTA:'检查当前模型的可用额度。',
  AI_RATE_LIMIT:'上游限流。稍后用同一操作复试。',
  AI_CONTEXT_LIMIT:'输入超过模型的上下文限制。可用较小的选材范围复试。',
  AI_OUTPUT_LIMIT:'模型达到输出上限。核对实际输出预算与推理档位。',
  AI_EMPTY_RESPONSE:'模型没有返回正文。核对模型与推理档位。',
  AI_TIMEOUT:'等待上游模型超时。',
  AUTO_CODING_NO_PROGRESS:'多轮校验后覆盖范围没有推进。请打开同一回执查看各批次的错误。',
  AI_CODING_VALIDATION_WARNING:'部分窗口或候选未通过校验。可在未提出编码建议的材料片段中核对。',
  AI_CHAT_CITATIONS_INVALID:'对话回复缺少可逐字核对的原文引文。',
  AI_RUNTIME_INTERRUPTED:'上一次工作台退出时，这一步还在运行。',
};
const bridges={ipc:'本机进程通道已连接',http:'旧版本机 HTTP 通道',disconnected:'本机进程通道已断开'};
const candidateChecks={anchor:'定位失败',question:'引用提问',boundary:'引文越界',code:'码本外编码',evidence:'缺少原文证据',unknown:'候选格式错误'};

export function AIReceipts({notify}){
  const [runtime,setRuntime]=useState('');
  const [items,setItems]=useState(null),[error,setError]=useState(''),[storageCode,setStorageCode]=useState('');
  useEffect(()=>{
    const controller=new AbortController();
    let timer;
    async function load(){
      try {
        const {result}=await request('/api/ai-receipts',{signal:controller.signal});
        if(controller.signal.aborted)return;
        setRuntime([result.pluginVersion&&'当前插件 '+result.pluginVersion,bridges[result.bridge]].filter(Boolean).join(' · '));
        setItems(result.items);setStorageCode(result.storageCode??'');setError('');
      }catch(cause){if(!controller.signal.aborted)setError(errorMessage(cause));}
      if(!controller.signal.aborted)timer=setTimeout(load,1500);
    }
    load();
    return()=>{clearTimeout(timer);controller.abort();};
  },[]);
  async function copyTrace(traceId){
    const receipts=items.filter(item=>item.traceId===traceId).sort((a,b)=>a.startedAt.localeCompare(b.startedAt));
    try {
      await copyText(JSON.stringify({format:'cytisus-ai-receipt',version:1,receipts},null,2));
      notify('已复制本次操作的 AI 回执');
    } catch {notify('无法访问剪贴板，请手动复制错误码。');}
  }
  return <div className="history-list">
    {runtime?<p className="muted small">{runtime}</p>:null}
    <p className="muted small">最近 200 条本机记录。复制同一次操作的关联回执，即可交给 Codex 排查。</p>
    {error?<p className="analysis-error" role="alert">{error}</p>:null}
    {storageCode?<p className="analysis-warning" role="status">本机记录文件暂不可用（{storageCode}）。</p>:null}
    {items===null&&!error?<p className="muted">正在读取回执…</p>:null}
    {items?.length===0?<p className="panel-empty">还没有 AI 回执。</p>:null}
    {items?.map(item=>{
      const details=Object.entries(item.rejectionCounts??{}).map(([key,count])=>candidateChecks[key]+' '+count).join(' · ');
      const description=checks[item.check]??errors[item.code];
      return <article className="ai-receipt-row" key={item.id}>
        <div>
          <strong>{phases[item.phase]??item.phase} · {outcomes[item.outcome]??item.outcome}</strong>
          <small>{new Date(item.startedAt).toLocaleString('zh-CN',{hour12:false})}
            {item.pluginVersion?` · 插件 ${item.pluginVersion}`:null}
            {item.durationMs!==undefined?` · ${(item.durationMs/1000).toFixed(1)} 秒`:''}
            {item.model?` · ${[item.provider,item.model].filter(Boolean).join(' / ')}`:''}
            {item.repair?' · 修正后重试':''}</small>
          {item.code?<code>{item.code}{item.bridgeStatus?` · 本机接口 ${item.bridgeStatus}`:''}{item.upstreamStatus?` · 上游 HTTP ${item.upstreamStatus}`:''}{item.causeCode?` · ${item.causeCode}`:''}</code>:null}
          {description?<small>{description}{item.field?` 字段 ${item.field}。`:''}{item.limit!==undefined?` 实际 ${item.actualCount}，限制 ${item.limit}。`:''}</small>:null}
          {details?<small>{details}</small>:null}
        </div>
        <button className="button" type="button" onClick={()=>copyTrace(item.traceId)} disabled={item.outcome==='running'}>复制回执</button>
      </article>;
    })}
  </div>;
}
