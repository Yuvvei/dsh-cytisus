import React,{useEffect,useState} from 'react';
import {request,errorMessage} from './api.js';

export function ResearchCodingLayer({run,layer,documents,projectCodings,onChanged}) {
  const [sourceId,setSourceId]=useState('');
  const [source,setSource]=useState(null);
  const [range,setRange]=useState(null);
  const [codeId,setCodeId]=useState('');
  const [shown,setShown]=useState(false);
  const [saving,setSaving]=useState(false);
  const [error,setError]=useState('');
  const [page,setPage]=useState(0);
  const [historyOpen,setHistoryOpen]=useState(false);
  const [historyPage,setHistoryPage]=useState(0);
  const [historyResult,setHistoryResult]=useState(null);
  useEffect(()=>{
    if (!historyOpen||!sourceId) return;
    const controller=new AbortController();
    const query=new URLSearchParams({documentId:sourceId,offset:String(historyPage*25)});
    request('/api/research-runs/'+run.id+'/coding-history?'+query,{signal:controller.signal})
      .then(({result})=>{if(!controller.signal.aborted)setHistoryResult({...result,sourceId});})
      .catch(cause=>{if(!controller.signal.aborted)setError(errorMessage(cause));});
    return ()=>controller.abort();
  },[historyOpen,historyPage,sourceId,run.id,run.revision]);
  useEffect(()=>{
    if (!shown||!sourceId) return;
    const controller=new AbortController();
    request('/api/documents/'+encodeURIComponent(sourceId),{signal:controller.signal}).then(({result})=>{
      if (!controller.signal.aborted) setSource(result);
    }).catch(cause=>{if (!controller.signal.aborted) setError(errorMessage(cause));});
    return ()=>controller.abort();
  },[shown,sourceId,documents.get(sourceId)?.sha256]);
  const document=source?.id===sourceId&&source.sha256===documents.get(sourceId)?.sha256?source:null;
  if (layer?.codebookReview?.status!=='approved') return null;
  const names=new Map(layer.codes.map(code=>[code.id,code.name]));
  const items=layer.codings.filter(item=>item.documentId===sourceId);
  const history=projectCodings.filter(item=>item.documentId===sourceId);
  const save=async(action,payload)=>{
    setSaving(true);setError('');
    try {
      await request('/api/research-runs/'+run.id+'/coding-layer',{method:'POST',body:JSON.stringify({
        action,payload,expectedRevision:run.revision,codebookVersionId:layer.codebookReview.id,
      })});
      setRange(null);
      await onChanged();
    } catch(cause) {
      setError(errorMessage(cause));
    } finally {setSaving(false);}
  };
  return <details className="workflow-report-section workflow-manual-layer" onToggle={event=>setShown(event.currentTarget.open)}>
    <summary>本任务人工编码 · {layer.codings.length} 条</summary>
    {shown?<div className="workflow-manual-body">
      <label>资料<select value={sourceId} onChange={event=>{setSourceId(event.target.value);setRange(null);setPage(0);setHistoryPage(0);setError('');}}>
        <option value="">选择资料</option>{run.protocol.sourceIds.filter(id=>documents.has(id)).map(id=><option key={id} value={id}>{documents.get(id).name}</option>)}
      </select></label>
      <label>当前码本<select value={codeId} onChange={event=>setCodeId(event.target.value)}>
        <option value="">选择编码</option>{layer.codes.map(code=><option key={code.id} value={code.id}>{code.parentId?'↳ ':''}{code.name}</option>)}
      </select></label>
      {document?<><label className="workflow-manual-wide">原文 · 拖选片段后应用编码
        <textarea rows={8} readOnly value={document.text} onSelect={event=>{
          const {selectionStart:start,selectionEnd:end}=event.currentTarget;
          setRange(start<end?{documentId:document.id,start,end,quote:document.text.slice(start,end)}:null);
        }}/></label>
        <button type="button" className="button primary" disabled={!range||!names.has(codeId)||saving||run.archived}
          onClick={()=>save('apply_coding',{...range,codeId})}>应用选中编码</button>
        <div className="workflow-manual-wide">
          <h4>已编码片段 · {items.length} 条</h4>
          <ul>{items.slice(page*20,(page+1)*20).map(item=><li key={item.id}><strong>{names.get(item.codeId)}</strong>
            <details><summary><mark>{item.text}</mark></summary><p>
              {document.text.slice(Math.max(0,item.start-120),item.start)}<mark>{item.text}</mark>{document.text.slice(item.end,item.end+120)}
            </p></details>
            {item.origin==='manual'?<button type="button" className="text-button" disabled={saving||run.archived}
              onClick={()=>{if(window.confirm('移除此任务中的这条人工编码？'))save('remove_coding',{id:item.id});}}>移除</button>:null}
          </li>)}</ul>
          {items.length>20?<div className="research-actions">
            <button type="button" className="button" disabled={!page} onClick={()=>setPage(n=>n-1)}>上一页</button>
            <button type="button" className="button" disabled={(page+1)*20>=items.length} onClick={()=>setPage(n=>n+1)}>下一页</button>
          </div>:null}
          {history.length?<details onToggle={event=>setHistoryOpen(event.currentTarget.open)}><summary>项目历史编码 · {history.length} 条</summary>
            <p>核对原文并选择当前码本中的编码，确认后可复制单条历史引文。本项目的原记录会保留。</p>
            <ul>{(historyResult?.sourceId===sourceId&&historyResult.offset===historyPage*25?historyResult.items:[]).map(item=><li key={item.id}>
              <blockquote>{item.text}</blockquote><small>{item.usedBy.length?'可核对的历史关联：'+item.usedBy.join('、'):'历史归属未确认'}</small>
              <button type="button" className="text-button" disabled={!names.has(codeId)||saving||run.archived}
                onClick={()=>{if(window.confirm('将此引文复制到当前任务，并应用「'+names.get(codeId)+'」？'))
                  save('claim_history',{id:item.id,codeId});}}>复制到当前任务</button>
            </li>)}</ul>
            {history.length>25?<div className="research-actions">
              <button type="button" className="button" disabled={!historyPage} onClick={()=>setHistoryPage(n=>n-1)}>上一页</button>
              <button type="button" className="button" disabled={(historyPage+1)*25>=history.length} onClick={()=>setHistoryPage(n=>n+1)}>下一页</button>
            </div>:null}
          </details>:null}
        </div>
      </>:null}
      {error?<p className="analysis-error workflow-manual-wide" role="alert">{error}</p>:null}
    </div>:null}
  </details>;
}
