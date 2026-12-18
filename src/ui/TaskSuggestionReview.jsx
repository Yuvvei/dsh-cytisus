import React,{useState} from 'react';

export function TaskSuggestionReview({ids,suggestions,codes,disabled,onReview,onAcceptAll,onCorrect,documents,onLocate,scenes}) {
  const [limit,setLimit]=useState(30);
  const [editing,setEditing]=useState(null);
  const pending=new Set(ids);
  const items=suggestions.filter(item=>pending.has(item.id)&&item.status==='pending');
  const codeMap=new Map(codes.map(code=>[code.id,code]));
  if(!items.length)return null;
  return <section className="task-suggestion-review" aria-label="复核本任务建议">
    <header className="task-suggestion-heading">
      <div><h3>复核本任务建议</h3><small>{ids.length} 条待审</small></div>
      {onAcceptAll?<button type="button" className="button primary task-suggestion-all" disabled={disabled||Boolean(editing)}
        onClick={onAcceptAll}>采纳本任务全部建议</button>:null}
    </header>
    {items.slice(0,limit).map(item=><article key={item.id} className="task-suggestion-row">
      <strong>{codeMap.get(item.codeId)?.name??'编码建议'}</strong>
      <blockquote>{item.text}</blockquote>
      <small>{documents?.get(item.documentId)?.name} · 原文 {item.start}–{item.end}
        {item.sceneBasis?' · 参考场景：'+(scenes?.find(scene=>scene.id===item.sceneBasis.sceneId)?.title??item.sceneBasis.sceneId):''}</small>
      {item.rationale?<p className="muted small">{item.rationale}</p>:null}
      <div className="task-suggestion-actions">
        <button type="button" className="button primary" disabled={disabled||Boolean(editing)}
          onClick={()=>onReview('accept',[item.id])}>采纳</button>
        <button type="button" className="button" disabled={disabled||Boolean(editing)}
          onClick={()=>onReview('reject',[item.id])}>拒绝</button>
        {onCorrect&&codes.length>1?<button type="button" className="text-button" disabled={disabled||Boolean(editing)}
          onClick={()=>setEditing({id:item.id,codeId:'',reason:''})}>修改编码</button>:null}
        {onLocate&&documents?.has(item.documentId)?<button type="button" className="text-button" onClick={()=>
          onLocate(item.documentId,item.start,item.end,documents.get(item.documentId).sha256)}>跳到原文</button>:null}
      </div>
      {editing?.id===item.id?<form className="suggestion-edit" aria-label="修改本条编码" data-unsaved-project-form="true"
        onSubmit={async event=>{
          event.preventDefault();
          if(!disabled&&editing.codeId&&editing.reason.trim()&&await onCorrect(item.id,editing.codeId,editing.reason))setEditing(null);
        }}>
        <label>改用编码<select value={editing.codeId} disabled={disabled} required
          onChange={event=>setEditing({...editing,codeId:event.target.value})}>
          <option value="">选择编码</option>
          {codes.filter(code=>code.id!==item.codeId).map(code=><option key={code.id} value={code.id}>{code.name}</option>)}
        </select></label>
        <label>修改理由<textarea value={editing.reason} required maxLength={4500} rows={2} disabled={disabled}
          onChange={event=>setEditing({...editing,reason:event.target.value})}/></label>
        <div className="task-suggestion-actions">
          <button type="submit" className="button primary" disabled={disabled||!editing.codeId||!editing.reason.trim()}>保存修改</button>
          <button type="button" className="button" disabled={disabled} onClick={()=>setEditing(null)}>取消</button>
        </div>
      </form>:null}
    </article>)}
    {items.length>limit?<button type="button" className="button" onClick={()=>setLimit(value=>value+30)}>查看更多建议</button>:null}
  </section>;
}
