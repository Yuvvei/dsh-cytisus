import {PlannedUsage} from './UsageEstimate.jsx';
import {reportCodingStatus} from './coding-progress.mjs';
import {DiscussionSegments} from './ResearchBatches.jsx';
import {codingTasks} from './TaskCodebookShelf.jsx';
import {useCallback, useEffect, useState} from 'react';

import {request, errorMessage} from './api.js';
import {CodebookDraft} from './CodebookDraft.jsx';
import {readCodebookReturnMarker} from './auto-codebook-model.mjs';
import {TaskSuggestionReview} from './TaskSuggestionReview.jsx';
import {ResumeStatus} from './ResumeStatus.jsx';
import './TaskCodebookReview.css';

/**
 * 「待确认」里的研究任务码本卡片。
 *
 * 独立码本研究任务（isolatedCodebook）把码本、编码和建议保存在任务自己的层里，
 * 不进入项目码本，因此项目级的「待确认」看不到它们。这里让研究者仍然在
 * 「待确认」完成同一件事：批准待审的码本，并复核自动编码提交的编码建议。
 */
export function TaskCodebookReview({state, codingTask, busy, guided=false, phase, onContinue, onLocate}) {
  const projectId = state.project.id;
  const [legacyId, setRunId] = useState(() => guided?'':readCodebookReturnMarker(projectId)?.runId??'');
  const [legacyLayer, setLayer] = useState(null);
  const [run, setRun] = useState(null);
  const [task, setTask] = useState(null);
  // In DSH the reader, shelf, badge and review all use the same task snapshot.
  const runId=guided?codingTask.run?.id??'':legacyId;
  const layer=guided?codingTask.layer:legacyLayer;
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [working, setWorking] = useState(false);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick(value => value + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    let timer;
    const load = async () => {
      try {
        let target = runId;
        if (!guided&&!target) {
          const active=await codingTasks(controller.signal,target);
          if (controller.signal.aborted) return;
          target=active[0]?.id ?? '';
          if (target !== runId) { setRunId(target); return; }
        }
        if (!target) { setRun(null); setLayer(null); return; }
        const path = '/api/research-runs/'+encodeURIComponent(target);
        const [runBody, layerBody] = await Promise.all([
          request(path,{signal:controller.signal}),
          guided?null:request(path+'/coding-layer',{signal:controller.signal}),
        ]);
        const nextRun=runBody.result;
        const status=guided&&nextRun.autoCodingTaskId
          ? (await request('/api/auto-coding/tasks/'+encodeURIComponent(nextRun.autoCodingTaskId)+'?'+new URLSearchParams({researchRunId:target}),
            {signal:controller.signal})).result : null;
        if (controller.signal.aborted) return;
        setRun(nextRun);
        if(layerBody)setLayer({...layerBody.result,revision:layerBody.revision});
        setTask(status);
        if(status?.stage==='running')setError('');
        if(guided&&status&&window.parent!==window){
          reportCodingStatus(projectId,target,status);
        }
        if (guided&&status?.stage==='running') timer=setTimeout(load,1200);
      } catch (cause) {
        if (controller.signal.aborted) return;
        if (!guided&&cause.code==='RESEARCH_RUN_NOT_FOUND') {
          if (sessionStorage.getItem('cytisus:research-task:'+projectId)===runId) sessionStorage.removeItem('cytisus:research-task:'+projectId);
          setRunId('');
          setRun(null);
          setLayer(null);
          setTask(null);
          return;
        }
        setError(errorMessage(cause));
        if(guided&&cause.code!=='AUTO_CODING_TASK_NOT_FOUND'){
          setTask(previous=>previous?.stage==='running'?{...previous,activity:'暂时无法获取进度，正在重新连接。',offline:true}:previous);
          timer=setTimeout(load,5000);
        }
      }
    };
    load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [guided,projectId,runId,tick,state.project.revision]);

  const review = layer?.codebookReview ?? null;
  const codes = layer?.codes ?? [];
  const suggestions = layer?.suggestions ?? [];
  const pending = suggestions.filter(item => item.status === 'pending');

  const resolve = async (_action, payload) => {
    if (working || !payload?.id) return;
    setWorking(true); setError(''); setNotice('');
    try {
      const {result}=await request(`/api/research-runs/${encodeURIComponent(runId)}/auto-codebook`, {
        method: 'POST',
        body: JSON.stringify({
          action: 'resolve', reviewId: payload.id,
          keep: Array.isArray(payload.keep) ? payload.keep : [],
          expectedRevision: layer.revision, requestId: crypto.randomUUID(),
        }),
      });
      if (guided&&result.stage==='approved') {
        onContinue();
        await startCoding(payload.id,result.projectRevision);
      }
      setNotice(payload.keep?.length ? '研究任务码本已批准，编码已写入这项任务的码本。' : '已退回研究任务码本方案。');
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      reload();
      setWorking(false);
    }
  };

  const startCoding=async(reviewId,revision)=>{
    const {result}=await request('/api/auto-coding/tasks',{
      method:'POST',body:JSON.stringify({researchRunId:runId,expectedRevision:revision,reviewId,autoContinue:true}),
    });
    if(guided)reportCodingStatus(projectId,runId,result);
  };
  const changeCoding=async(action,fields={})=>{
    if (working || !run?.autoCodingTaskId) return;
    setWorking(true);setError('');setNotice('');
    try {
      const {result}=await request('/api/auto-coding/tasks/'+encodeURIComponent(run.autoCodingTaskId)+'/'+action,{
        method:'POST',body:JSON.stringify({researchRunId:runId,expectedRevision:task?.revision??layer.revision,...fields}),
      });
      if(guided)reportCodingStatus(projectId,runId,result);
      return true;
    } catch (cause) {setError(errorMessage(cause));return false;}
    finally {reload();setWorking(false);}
  };
  const reviewTask=async fields=>{
    if(working||!layer)return false;
    setWorking(true);setError('');
    try {
      const {result}=await request('/api/research-runs/'+encodeURIComponent(runId)+'/coding-review',{method:'POST',
        body:JSON.stringify({expectedRevision:layer.revision,requestId:crypto.randomUUID(),...fields})});
      if(result?.stage==='windows-complete'&&window.parent!==window){
        window.parent.postMessage({type:'cytisus:expert-report-ready',projectId,runId},'*');
      }
      return true;
    } catch(cause) {setError(errorMessage(cause));return false;}
    finally {reload();setWorking(false);}
  };
  const reviewSuggestions=(decision,ids)=>changeCoding('review',{decision,ids,requestId:crypto.randomUUID()});
  const retryStart=async()=>{
    setWorking(true);setError('');
    try {await startCoding(review.id,layer.revision);}
    catch(cause) {setError(errorMessage(cause));}
    finally {reload();setWorking(false);}
  };

  if (guided) {
    const items=codingTask.runs;
    const selected=run?.id===runId&&Boolean(layer);
    const disabled=Boolean(busy||working||!selected||layer.revision!==state.project.revision);
    return <section className={phase==='suggestions'?'task-coding-review':'task-codebook'} aria-label="研究任务编码审批" >
      {runId?<label className="muted small">研究任务 <select value={runId} disabled={busy||working} onChange={event=>codingTask.select(event.target.value)}>
        {selected&&!items.some(item=>item.id===runId)?<option value={runId}>{run.title}</option>:null}
        {items.map(item=><option key={item.id} value={item.id}>{item.title}</option>)}
      </select></label>:null}
      {selected&&phase==='topics'&&review?.status==='pending'?<PlannedUsage run={run}/>:null}
      {selected&&phase==='topics'?(
        review?.status==='pending'
          ? <CodebookDraft key={review.id} review={review} revision={layer.revision} onDecision={resolve} busy={disabled}/>
          : <p className="notice">{review?.status==='approved'?'编码主题已批准。':'请在「研究」中打开当前任务，生成并提交码本草案。'}</p>
      ):null}
      {selected&&phase==='suggestions'?<>
        {(!run.autoCodingTaskId&&review?.status==='approved')||task?.canResume||task?.canRecover?
          <PlannedUsage run={run} action={task?.canResume?'resume':task?.canRecover?'recover':'start'}/>:null}
        {!run.autoCodingTaskId?(review?.status==='approved'
          ? <button className="button" disabled={disabled} onClick={retryStart}>继续启动具体编码</button>
          : <p className="notice">请先批准编码主题。</p>):null}
        {task?.stage==='local-progress-missing'?<p className="notice">本机缺少编码进度。{task.canRecover?<button className="button" disabled={disabled}
          onClick={()=>changeCoding('recover')}>恢复编码进度</button>:null}</p>:null}
        {task&&task.stage!=='local-progress-missing'?<ResumeStatus className="resume-status-compact" task={task}
          onResume={disabled?undefined:()=>changeCoding('resume',{autoContinue:true})}
          onPause={disabled?undefined:()=>changeCoding('pause')}/>:null}
        {task?.pauseReason?<p className="analysis-error" role="alert">{task.pauseReason}</p>:null}
        <DiscussionSegments task={task} documents={new Map(state.documents.map(doc=>[doc.id,doc]))} onLocate={onLocate}/>
        {Boolean(task?.emptyWindows?.length||task?.reviewWindows?.length)&&<details className="notice">
          <summary>查看未提出编码建议及校验失败的材料片段</summary>
          <ul>{(task.reviewWindows??[]).filter(w=>!task.emptyWindows?.some(item=>item.id===w.id)).map(w=><li key={w.id}>
            {state.documents.find(doc=>doc.id===w.documentId)?.name??'资料'} · {Object.values(w.counts).reduce((n,v)=>n+v,0)} 条建议未通过核验，其他有效建议已保留。
            {w.sha256&&onLocate?<button type="button" className="text-button" onClick={()=>onLocate(w.documentId,w.start,w.end,w.sha256)}>查看原文</button>:null}
          </li>)}{task.emptyWindows?.map(({id,documentId,start,end,sha256,noCandidateReason,noCandidateType})=><li key={id}>
            <strong>{state.documents.find(item=>item.id===documentId)?.name??'资料'}</strong>{' · '}
            {noCandidateType==='codebook-gap'?'码本待补核 · ':''}{noCandidateReason}
            {sha256&&onLocate?<button type="button" className="text-button" onClick={()=>onLocate(documentId,start,end,sha256)}>查看原文</button>:null}
          </li>)}</ul>
        </details>}
        {pending.length?<TaskSuggestionReview key={runId} ids={pending.map(item=>item.id)}
          suggestions={suggestions} codes={codes} disabled={disabled} scenes={state.scenes} onReview={(decision,ids)=>reviewTask({decision,ids})}
          documents={new Map(state.documents.map(doc=>[doc.id,doc]))} onLocate={onLocate}
          onAcceptAll={()=>reviewTask({decision:'accept-all'})}
          onCorrect={(id,codeId,reason)=>reviewTask({decision:'correct',ids:[id],codeId,reason})}/>:null}
        {task?.stage==='windows-complete'&&!pending.length&&!task.failedDocuments?<p className="notice" role="status">本任务的编码审核已完成。请在研究工具包点击「编码完成，进入报告」。</p>:null}
      </>:null}
      {codingTask.error?<p role="alert">{codingTask.error}</p>:!codingTask.loaded||runId&&!selected
        ?<p role="status">正在读取研究任务…</p>:!runId?<p className="notice">请先创建研究项目</p>:null}
      {working?<p role="status">正在处理…</p>:null}
      {error?<p className="analysis-error" role="alert">{error}</p>:null}
    </section>;
  }

  if (!run || !review) return null;
  const pendingReview = review.status === 'pending';
  const approved = review.status === 'approved';
  if (!pendingReview && !approved && !error && !notice) return null;

  return <section className="task-codebook" aria-label="研究任务码本" data-task-codebook-status={review.status}>
    <header className="task-codebook-head">
      <span className="task-codebook-scope">研究任务码本</span>
      <strong>{run.title}</strong>
      <span className={`task-codebook-badge ${approved ? 'approved' : 'pending'}`}>{approved ? '已批准' : '待批准'}</span>
    </header>
    <p className="muted small">这项任务使用独立码本：码本和编码保存在任务里，不进入项目码本；批准与复核都可以在这里完成。</p>
    {pendingReview ? <CodebookDraft key={review.id} review={review} revision={state.project.revision} onDecision={resolve} busy={Boolean(busy || working)}/> : null}
    {approved ? <>
      <p className="notice" role="status">已批准 {codes.length} 个编码{pending.length ? ` · ${pending.length} 条建议待确认` : ' · 暂无待确认建议'}。</p>
      {pending.length && run.autoCodingTaskId ? <TaskSuggestionReview ids={pending.map(item => item.id)} suggestions={suggestions} codes={codes} disabled={Boolean(busy || working)} onReview={reviewSuggestions}/> : null}
    </> : null}
    {notice ? <p className="notice" role="status">{notice}</p> : null}
    {error ? <p className="analysis-error" role="alert">{error}</p> : null}
  </section>;
}
