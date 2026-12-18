import React,{useEffect,useMemo,useState} from 'react';
import {errorMessage,request} from './api.js';
import './SuggestionReview.css';

export function confirmDiscardSuggestionDraft() {
  if(document.querySelector('.coding-review-scroll .codebook-review-items[data-unsaved-project-form=true]')){
    return window.confirm('放弃尚未保存的码本修改？');
  }
  return !document.querySelector('.suggestion-edit[data-unsaved-project-form=true]')||window.confirm('放弃尚未保存的建议修正？');
}

function codePath(code,codeMap) {
  const path=[];
  for(let node=code;node;node=codeMap.get(node.parentId))path.unshift(node.name);
  return path.join(' / ');
}

export function CodeGuidance({code}) {
  return <div className="coding-guidance">
    <strong>码本定义与使用边界</strong>
    <p>{code?.description||'该码尚未填写定义或纳入、排除条件。'}</p>
  </div>;
}

function isCurrentSource(document,source) {
  return Boolean(source&&document?.id===source.id&&document.sha256===source.sha256);
}

function contextFor(text,start,end) {
  const previous=start>0?text.lastIndexOf('\n',start-1):-1;
  const next=text.indexOf('\n',end);
  const afterNext=next<0?-1:text.indexOf('\n',next+1);
  let left=Math.max(0,previous<=0?0:text.lastIndexOf('\n',previous-1)+1,start-600);
  let right=Math.min(afterNext<0?text.length:afterNext,end+600);
  // A context limit must not display half an emoji or another surrogate pair.
  if(/[\uDC00-\uDFFF]/.test(text.charAt(left)))left--;
  if(/[\uDC00-\uDFFF]/.test(text.charAt(right)))right++;
  const quote=text.slice(start,end);
  return {
    before:(left?'…':'')+text.slice(left,start),
    quote,
    after:text.slice(end,right)+(right<text.length?'…':'')
  };
}

function ExactContext({text,start,end}) {
  const {before,quote,after}=contextFor(text,start,end);
  return <blockquote className="suggestion-source" aria-label="原文上下文">{before}<mark>{quote}</mark>{after}</blockquote>;
}

function SuggestionEditor({suggestion,document,state,codeMap,onDecision,onLocate,busy}) {
  const [openedAt]=useState(state.project.revision);
  const [replacementCode,setReplacementCode]=useState(suggestion.codeId);
  const [range,setRange]=useState({start:suggestion.start,end:suggestion.end});
  const [reason,setReason]=useState('');
  const selected=state.selection;
  const validSelection=selected.documentId===document.id&&selected.end>selected.start&&selected.end<=document.text.length;
  const adjusted=range.start!==suggestion.start||range.end!==suggestion.end||replacementCode!==suggestion.codeId;
  const changed=suggestion.codebookStale||adjusted;
  const dirty=adjusted||Boolean(reason.trim());
  const stale=openedAt!==state.project.revision;
  const duplicate=state.codings.some(item=>item.documentId===document.id&&item.codeId===replacementCode&&item.start===range.start&&item.end===range.end);
  const code=codeMap.get(replacementCode);
  const canSave=changed&&!stale&&!duplicate&&code&&reason.trim()&&!busy;
  const save=async e=>{
    e.preventDefault();
    if(!canSave)return;
    const originalCode=codeMap.get(suggestion.codeId)?.name||'已删除编码';
    const memo=`修正自「${originalCode}」建议（原范围 ${suggestion.start}–${suggestion.end}）\n${reason.trim()}`;
    const payload={documentId:document.id,...range,codeId:replacementCode,quote:document.text.slice(range.start,range.end),memo};
    await onDecision('transaction',{actions:[{action:'apply_coding',payload},{action:'reject_suggestion',payload:{id:suggestion.id}}]},'已保存修正后的人工编码，原建议已拒绝',openedAt);
  };
  return <form className="suggestion-edit" aria-label="修正编码建议" onSubmit={save} data-unsaved-project-form={dirty?'true':undefined}>
    <label>修正后的编码<select value={replacementCode} onChange={e=>setReplacementCode(e.target.value)}>
      {!codeMap.has(suggestion.codeId)?<option value={suggestion.codeId} disabled>原编码已删除</option>:null}
      {state.codes.map(item=><option key={item.id} value={item.id}>{codePath(item,codeMap)}</option>)}
    </select></label>
    {replacementCode!==suggestion.codeId?<CodeGuidance code={code}/>:null}
    <div className="suggestion-range">
      <span>修正范围 {range.start}–{range.end}</span>
      <button type="button" className="text-button" onClick={()=>onLocate({...range,documentId:document.id})}>在正文定位</button>
      <button type="button" className="text-button" disabled={!validSelection||stale||busy} onClick={()=>setRange({start:selected.start,end:selected.end})}>使用正文选区</button>
    </div>
    <p className="muted small">在中间的正文里选中文字，再使用该选区。</p>
    <ExactContext text={document.text} start={range.start} end={range.end}/>
    <label>修正理由<textarea value={reason} onChange={e=>setReason(e.target.value)} rows={2} maxLength={4500} required/></label>
    {stale?<p className="muted small" role="alert">项目内容已更新。请取消并重新打开修正表单。</p>:null}
    {duplicate?<p className="muted small">此范围已有同码正式引用。你可保留该引用，并在复核区拒绝原建议。</p>:null}
    <button className="button primary" type="submit" disabled={!canSave}>保存修正并拒绝原建议</button>
  </form>;
}

function SuggestionDetails({state,suggestion,source,readerDocument,codeMap,onDecision,onLocate,busy,editing,onEdit,checked,onBatchChange,batchFull}) {
  const [loaded,setLoaded]=useState(null);
  const [loadError,setLoadError]=useState(null);
  const [retry,setRetry]=useState(0);
  const sourceId=source?.id, sourceHash=source?.sha256;
  const document=isCurrentSource(readerDocument,source)?readerDocument:isCurrentSource(loaded,source)?loaded:null;
  const loadKey=JSON.stringify([sourceId,sourceHash,retry]);
  const needsDocument=Boolean(sourceId&&!document);
  useEffect(()=>{
    if(!needsDocument)return;
    const controller=new AbortController();
    request(`/api/documents/${encodeURIComponent(sourceId)}`,{signal:controller.signal}).then(({result})=>{
      if(!isCurrentSource(result,{id:sourceId,sha256:sourceHash}))throw new Error('资料版本已变化，请重新读取。');
      if(!controller.signal.aborted)setLoaded(result);
    }).catch(error=>{
      if(!controller.signal.aborted)setLoadError({key:loadKey,message:errorMessage(error)});
    });
    return ()=>controller.abort();
  },[needsDocument,sourceId,sourceHash,loadKey]);

  const exact=Boolean(document&&document.text.slice(suggestion.start,suggestion.end)===suggestion.text);
  const overlaps=item=>item.documentId===suggestion.documentId&&item.start<suggestion.end&&item.end>suggestion.start;
  const existing=state.codings.filter(overlaps);
  const failure=loadError?.key===loadKey?loadError.message:null;
  const rangeLabel=item=>`${Math.max(item.start,suggestion.start)}–${Math.min(item.end,suggestion.end)}`;

  return <div className="suggestion-details">
    <CodeGuidance code={codeMap.get(suggestion.codeId)}/>
    <section aria-label="资料证据">
      <div className="suggestion-range"><h3>原文上下文</h3><button className="text-button" disabled={busy||!exact} onClick={()=>onLocate(suggestion)}>在正文定位</button></div>
      {exact?<ExactContext text={document.text} start={suggestion.start} end={suggestion.end}/>:<>
        <blockquote className="suggestion-source">{suggestion.text}</blockquote>
        {failure?<p className="muted small" role="alert">{failure} <button className="text-button" onClick={()=>setRetry(n=>n+1)}>重新读取</button></p>:<p className="muted small" role="status">{document?'建议引文与当前正文不一致。':source?'正在读取原文上下文…':'原文资料已不可用。'}</p>}
      </>}
    </section>
    <dl className="suggestion-overlaps">
      <dt>重叠的正式编码</dt><dd>{existing.length?existing.slice(0,8).map(item=>`${codeMap.get(item.codeId)?.name}（${rangeLabel(item)}）`).join('、'):'无重叠编码'}{existing.length>8?`，另有 ${existing.length-8} 条`:null}</dd>
    </dl>
    <div className="suggestion-actions">
      <button className="button" disabled={busy||!exact} aria-expanded={editing} onClick={onEdit}>{editing?'取消修正':'调整范围或编码'}</button>
    </div>
    {editing&&exact?<SuggestionEditor {...{suggestion,document,state,codeMap,onDecision,onLocate,busy}}/>:null}
    {onBatchChange?<label className="check-row suggestion-batch-mark"><input type="checkbox" checked={checked} disabled={busy||!exact||editing||(!checked&&batchFull)} onChange={onBatchChange}/>加入批量采纳</label>:null}
  </div>;
}

const PAGE_SIZE=30;
const MAX_BATCH=500;

export function SuggestionReview({state,pending,readerDocument,onDecision,onLocate,busy}) {
  const [pageIndex,setPageIndex]=useState(0);
  const [selectedId,setSelectedId]=useState('');
  const [batch,setBatch]=useState(null);
  const [editingId,setEditingId]=useState('');
  const revision=state.project.revision;
  const codeMap=useMemo(()=>new Map(state.codes.map(code=>[code.id,code])),[state.codes]);
  const docMap=useMemo(()=>new Map(state.documents.map(document=>[document.id,document])),[state.documents]);
  const pendingMap=useMemo(()=>new Map(pending.map(item=>[item.id,item])),[pending]);
  if(!pending.length)return <div className="inspector-scroll suggestions no-suggestions">
    <h3>暂无待确认建议</h3><p>外部 Agent 提交的编码建议会显示在这里。</p>
  </div>;

  const lastPage=Math.floor((pending.length-1)/PAGE_SIZE);
  const page=Math.min(pageIndex,lastPage);
  const rows=pending.slice(page*PAGE_SIZE,(page+1)*PAGE_SIZE);
  const eligible=pending.filter(item=>!item.codebookStale);
  const quick=eligible.filter(item=>!item.previousEvidence);
  const selectedBatch=batch?.revision===revision?batch.ids.filter(id=>pendingMap.has(id)&&!pendingMap.get(id).codebookStale):[];
  const batchCount=selectedBatch.length;
  const editing=Boolean(editingId&&pendingMap.has(editingId));
  const bulkCount=Math.min(quick.length,MAX_BATCH);
  const acceptAll=()=>onDecision('accept_suggestions',{ids:quick.slice(0,bulkCount).map(item=>item.id)},`已采纳 ${bulkCount} 条建议`,revision);
  const changePage=next=>{if(confirmDiscardSuggestionDraft()){setPageIndex(next);setSelectedId('');setEditingId('')}};

  return <div className="inspector-scroll suggestions suggestion-review" aria-label="编码建议复核">
    <div className="suggestion-review-header">
      <h3>项目待确认建议</h3><span className="muted">{pending.length} 条</span>
    </div>
    {quick.length>1?<button className="button primary accept-all" disabled={busy||editing} onClick={acceptAll}>
      一键采纳{quick.length>MAX_BATCH?'前':quick.length===pending.length?'全部':''} {bulkCount} 条建议
    </button>:null}
    {quick.length>MAX_BATCH?<p className="muted small">按建议顺序每次最多采纳 {MAX_BATCH} 条。</p>:null}
    {rows.map(suggestion=>{
      const code=codeMap.get(suggestion.codeId),source=docMap.get(suggestion.documentId);
      const expanded=selectedId===suggestion.id,checked=selectedBatch.includes(suggestion.id);
      return <article className="suggestion" key={suggestion.id}>
        <div className="reference-heading"><span className="color-dot" style={{backgroundColor:code?.color}}/><strong>{code?codePath(code,codeMap):'已删除编码'}</strong></div>
        <small>{source?.name} · {suggestion.start}–{suggestion.end}{suggestion.origin==='ai'&&suggestion.actor?<> · 来源：{suggestion.actor}</>:null}</small>
        <blockquote className="suggestion-quote">{suggestion.text}</blockquote>
        {suggestion.previousEvidence?<details><summary>正文改动 · 查看原先的引文</summary><blockquote>{suggestion.previousEvidence.quote}</blockquote></details>:null}
        <section aria-label="建议理由"><p className="suggestion-review-note">{suggestion.rationale||'未提供理由'}</p></section>
        {suggestion.codebookStale?<p className="suggestion-codebook-stale">码本已变化，请让 Agent 重新生成建议，或在详情中手动修正。</p>:null}
        <div className="suggestion-actions">
          <button className="button" aria-expanded={expanded} disabled={busy} onClick={()=>{if(confirmDiscardSuggestionDraft()){setSelectedId(expanded?'':suggestion.id);setEditingId('')}}}>{expanded?'收起详情':'查看详情'}</button>
          <button className="button" disabled={busy} onClick={()=>{if(editingId!==suggestion.id||confirmDiscardSuggestionDraft())onDecision('reject_suggestion',{id:suggestion.id},'建议已拒绝',revision)}}>拒绝</button>
          <button className="button primary" disabled={busy||editing||suggestion.codebookStale} onClick={()=>onDecision('accept_suggestions',{ids:[suggestion.id]},'建议已采纳并写入正式编码',revision)}>采纳建议</button>
        </div>
        {expanded?<SuggestionDetails {...{state,suggestion,source,readerDocument,codeMap,onDecision,onLocate,busy,checked}}
          editing={editingId===suggestion.id} onEdit={()=>{if(confirmDiscardSuggestionDraft())setEditingId(editingId===suggestion.id?'':suggestion.id)}}
          onBatchChange={eligible.length>1&&!suggestion.codebookStale?()=>setBatch({revision,ids:checked?selectedBatch.filter(id=>id!==suggestion.id):[...selectedBatch,suggestion.id]}):null}
          batchFull={batchCount>=MAX_BATCH}/>:null}
      </article>;
    })}
    {lastPage>0?<div className="suggestion-actions suggestion-page">
      <button className="button" disabled={busy||page===0} onClick={()=>changePage(page-1)}>上一页</button>
      <span className="muted small">第 {page+1} / {lastPage+1} 页</span>
      <button className="button" disabled={busy||page===lastPage} onClick={()=>changePage(page+1)}>下一页</button>
    </div>:null}
    {batchCount?<details className="suggestion-batch" open>
      <summary>批量采纳预览 · {batchCount} 条</summary>
      <ul>{selectedBatch.map(id=>{const item=pendingMap.get(id);return item?<li key={id}><strong>{codeMap.get(item.codeId)?.name}</strong> · {docMap.get(item.documentId)?.name} · {item.start}–{item.end}<p>{item.text}</p></li>:null})}</ul>
      <div className="suggestion-actions"><button className="button" disabled={busy} onClick={()=>setBatch(null)}>清空</button><button className="button primary" disabled={busy||editing} onClick={()=>onDecision('accept_suggestions',{ids:selectedBatch},`已采纳 ${batchCount} 条已核对建议`,revision)}>采纳所选 {batchCount} 条</button></div>
    </details>:null}
  </div>;
}
