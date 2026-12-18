import React,{useEffect,useState} from 'react';
import {errorMessage,request} from './api.js';

export function previousReportScope(run) {
  if (!Array.isArray(run.reportSourceIds)) return false;
  const scope=new Set(run.reportSourceIds);
  return scope.size!==run.protocol.sourceIds.length||run.protocol.sourceIds.some(id=>!scope.has(id));
}

export function ReportScopeNotice({run}) {
  return previousReportScope(run)?<p className="analysis-warning">当前报告对应追加前的 {run.reportSourceIds.length} 份资料。请结合现有 {run.protocol.sourceIds.length} 份资料复核并更新报告。</p>:null;
}

function PriorBatchReview({runId,batch,documents,onLocate}) {
  const [status,setStatus]=useState(null);
  const [error,setError]=useState('');
  const load=async()=>{
    setError('');
    try {
      const {result}=await request('/api/auto-coding/tasks/'+batch.id+'?researchRunId='+runId);
      if(!result)throw new Error('本机未保留这批的进度记录。');
      setStatus(result);
    }catch(cause){setError(errorMessage(cause));}
  };
  return <>
    {!status?<button type="button" className="text-button" onClick={load}>查看本批复核记录</button>:null}
    {error?<p role="alert">{error}</p>:null}
    {status?<><DiscussionSegments task={status} {...{documents,onLocate}}/>
      {status.emptyWindows?.length?<details><summary>未提出建议 · {status.emptyWindows.length} 段</summary>
        {status.emptyWindows.map(item=><p key={item.id}>{documents.get(item.documentId)?.name} · {item.noCandidateReason}
          {item.sha256?<button type="button" className="text-button" onClick={()=>onLocate(item.documentId,item.start,item.end,item.sha256)}>查看原文</button>:null}
        </p>)}
      </details>:null}
      {!status.emptyWindows?.length&&!status.discussionSegments?.length?<p className="muted small">本机未记录待讨论或未提出建议的片段。</p>:null}
    </>:null}
  </>;
}

export function ResearchBatches({run,documents,busy,onAppend,onLocate}) {
  const [open,setOpen]=useState(false);
  const [selection,setSelection]=useState([]);
  const [status,setStatus]=useState(null);
  const [error,setError]=useState('');
  const included=new Set(run.protocol.sourceIds);
  const choices=[...documents.values()].filter(doc=>!included.has(doc.id)&&doc.length>0);
  const batches=run.sourceBatches??[];
  const taskId=run.autoCodingTaskId;
  useEffect(()=>{
    if(!open||!taskId)return;
    const controller=new AbortController();
    const query=new URLSearchParams({researchRunId:run.id});
    const refresh=async()=>{
      try {
        const {result}=await request('/api/auto-coding/tasks/'+encodeURIComponent(taskId)+'?'+query,{signal:controller.signal});
        if(!controller.signal.aborted)setStatus({id:taskId,revision:run.revision,result});
      } catch(cause) {if(!controller.signal.aborted)setError(errorMessage(cause));}
    };
    refresh();
    return ()=>controller.abort();
  },[open,taskId,run.id,run.revision]);
  const current=status?.id===taskId&&status?.revision===run.revision?status.result:null;
  const eligible=current?.stage==='windows-complete'&&!['running','reconcile'].includes(current.reportStatus);
  const selected=selection.filter(id=>choices.some(doc=>doc.id===id));
  const toggle=()=>{setOpen(value=>!value);setSelection([]);setStatus(null);setError('');};
  return <section className="workflow-report-section">
    <div className="research-subhead"><h4>研究资料 · {included.size} 份</h4>
      {!run.archived&&run.codebookApproved?<button type="button" className="button" aria-expanded={open} disabled={busy} onClick={toggle}>{open?'收起选材':'追加资料'}</button>:null}
    </div>
    {batches.length>0?<details><summary>资料批次 · {batches.length} 批</summary>
      <ol>{batches.map(batch=><li key={batch.id}>{batch.sourceIds.map(id=>documents.get(id)?.name??'已移出的资料').join('、')}
        <small className="muted"> · 码本 {batch.reviewId.slice(0,8)}</small>
        {batch!==batches.at(-1)?<PriorBatchReview runId={run.id} {...{batch,documents,onLocate}}/>:null}</li>)}</ol>
    </details>:null}
    {run.draftFromVersionId&&batches.length<2?<p className="muted small">新版码本回查覆盖当前范围的全部原文，包括以前未编码的片段。旧版证据可在历史版本查看。</p>:null}
    {open?<div className="batch-append-form">
      {error?<p role="alert" className="analysis-error">{error}</p>:null}
      {!choices.length?<p>项目中的资料已全部纳入。导入新资料后可在这里选择。</p>
        :!eligible?<p role="status">{!taskId?'请先启动并完成当前范围的编码与审核。':!current&&!error?'正在核对本轮进度…':'请在当前编码、建议审核和报告生成结束后追加资料。'}</p>
        :<><fieldset className="report-source-group"><legend>选择本批新增资料</legend>
          <button type="button" className="text-button" onClick={()=>setSelection(selected.length===choices.length?[]:choices.map(doc=>doc.id))}>{selected.length===choices.length?'取消全选':'全选新增资料'}</button>
          {choices.map(doc=><label key={doc.id}><input type="checkbox" checked={selected.includes(doc.id)} disabled={busy}
            onChange={event=>setSelection(list=>event.target.checked?[...list,doc.id]:list.filter(id=>id!==doc.id))}/> {doc.name}</label>)}
        </fieldset><p className="muted small">确认后可启动本批编码。先独立阅读新增内容，再对照批准码本，会增加模型调用和耗时。</p>
        <button type="button" className="button primary" disabled={!selected.length||busy} onClick={async()=>{
          if(await onAppend(selected)){setOpen(false);setSelection([]);}
        }}>确认追加{selected.length?' '+selected.length+' 份资料':''}</button></>}
    </div>:null}
  </section>;
}

export function DiscussionSegments({task,documents,onLocate}) {
  if(!task?.discussionSegments?.length)return null;
  return <details className="notice"><summary>待讨论片段 · {task.discussionSegments.length} 处</summary>
    <p>这些片段可能超出现有码本的范围，可回到原文判断是否需要调整编码。</p>
    <ul>{task.discussionSegments.map(({documentId,start,end,sha256,quote,reason},i)=><li key={documentId+':'+start+':'+end+':'+i}>
      <strong>{documents.get(documentId)?.name??'已移出的资料'}</strong><blockquote>{quote}</blockquote>{reason}
      {onLocate&&sha256===documents.get(documentId)?.sha256?<button type="button" className="text-button" onClick={()=>onLocate(documentId,start,end,sha256)}>查看原文</button>:null}
    </li>)}</ul>
  </details>;
}

