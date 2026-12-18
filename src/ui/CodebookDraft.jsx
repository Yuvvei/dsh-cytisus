import {generatedCodebookStructureIssues} from '../shared/codebook-structure.mjs';
import React,{useMemo,useState} from 'react';
import './CodebookReview.css';

export function orderedItems(items) {
  const children=new Map();
  for(const item of items){
    const parent=item.parentKey??null;
    if(!children.has(parent))children.set(parent,[]);
    children.get(parent).push(item);
  }
  const result=[];
  function append(parent) {
    for(const item of children.get(parent)??[]){
      result.push(item);
      append(item.key);
    }
  }
  append(null);
  return result;
}

export function CodebookDraft({review,revision,onDecision,busy}) {
  const [removed,setRemoved]=useState(()=>new Set());
  const [names,setNames]=useState(()=>new Map());
  const ordered=useMemo(()=>orderedItems(review.items),[review.items]);
  const labels=new Map(ordered.map(item=>[item.key,names.get(item.key)??item.name]));
  const kept=new Set();
  for(const item of ordered){
    if(!removed.has(item.key)&&(!item.parentKey||kept.has(item.parentKey)))kept.add(item.key);
  }
  const keep=ordered.filter(item=>kept.has(item.key)).map(item=>({
    key:item.key,
    ...(!item.existingCodeId&&labels.get(item.key)!==item.name?{name:labels.get(item.key).trim()}:{}),
  }));
  const structureIssues=review.source==='generated'?generatedCodebookStructureIssues(
    ordered.filter(item=>kept.has(item.key)),review.researchBasis?.targetDepth,review.researchBasis?.minimumRoots):[];
  const canConfirm=!busy&&keep.length>0&&keep.every(item=>item.name!=='')&&!structureIssues.length;

  function toggle(key) {
    setRemoved(previous=>{
      const next=new Set(previous);
      if(next.has(key))next.delete(key);
      else next.add(key);
      return next;
    });
  }

  return <>
    <p className="codebook-review-note">勾选本轮要用的编码。取消上级会同时排除它的下级，新编码可直接改名。</p>
    <ul className="codebook-review-items" data-unsaved-project-form={Boolean(removed.size||keep.some(item=>item.name!==undefined))?'true':undefined}>
      {ordered.map(item=>{
        const parentExcluded=Boolean(item.parentKey&&!kept.has(item.parentKey));
        const picked=kept.has(item.key);
        return <li key={item.key} className={item.parentKey?'codebook-review-child':undefined}>
          <label className="codebook-review-check">
            <input type="checkbox" checked={picked} disabled={busy||parentExcluded} onChange={()=>toggle(item.key)} aria-label={`保留 ${item.name}`}/>
            <strong>{item.name}</strong>
            {item.existingCodeId?<span className="muted small">复用现有编码</span>:null}
          </label>
          {item.parentKey?<small className="muted">上级：{labels.get(item.parentKey)?.trim()}</small>:null}
          {item.description?<p>{item.description}</p>:null}
          {item.inclusion?<p className="muted small">纳入：{item.inclusion}</p>:null}
          {item.exclusion?<p className="muted small">排除：{item.exclusion}</p>:null}
          {item.example?<blockquote className="codebook-review-example"><span>示例</span>{item.example}</blockquote>:null}
          {!item.existingCodeId&&picked?<label className="codebook-review-name">
            <span>确认使用的名称</span>
            <input aria-label={`修改 ${item.name} 的名称`} value={labels.get(item.key)} maxLength={200} disabled={busy}
              onChange={event=>{const name=event.target.value;setNames(previous=>new Map(previous).set(item.key,name))}}/>
          </label>:null}
        </li>;
      })}
    </ul>
    <div className="codebook-review-actions">
      {structureIssues.map(issue=><p className="analysis-warning" key={issue}>{issue}</p>)}
      <span className="muted small" role="status">已选 {keep.length} / {ordered.length} 个编码</span>
      <button className="button primary" disabled={!canConfirm} onClick={()=>onDecision('resolve_codebook_review',{id:review.id,keep},'编码主题已确认，可继续生成具体编码建议',revision)}>确认保留的编码主题</button>
      <button className="button" disabled={busy} onClick={()=>onDecision('resolve_codebook_review',{id:review.id,keep:[]},'已退回编码主题方案',revision)}>退回方案</button>
    </div>
  </>;
}
