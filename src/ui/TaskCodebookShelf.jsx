import {confirmDiscardSuggestionDraft} from './SuggestionReview.jsx';
import {useEffect,useState} from 'react';
import {CodeTree} from './CodeTree.jsx';
import {CodeDetails} from './CodeDetails.jsx';
import {errorMessage,request} from './api.js';

export function selectResearchCodingTask(projectId,runId) {
  if(!runId)return false;
  const key='cytisus:research-task:'+projectId;
  if(sessionStorage.getItem(key)!==runId&&!confirmDiscardSuggestionDraft())return false;
  sessionStorage.setItem(key,runId);
  window.dispatchEvent(new CustomEvent('cytisus:coding-task',{detail:{projectId,runId}}));
  return true;
}

// Keep an older selected task bound even if it is no longer on the first page.
export async function codingTasks(signal,chosen){
  const active=[];
  let offset=0;
  do{
    const {result}=await request('/api/research-runs?limit=100&offset='+offset,{signal});
    active.push(...result.items.filter(run=>run.isolatedCodebook&&!run.archived));
    if(active.length&&(!chosen||active.some(run=>run.id===chosen)))break;
    offset=result.nextOffset;
  }while(offset!=null&&!signal.aborted);
  return active;
}

export function useResearchCodebook(state,enabled) {
  const {id:projectId,revision}=state.project;
  const [selection,setSelection]=useState(null);
  const [catalog,setCatalog]=useState(null);
  const [layer,setLayer]=useState(null);
  const [catalogError,setCatalogError]=useState('');
  const [layerError,setLayerError]=useState('');
  const [retry,setRetry]=useState(0);
  const error=catalogError||layerError;
  useEffect(()=>{
    if(!enabled||!error)return;
    const timer=setTimeout(()=>setRetry(value=>value+1),5000);
    return ()=>clearTimeout(timer);
  },[enabled,error,retry]);
  const chosen=selection&&selection.projectId===projectId?selection.runId:
    projectId?sessionStorage.getItem('cytisus:research-task:'+projectId):null;
  useEffect(()=>{
    if(!enabled||!projectId)return;
    const choose=event=>{
      if(event.detail?.projectId===projectId)setSelection(event.detail);
    };
    window.addEventListener('cytisus:coding-task',choose);
    return()=>window.removeEventListener('cytisus:coding-task',choose);
  },[enabled,projectId]);
  useEffect(()=>{
    if(!enabled||!projectId)return;
    const controller=new AbortController();
    codingTasks(controller.signal,chosen).then(runs=>{
      if(controller.signal.aborted)return;
      setCatalog({projectId,runs,chosen});
      setCatalogError('');
    }).catch(cause=>{if(!controller.signal.aborted)setCatalogError(errorMessage(cause));});
    return()=>controller.abort();
  },[enabled,projectId,revision,chosen,retry]);
  const runs=catalog&&catalog.projectId===projectId?catalog.runs:[];
  const run=runs.find(item=>item.id===chosen)??(catalog?.chosen===chosen?runs[0]:null)??null;
  const runId=run?.id;
  useEffect(()=>{
    if(!runId){setLayerError('');return;}
    const controller=new AbortController();
    request('/api/research-runs/'+encodeURIComponent(runId)+'/coding-layer',{signal:controller.signal}).then(({result,revision:layerRevision})=>{
      if(!controller.signal.aborted){setLayer({...result,revision:layerRevision,projectId,runId});setLayerError('');}
    }).catch(cause=>{if(!controller.signal.aborted)setLayerError(errorMessage(cause));});
    return()=>controller.abort();
  },[runId,projectId,revision,retry]);
  const loaded=Boolean(catalog)&&catalog.projectId===projectId&&(catalog.chosen===chosen||run?.id===chosen);
  return {runs,run,loaded,layer:layer?.projectId===projectId&&layer?.runId===runId?layer:null,error,
    select:runId=>selectResearchCodingTask(projectId,runId)};
}

export function TaskCodebookShelf({task,selectedCode,term,onSelectCode,onCreate,onEdit,onDelete}) {
  const {runs,run,layer,error}=task;
  const counts=new Map();
  for(const item of layer?.codings??[])counts.set(item.codeId,(counts.get(item.codeId)??0)+1);
  const codes=(layer?.codes??[]).map(code=>({...code,referenceCount:counts.get(code.id)??0}));
  return <section className="task-shelf" aria-label="研究任务码本">
    {run?<label>研究任务码本<select aria-label="研究任务码本" value={run.id} onChange={event=>task.select(event.target.value)}>
      {runs.map(item=><option value={item.id} key={item.id}>{item.title}</option>)}
    </select></label>:<p className="empty-sidebar">请先创建研究项目</p>}
    <button type="button" className="text-button" onClick={onCreate}>新建编码</button>
    {run&&layer?<CodeTree key={run.id} codes={codes} term={term} selectedCode={selectedCode}
      onSelectCode={onSelectCode} onEditCode={onEdit} onDeleteCode={onDelete} onCreate={onCreate}/>:null}
    {error?<p className="analysis-error" role="alert">{error}</p>:null}
  </section>;
}

export function TaskCodingDetails({state,selection,onSelectCode,onLocate,onBack}) {
  const [layer,setLayer]=useState(null);
  const [error,setError]=useState('');
  const {runId,codeId}=selection;
  useEffect(()=>{
    const controller=new AbortController();
    request('/api/research-runs/'+encodeURIComponent(runId)+'/coding-layer',{signal:controller.signal})
      .then(({result})=>{if(!controller.signal.aborted){setLayer({...result,runId});setError('');}})
      .catch(cause=>{if(!controller.signal.aborted)setError(errorMessage(cause));});
    return()=>controller.abort();
  },[runId,state.project.revision]);
  if(error)return <p className="analysis-error" role="alert">{error}</p>;
  if(layer?.runId!==runId)return <p className="panel-empty" role="status">正在读取编码详情…</p>;
  if(!layer.codes.some(code=>code.id===codeId))return <p className="panel-empty">请在研究任务码本选择编码。</p>;
  return <CodeDetails key={codeId} state={{...state,...layer}} selectedCode={codeId}
    onSelectCode={id=>onSelectCode(runId,id)} onLocate={onLocate} onBack={onBack}/>;
}
