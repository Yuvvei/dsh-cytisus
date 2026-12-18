import React,{useEffect,useState} from 'react';
import {RESEARCH_METHODS,RESEARCH_APPROACHES} from './ResearchReportEditor.jsx';
import {errorMessage,request} from './api.js';

function CodebookColumn({run,layer,documents,onLocate}) {
  const [selection,setSelection]=useState('');
  const codes=layer.codes;
  const code=codes.find(item=>item.id===selection)??codes[0];
  const rules=layer.codebookReview.items.find(item=>item.codeId===code?.id);
  const references=layer.codings.filter(item=>item.codeId===code?.id);
  const {assistant,question,analysisUnit,method,approach,sourceIds}=run.protocol;
  return <section>
    <h4>{run.title}</h4>
    <p>{question}</p>
    <p className="muted small">{assistant==='literature'?'文献综述':assistant==='qualitative'?'访谈与田野':'研究任务'} · {RESEARCH_METHODS[method]} · {RESEARCH_APPROACHES[approach]} · {analysisUnit} · {sourceIds.length} 份</p>
    <label>批准码本 · {layer.codebookReview.id.slice(0,8)}
      <select value={code?.id??''} onChange={e=>setSelection(e.target.value)}>
        {codes.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </label>
    {code?<><p>{code.description||rules?.definition||'尚未填写定义'}</p>
      {rules?.inclusion&&!code.description?.includes(rules.inclusion)?<p>纳入 · {rules.inclusion}</p>:null}
      {rules?.exclusion&&!code.description?.includes(rules.exclusion)?<p>排除 · {rules.exclusion}</p>:null}
      <details><summary>正式引文 · {references.length} 条</summary>
        {references.map(item=>{
          const doc=documents.get(item.documentId);
          return <blockquote key={item.id}>{item.text}<br/>
            {doc?<button type="button" className="text-button" onClick={()=>onLocate(doc.id,item.start,item.end,doc.sha256)}>{doc.name} · 核对原文</button>:'资料已移除'}
          </blockquote>;
        })}
      </details></>:null}
  </section>;
}

export function CompareCodebooks({run,layer,documents,onLocate}) {
  const [open,setOpen]=useState(false);
  const [choices,setChoices]=useState([]);
  const [id,setId]=useState('');
  const [other,setOther]=useState(null);
  const [error,setError]=useState('');
  useEffect(()=>{
    if(!open)return;
    const controller=new AbortController();
    const {signal}=controller;
    async function load(){
      const available=[];
      let offset=0;
      do {
        const {result}=await request('/api/research-runs?limit=30&offset='+offset,{signal});
        available.push(...result.items.filter(item=>item.id!==run.id&&item.isolatedCodebook&&item.codebookApproved));
        offset=result.nextOffset;
      }while(offset!=null&&!signal.aborted);
      if(!signal.aborted)setChoices(available);
    }
    load().catch(e=>{if(!signal.aborted)setError(errorMessage(e));});
    return ()=>controller.abort();
  },[open,run.id,run.revision]);
  useEffect(()=>{
    if(!id)return;
    const controller=new AbortController();
    request('/api/research-runs/'+id+'/coding-layer',{signal:controller.signal}).then(({result})=>{
      if(!controller.signal.aborted&&result.codebookReview?.status==='approved')setOther({id,layer:result});
    }).catch(e=>{if(!controller.signal.aborted)setError(errorMessage(e));});
    return ()=>controller.abort();
  },[id]);
  const select=id=>{
    setId(id);setOther(null);setError('');
  };
  const target=choices.find(item=>item.id===id);
  return <details className="workflow-report-section" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>跨任务对照码本</summary>
    <p className="muted small">分别核对研究问题、分析单位、编码定义和原文。相同名称可能含义不同。此处只读，两个任务的证据和统计各自保留。</p>
    <select aria-label="对照任务" value={id} onChange={e=>select(e.target.value)}>
      <option value="">{choices.length?'选择另一份已批准码本':'暂无其他已批准码本'}</option>
      {choices.map(item=><option key={item.id} value={item.id}>{item.title}</option>)}
    </select>
    {error?<p role="alert">{error}</p>:null}
    {target&&other?.id===id?<div className="research-comparison">
      <CodebookColumn {...{run,layer,documents,onLocate}}/>
      <CodebookColumn key={id} run={target} layer={other.layer} {...{documents,onLocate}}/>
    </div>:null}
  </details>;
}
