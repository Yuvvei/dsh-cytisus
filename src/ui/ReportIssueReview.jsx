import React,{useEffect,useRef,useState} from 'react';
import {MAX_UNRESOLVED as limit,MAX_AI_QUESTION_LENGTH as length} from '../shared/report-limits.mjs';

export function ReportIssueReview({review,onSubmit,onDiscard,disabled,error,onDirty}){
  const [rows,setRows]=useState(()=>review.rows.map((row,index)=>({...row,index})));
  const heading=useRef(null);
  const edited=rows.some((r,i)=>r.removed||r.text!==review.rows[i].text);
  useEffect(()=>{onDirty(edited);return()=>onDirty(false);},[edited,onDirty]);
  useEffect(()=>{heading.current?.scrollIntoView({block:'nearest'});},[]);
  const keep=rows.filter(r=>!r.removed);
  const excess=keep.length-limit;
  const invalid=r=>!r.text.trim()||r.text.trim().length>length;
  const change=(index,patch)=>setRows(value=>value.map(r=>index===r.index?{...r,...patch}:r));
  return <section className="issue-review" aria-label="整理未决问题">
    <div ref={heading} className="research-subhead"><h3>我的报告 · 整理未决问题</h3>
      <strong role="status">已保留 {keep.length} / {limit}</strong></div>
    <p role="alert">分析已暂停。{review.final?'汇总后':'当前分段'}共有 {rows.length} 条未决问题，请保留至多 {limit} 条，每条不超过 {length} 字。</p>
    <p className="muted small">可直接修改文字，合并相似问题后移除重复项。关联反例的条目需保留。提交前关窗只保留原始清单。</p>
    <div className="issue-list">{rows.map(({text,index,removed,batch,counterCount})=>
      <div key={index} className={removed?'is-removed':''}>
        <div className="research-subhead"><label htmlFor={'issue-'+index}>问题 {index+1}{batch?' · 来源组 '+batch:''}{counterCount?' · 关联 '+counterCount+' 条反例':''}</label>
          {!counterCount?<button type="button" className="text-button" disabled={disabled}
            onClick={()=>change(index,{removed:!removed})}>{removed?'撤销移除':'移除'}</button>:null}</div>
        {removed?<s>{text}</s>:<><textarea id={'issue-'+index} value={text} rows={2} disabled={disabled}
          onChange={e=>change(index,{text:e.target.value})}/>
          {invalid({text})?<small role="alert">{text.trim()?'请再缩短 '+(text.trim().length-length)+' 字':'请填写问题或移除本项'}</small>:null}</>}
      </div>)}</div>
    {error?<p className="analysis-error" role="alert">{error}</p>:null}
    <div className="research-actions">
      <button className="text-button" type="button" disabled={disabled} onClick={onDiscard}>放弃本次分析</button>
      <button type="button" className="button primary" disabled={disabled||excess>0||keep.some(invalid)}
        onClick={()=>onSubmit({id:review.id,items:keep.map(({index,text})=>({index,text}))})}>
        {excess>0?'还需减少 '+excess+' 条':review.final?'确认并生成草稿':'确认并继续分析'}</button>
    </div>
  </section>;
}
