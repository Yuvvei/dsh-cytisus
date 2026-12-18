import {useEffect,useState} from 'react';
import {request,errorMessage} from './api.js';

export function qualityFor(run,signal){
  return request('/api/research-runs/'+encodeURIComponent(run.id)+'/quality',{signal}).then(body=>body.result);
}

export function qualitySummary({failed,missing,issues}){
  return [failed>0&&failed+' 份处理失败',missing>0&&missing+' 份缺少本机进度',issues.length>0&&issues.length+' 项提示'].filter(Boolean).join(' · ');
}

export function ResearchQuality({run,documents,busy,onRetry,onLocate,refresh}) {
  const [data,setData]=useState(null);
  const [error,setError]=useState('');
  const [attempt,setAttempt]=useState(0);
  const [limit,setLimit]=useState(8);
  useEffect(()=>{
    const controller=new AbortController();
    const {signal}=controller;
    setError('');
    const timer=setTimeout(()=>qualityFor(run,signal).then(result=>{
      if(!signal.aborted)setData(result);
    }).catch(e=>{if(!signal.aborted)setError(errorMessage(e));}),250);
    return ()=>{clearTimeout(timer);controller.abort();};
  },[run.id,run.revision,run.autoCodingTaskId,refresh,attempt]);
  if(error)return <p className="analysis-warning" role="alert">复核记录暂不可用。{error} <button className="text-button" onClick={()=>setAttempt(n=>n+1)}>重试</button></p>;
  if(!data)return <p className="muted small">正在核对研究记录…</p>;
  const summary=qualitySummary(data);
  return <section className={'study-quality'+(summary?' has-notes':'')}>
    <details>
      <summary>研究复核 <span>{summary||'已有正式引文的资料 '+data.coded+' / '+data.total+' 份'}</span></summary>
      <p>纳入 {data.total} 份，有正式引文 {data.coded} 份。请核对未编码的内容和反例，提示不会自动写入报告。</p>
      {data.issues.slice(0,limit).map(({kind,title,detail,anchors=[]},index)=><article key={index}>
        <strong>{kind} · {title}</strong>
        <p>{detail}</p>
        {anchors.map(({documentId,start,end,sha256,quote},i)=>{
          const doc=documents.get(documentId);
          return <blockquote key={i}>{quote}<br/>
            {doc&&sha256===doc.sha256&&onLocate?<button type="button" className="text-button" onClick={()=>onLocate(documentId,start,end,sha256)}>{doc.name} · 查看原文</button>:<small>{doc?.name||'资料已移除'}</small>}
          </blockquote>;
        })}
      </article>)}
      {data.issues.length>limit?<button type="button" className="text-button" onClick={()=>setLimit(n=>n+8)}>展开更多提示</button>:null}
      {onRetry&&data.retryable?<p>已跳过的内容没有自动计为有效证据。可在任务详情补跑当前批次的失败资料。</p>:null}
    </details>
    {onRetry&&data.retryable?<button className="button" disabled={busy} onClick={onRetry}>补跑本批失败资料</button>:null}
    {!onRetry&&data.retryable&&run.stage!=='ready'?<p>返回任务详情可补跑本批失败资料。</p>:null}
  </section>;
}
