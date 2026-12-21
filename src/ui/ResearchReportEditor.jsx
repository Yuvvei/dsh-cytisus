import {PlannedUsage} from './UsageEstimate.jsx';
import {ReportIssueReview} from './ReportIssueReview.jsx';
import {MAX_UNRESOLVED} from '../shared/report-limits.mjs';
import {ReportScopeNotice} from './ResearchBatches.jsx';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {request, errorMessage, saveAIDraft} from './api.js';
import {citationKey, FRAMEWORK_STATUS_LABELS} from '../shared/report-evidence.mjs';
import {SCENE_OUTCOMES} from './Scenes.jsx';

export const RESEARCH_METHODS = {'content-analysis':'内容分析',framework:'框架法','thematic-reflexive':'反思性主题分析','grounded-theory':'扎根理论','structured-observation':'结构化观察'};
const TRIAL_RESEARCH_METHODS = ['content-analysis','framework','thematic-reflexive'];
export const RESEARCH_APPROACHES = {inductive:'归纳',deductive:'演绎',hybrid:'混合（历史任务）'};

export const researchAssistantName=protocol=>protocol?.assistant==='literature'?'文献综述助手':'定性访谈与田野调查助手';

function ReportProgress({progress,paused,pausing}){
  const elapsed=progress?.startedAt?Math.max(0,Math.floor((Date.now()-progress.startedAt)/1000)):0;
  const label=pausing?'正在保存进度':paused?'分析已暂停，可继续':progress?.label??'正在准备证据';
  return <div className="report-progress">
    <div><strong role="status">{label}</strong>
      {!paused&&!pausing&&progress?<span>本阶段已用 {Math.floor(elapsed/60)}:{String(elapsed%60).padStart(2,'0')}</span>:null}
    </div>
    <div className={'resume-status-track'+(!paused&&!pausing?' is-working':'')} role="progressbar"
      aria-label="AI 分析进度" aria-valuetext={label} aria-valuemin={0} aria-valuemax={progress?.total||1}
      aria-valuenow={progress?.done||undefined}>
      <span className="resume-status-fill" style={{width:(progress?.done?100*progress.done/progress.total:0)+'%'}}/>
    </div>
  </div>;
}

export function ResearchTaskForm({state, onSaved, onCancel, guided=false, researchExperts=false, assistantRole='qualitative'}) {
  const [scope, setScope] = useState([]);
  const [term,setTerm]=useState('');
  const matches=state.documents.filter(doc=>doc.name.toLowerCase().includes(term.trim().toLowerCase()));
  const selected=new Set(scope);
  const all=matches.every(doc=>selected.has(doc.id));
  const toggleMatches=()=>{
    const next=new Set(selected);
    for(const doc of matches)all?next.delete(doc.id):next.add(doc.id);
    setScope([...next]);
  };
  const [approach,setApproach]=useState('inductive');
  const [assistant,setAssistant]=useState(assistantRole);
  const [expectedRevision] = useState(state.project.revision);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const submit = async event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const theoryFramework=form.get('approach')==='deductive'?form.get('theoryFramework')?.trim():undefined;
    if(form.get('approach')==='deductive'&&!theoryFramework)return setError('请填写理论框架。');
    const body = {
      title: form.get('title'),
      isolatedCodebook:true,
      protocol: {...(researchExperts?{assistant,studyMode:form.get('studyMode')}:{}),...(form.get('topic')?.trim()?{topic:form.get('topic').trim()}:{}),...(form.get('desktopDelivery')?{desktopDelivery:true}:{}),question: form.get('question'), method: form.get('method'), approach: form.get('approach'), ...(theoryFramework?{theoryFramework}:{}), analysisUnit: form.get('analysisUnit'), sourceIds: scope},
      expectedRevision,
      requestId: crypto.randomUUID(),
    };
    setSaving(true);
    setError('');
    try {
      const response = await request('/api/research-runs', {method:'POST', body:JSON.stringify(body)});
      await onSaved(response.result);
    } catch(error) {
      setError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };
  return <form className="report-editor memo-editor study-form" onSubmit={submit}>
    <h3>{guided?'新建研究项目':'新建研究任务'}</h3>
    <div className="study-fields"><label>{guided?'研究名称':'任务名称'}<input name="title" required maxLength={170}/></label>
    {guided?<label>研究主题<input name="topic" required maxLength={2000}/></label>:null}
    </div><label>研究问题<textarea name="question" rows={2} required maxLength={10000}/></label>
    <div className="study-fields">{researchExperts?<label>研究助手<select name="assistant" aria-label="研究助手" value={assistant} onChange={event=>{setAssistant(event.target.value);setApproach('inductive');setError('');}}>
      <option value="qualitative">定性访谈与田野调查助手</option>
      <option value="literature">文献综述助手 · 归纳</option>
    </select></label>:null}
    {guided?<input type="hidden" name="method" value="content-analysis"/>:<label>研究方法<select name="method" defaultValue={guided?"content-analysis":"framework"}>{(guided?['content-analysis']:TRIAL_RESEARCH_METHODS).map(id=><option key={id} value={id}>{RESEARCH_METHODS[id]}</option>)}</select></label>}
    {researchExperts&&assistant==='literature'?<input type="hidden" name="approach" value="inductive"/>:<label>编码路径<select name="approach" value={approach} onChange={event=>{setApproach(event.target.value);setError('');}}><option value="inductive">归纳</option><option value="deductive">演绎</option></select></label>}
    <label>分析单位<input name="analysisUnit" required maxLength={1000} defaultValue="有完整意义的文本片段"/></label>
    </div>
    {approach==='deductive'&&assistant!=='literature'?<label>理论框架
      <textarea name="theoryFramework" required maxLength={4000} rows={4}
        placeholder="请写明理论维度、定义和判断边界。例如，工作要求包括时间压力和任务负荷，家庭责任单独记录。"/>
      <small>最多 4000 字。框架随任务保存，拟定码本和编码时会发送给模型。请勿填写个人信息。正式编码以批准的码本为准。</small>
    </label>:null}
    {researchExperts?<fieldset className="study-modes"><legend>资料收集方式</legend>
      <label><input type="radio" name="studyMode" value="global" defaultChecked/><strong>全局研究</strong><small>资料已备齐。先通读所选资料，再拟定码本。</small></label>
      <label><input type="radio" name="studyMode" value="incremental"/><strong>增量研究</strong><small>边收集边分析。先独立阅读再对照码本，会增加模型调用。</small></label>
    </fieldset>:null}
    <fieldset className="report-source-group"><legend>选择纳入研究的资料</legend>

      <div className="study-select">
        {state.documents.length>8?<input type="search" placeholder="按文件名筛选" aria-label="筛选资料" value={term}
          onKeyDown={e=>{if(e.key==='Enter')e.preventDefault()}} onChange={e=>setTerm(e.target.value)}/>:null}
        <button className="text-button" type="button" disabled={!matches.length} onClick={toggleMatches}>{all&&matches.length?'取消全选':term.trim()?'全选匹配项':'全选资料'}</button>
        <span>已选 {scope.length} / {state.documents.length} 份</span>
      </div>
      <div className="study-files">{matches.map(doc=><label key={doc.id}><input type="checkbox" checked={selected.has(doc.id)} onChange={event=>{const checked=event.target.checked;setScope(list=>checked?[...list,doc.id]:list.filter(id=>id!==doc.id));}}/> {doc.name}</label>)}
        {!matches.length?<p className="muted">未找到匹配资料</p>:null}
      </div>
    </fieldset>
    {guided?<label className="study-delivery"><input name="desktopDelivery" type="checkbox"/> 确认报告后交付桌面（含项目全部资料和原件）</label>:null}
    {scope.length>500?<p role="alert">每项研究最多纳入 500 份资料，请调整选择。</p>:null}
    {error?<p className="analysis-error" role="alert">{error}</p>:null}
    <div className="research-actions">
      <button type="submit" className="button primary" disabled={saving||!scope.length||scope.length>500}>创建研究任务</button>
      <button type="button" className="button" onClick={onCancel} disabled={saving}>取消</button>
    </div>
  </form>;
}

function EvidencePicker({state, sourceIds, documents, onAdd, onCancel}) {
  const [docId, setDocId] = useState(sourceIds[0]);
  const [codingId, setCodingId] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const choices = useMemo(()=>state.codings.filter(coding=>coding.documentId===docId),[state.codings,docId]);
  const codes = useMemo(()=>new Map(state.codes.map(code=>[code.id,code.name])),[state.codes]);
  const selection = state.selection;
  const canUseSelection = sourceIds.includes(selection.documentId) && selection.end>selection.start;
  const selectedCoding = choices.find(item=>item.id===codingId);
  const add = async (range, codeId) => {
    setLoading(true);
    setError('');
    try {
      const doc = documents.get(range.documentId);
      const {result} = await request('/api/evidence?'+new URLSearchParams({
        documentId:range.documentId,start:range.start,end:range.end,expectedSha256:doc.sha256,
      }));
      const {documentId,start,end,quote,sha256} = result;
      onAdd({documentId,start,end,quote,sha256},codeId);
    } catch(error) {
      setError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  };
  return <section className="reference-editor" aria-label="选择报告引文">
    <h4>选择报告引文</h4>
    <label>引文资料<select aria-label="引文资料" value={docId} onChange={event=>{setDocId(event.target.value);setCodingId('')}}>
      {sourceIds.filter(id=>documents.has(id)).map(id=><option key={id} value={id}>{documents.get(id).name}</option>)}
    </select></label>
    <label>正式编码引文<select aria-label="正式编码引文" value={codingId} onChange={event=>setCodingId(event.target.value)}>
      <option value="">选择带正式编码的原文</option>
      {choices.map(item=><option key={item.id} value={item.id}>{codes.get(item.codeId)} · {item.start}–{item.end} · {Array.from(item.text).slice(0,70).join('')}</option>)}
    </select></label>
    <div className="research-actions">
      <button type="button" className="button primary" disabled={!selectedCoding||loading} onClick={()=>add(selectedCoding,selectedCoding.codeId)}>加入引文</button>
      <button type="button" className="button" disabled={!canUseSelection||loading} onClick={()=>add(selection)}>使用阅读器当前选区</button>
      <button type="button" className="button" disabled={loading} onClick={onCancel}>取消选择</button>
    </div>
    {error?<p className="analysis-error" role="alert">{error}</p>:null}
  </section>;
}

function ReportCitationList({label, items, documents, onRemove, onPick}) {
  return <div className="report-editor-citations">
    {items.map((item,index)=><div className="memo-citation" key={citationKey(item)+':'+index}>
      <strong>{label} · {documents.get(item.documentId)?.name} · {item.start}–{item.end}</strong>
      <blockquote className="evidence-quote">{item.quote}</blockquote>
      <button type="button" className="text-button" onClick={()=>onRemove(index)}>移除此引文</button>
    </div>)}
    <button type="button" className="button" disabled={!onPick} onClick={onPick}>添加{label}</button>
  </div>;
}

function AIResearchReportPanel({run,report,revision,onUseDraft,onRunningChange,setPanel,onReviewDirty}) {
  const [status,setStatus]=useState(null);
  const [busy,setBusy]=useState('');
  const [message,setMessage]=useState('');
  const [error,setError]=useState('');
  const path='/api/research-runs/'+encodeURIComponent(run.id)+'/ai-report';
  const autoStarted=useRef(false);
  const generating=useRef(false);
  const [pausing,setPausing]=useState(false);
  const [preview,setPreview]=useState(null);
  const [target,setTarget]=useState(null);
  const recheckFinding=async (id,index)=>{
    if(generating.current)return;
    generating.current=true;
    setTarget(index);setBusy('assist');setError('');setMessage('');setPreview(null);
    try{
      const {result}=await request(path,{method:'POST',body:JSON.stringify({
        expectedRevision:revision,requestId:crypto.randomUUID(),assist:{mode:'finding',id,index},cloudConsent:'v110-hosted-batch'
      })});
      return result.suggestion;
    }catch(cause){if(cause.code!=='AI_CANCELLED')setError(errorMessage(cause));}
    finally{generating.current=false;setBusy('');}
  };
  const running=busy==='assist'||busy==='generate'||Boolean(status?.running)||pausing;
  useEffect(()=>{onRunningChange?.(running);return()=>onRunningChange?.(false);},[running,onRunningChange]);
  const generateDraft=useCallback(async (fields,expectedRevision=revision,resume=false)=>{
    if(generating.current)return;
    generating.current=true;
    setPreview(null);setBusy('generate');setError('');setMessage('');
    try {
      const {result}=await request(path+(resume?'/resume':''),{method:'POST',body:JSON.stringify({
        expectedRevision,requestId:crypto.randomUUID(),...fields,cloudConsent:'v110-hosted-batch',
      })});
      setStatus(result);
      if(!result.review)setMessage('AI 报告草稿已保存。请核对发现和引文，再带入「我的报告」编辑。');
    } catch(cause) {
      if(cause.code!=='AI_CANCELLED')setError(errorMessage(cause));
      await request(path).then(({result})=>setStatus(result)).catch(()=>{});
    } finally {
      generating.current=false;setBusy('');
    }
  },[path,revision]);
  useEffect(()=>{
    if(busy==='assist')return;
    const controller=new AbortController();
    let timer;
    const refresh=()=>request(path,{signal:controller.signal}).then(({result})=>{
      if(controller.signal.aborted)return;
      setStatus(result);
      if(result.running||busy==='generate')timer=setTimeout(refresh,800);
      if(run.autoGenerateReport&&!autoStarted.current){
        autoStarted.current=true;
        if(!result.running&&!result.paused&&!result.resumeStale&&!result.pendingReceipt&&result.available&&(!result.draft||result.stale)){
          void generateDraft({reference:''},run.revision);
        }
      }
    }).catch(err=>{
      if(controller.signal.aborted)return;
      setError(errorMessage(err));
      if(busy==='generate')timer=setTimeout(refresh,2500);
    });
    refresh();
    return()=>{clearTimeout(timer);controller.abort();};
  },[path,run.autoGenerateReport,run.revision,generateDraft,busy]);
  const reference=[
    report.overview&&'人工分析概述：'+report.overview,
    report.methodDescription&&'人工方法说明：'+report.methodDescription,
    ...report.findings.flatMap(({title,interpretation,limitations})=>[title,interpretation,limitations].filter(part=>part?.trim())),
    ...report.unresolved.flatMap(({question,reason})=>[question,reason].filter(part=>part?.trim())),
  ].filter(Boolean).join('\n');
  const action=async(type,format)=>{
    setBusy(type);setError('');setMessage('');
    try {
      const result=await saveAIDraft(run.id,status.draft.id,revision,format);
      if(result.reason==='saved')setMessage('AI 报告草稿已保存。');
      else if(result.reason==='download-started')setMessage('已发起下载。');
      else if(result.reason==='cancelled')setMessage('已取消保存。');
      else throw new Error('报告未保存，请重试。');
    } catch(err) {
      setError(errorMessage(err));
    } finally {setBusy('');}
  };
  const pause=async()=>{
    setPausing(true);setError('');
    try{
      const {result}=await request(path+'/pause',{method:'POST'});
      setStatus(result);
    }catch(error){setError(errorMessage(error));}
    finally{setPausing(false);}
  };
  const discard=async()=>{
    if(!window.confirm('放弃本次分析并清理续跑缓存？已保存的报告草稿可以继续查看。'))return;
    setBusy('discard');setError('');
    try{const {result}=await request(path+'/discard',{method:'POST'});setStatus(result);}
    catch(error){setError(errorMessage(error));}
    finally{setBusy('');}
  };
  const generate=()=>{
    if(running){void pause();return;}
    if(status.paused){
      void generateDraft(report===run.report?{}:{reference},revision,true);
      return;
    }
    if(reference.length>10000){setError('本次拟发送的人工参考内容超过 10,000 字，请先缩短再试。');return;}
    if(window.confirm(`${status.resumeStale?'旧分析的输入已变化，重新分析将清理旧的续跑缓存。':''}${researchAssistantName(run.protocol)}将使用正式编码证据和研究问题。${reference?'同时参考本次编辑中的概述、方法、发现和未决问题，包括尚未保存的文字。':''}是否继续？`))void generateDraft({reference});
  };
  useEffect(()=>{if(status?.review)setPanel('manual');},[status?.review?.id,setPanel]);
  if(status?.review&&!running)return <ReportIssueReview key={status.review.id} review={status.review}
    disabled={Boolean(busy)} error={error} onDiscard={discard} onDirty={onReviewDirty} onSubmit={resolution=>{
      setPanel('ai');
      void generateDraft({resolution,...(report===run.report?{}:{reference})},revision,true);
    }}/>;
  const draft=status?.draft;
  return <section className="ai-report-panel" aria-label="AI 分析" aria-busy={Boolean(busy)}>
    <div className="research-subhead"><h3>AI 分析</h3>
      <div className="research-actions ai-report-controls">
        <button type="button" className="button primary"
          disabled={pausing||status?.pausing||(running&&!status?.running&&busy!=='assist')||(!running&&(Boolean(busy)||!status?.available||status.pendingReceipt))}
          onClick={generate}>{pausing||status?.pausing?'正在暂停':busy==='assist'?'停止复核':running?'暂停分析':status?.paused?'继续分析':'AI 全量分析'}</button>
      </div>
    </div>
    {!running&&status?.available?<PlannedUsage run={run} phase="report" reference={status.paused?'':reference} resume={Boolean(status.paused)}/>:null}
    {running||status?.paused?<ReportProgress progress={status?.progress} paused={!running} pausing={pausing||status?.pausing}/>:null}
    {status?.resumeStale?<p className="analysis-warning">资料、编码或参考文字已变化，请发起新分析。</p>:null}
    {!running&&(status?.paused||status?.resumeStale)?<button type="button" className="text-button" disabled={Boolean(busy)}
      onClick={discard}>放弃本次分析</button>:null}
    <p className="muted small">本次由{researchAssistantName(run.protocol)}从正式编码证据拟稿。核对后可带入「我的报告」编辑，再保存并标记为可导出。</p>
    {status?.pendingReceipt&&!status.running?<p className="analysis-warning">本机尚未收到 DSH 模型的确定结果。</p>:null}
    {draft?<div className="ai-report-draft">
      <h4>AI 研究报告草稿 · 待核阅</h4>
      <p className="muted small">本次使用 {draft.evidenceCount} 条可核验的正式编码引文（含手工编码和已采纳建议）{draft.modelLabel?' · '+draft.modelLabel:''}</p>
      {status.stale?<p className="analysis-warning">资料或编码已变化，请重新生成后导出。</p>:null}
      <h4>分析概述</h4><p>{draft.report.overview}</p>
      <h4>实际分析方法</h4><p>{draft.report.methodDescription}</p>
      {draft.report.findings.map((item,index)=><article className="workflow-finding" key={item.id}>
        <h4>{item.title}</h4><p>{item.interpretation}</p><p>{item.limitations}</p>
        {item.evidence.map((e,i)=><blockquote key={i}>{e.quote}</blockquote>)}
        {item.counterEvidence.map((e,i)=><blockquote key={i}>反例：{e.quote}</blockquote>)}
        {!status.stale&&!status.paused&&!status.resumeStale&&!status.pendingReceipt?<button type="button" className="text-button"
          disabled={Boolean(busy)} onClick={async()=>{
            const value=await recheckFinding(draft.id,index);
            if(value)setPreview({value,id:draft.id,index});
          }}>{busy==='assist'&&target===index?'正在复核…':'重新分析此项'}</button>:null}
        {preview?.id===draft.id&&preview.index===index&&!status.stale?<div className="report-suggestion">
          <strong>局部复核 · {preview.value.title}</strong>
          <p>{preview.value.interpretation}</p><p>{preview.value.limitations}</p>
          <small>仅基于本项引文与反例。请核对概述是否仍一致。</small>
          <div className="research-actions"><button type="button" className="button primary" disabled={Boolean(busy)}
            onClick={()=>{
              if(report!==run.report&&!window.confirm('带入整份 AI 草稿会替换当前未保存的报告文字，是否继续？'))return;
              onUseDraft({...draft.report,findings:draft.report.findings.map((f,i)=>i===index?{...f,...preview.value}:f)});
              setPreview(null);
            }}>采用此修改并带入整份草稿</button>
            <button type="button" className="text-button" onClick={()=>setPreview(null)}>保留原文</button></div>
        </div>:null}
      </article>)}
      {draft.report.unresolved.length?<><h4>未决问题</h4><ul>{draft.report.unresolved.map(item=><li key={item.id}>{item.reason}
        {item.evidence?.map((entry,i)=><blockquote key={i}>{entry.quote}</blockquote>)}</li>)}</ul></>:null}
      <div className="research-actions">
        <button type="button" className="button primary" disabled={Boolean(busy)||status.stale} onClick={()=>onUseDraft(draft.report)}>使用此草稿编辑研究报告</button>
        <button type="button" className="button" disabled={Boolean(busy)||status.stale} onClick={()=>action('export','docx')}>导出研究报告</button>
        <button type="button" className="button" disabled={Boolean(busy)||status.stale} onClick={()=>action('export','zip')}>保存报告与引文 ZIP</button>
      </div>
    </div>:null}
    {error?<p className="analysis-error" role="alert">{error} 可再次点击「AI 全量分析」，或先在「我的报告」编辑。</p>:null}
    {message?<p role="status">{message}</p>:null}
  </section>;
}

export function ResearchReportEditor({state, run, documents, onSaved, onCancel, onAnalysisRunning, onReportDirty, onReportSaving}) {
  const [report, setReport] = useState(run.report);
  const [panel,setPanel]=useState(run.openAI?'ai':'manual');
  const [evidenceTarget, setEvidenceTarget] = useState(null);
  const [confirmReading, setConfirmReading] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(()=>{onReportSaving?.(saving);return()=>onReportSaving?.(false);},[saving,onReportSaving]);
  const [reviewDirty,setReviewDirty]=useState(false);
  const dirty=report!==run.report||confirmReading||reviewDirty;
  useEffect(()=>{onReportDirty?.(dirty);return()=>onReportDirty?.(false);},[dirty,onReportDirty]);
  const [error, setError] = useState('');
  const framework = report.methodReview?.method==='framework'?report.methodReview:null;
  const codingById = useMemo(()=>new Map(state.codings.map(coding=>[coding.id,coding])),[state.codings]);
  const {sourceIds} = run.protocol;
  const selectedComparisons=report.sceneComparisonIds||[];
  const scopedComparisons=(state.sceneComparisons||[]).filter(item=>{
    if(selectedComparisons.includes(item.id))return true;
    if(item.status!=='confirmed')return false;
    const sources=item.sceneIds.map(id=>state.scenes.find(scene=>scene.id===id)?.anchor.documentId);
    for(const side of [item.left,item.right]){
      if(side?.documentId)sources.push(side.documentId);
      if(side?.noteId){
        const note=state.scenes.find(scene=>scene.id===side.sceneId)?.notes.find(entry=>entry.id===side.noteId);
        if(note?.anchor)sources.push(note.anchor.documentId);
      }
    }
    return sources.every(id=>sourceIds.includes(id));
  });
  const currentRun = run.revision === state.project.revision;
  const missingSource = sourceIds.some(id=>!documents.has(id));
  const complete = !run.completion.missingDocumentIds.length;
  const newId = prefix => prefix+'-'+crypto.randomUUID().slice(0, 12);
  const updateItem = (group, id, patch) => setReport(value=>({...value,[group]:value[group].map(item=>item.id===id?{...item,...patch}:item)}));
  const removeItem = (group,id) => {
    if(evidenceTarget?.id===id)setEvidenceTarget(null);
    setReport(value=>({...value,[group]:value[group].filter(item=>item.id!==id)}));
  };
  const changeField = field => event=>{const value=event.target.value;setReport(previous=>({...previous,[field]:value}));};
  const citationControls = (group,item,field,label) => <ReportCitationList label={label} items={item[field]} documents={documents}
    onRemove={index=>updateItem(group,item.id,{[field]:item[field].filter((_,i)=>i!==index)})}
    onPick={evidenceTarget?null:()=>setEvidenceTarget({group,id:item.id,field})}/>;
  const save = async event => {
    event.preventDefault();
    setError('');
    const ready = event.nativeEvent.submitter?.value === 'ready';
    if (!currentRun || missingSource) return;
    if(report.unresolved.length>MAX_UNRESOLVED){setError('请将未决问题整理至 20 条以内再保存。');return;}
    if (report.findings.some(item=>!item.evidence.length)) {
      setError('每项发现至少需要一条支撑证据。');
      return;
    }
    if (ready && (!report.overview.trim() || !report.methodDescription.trim() || (!report.findings.length && !report.unresolved.length && !report.sceneComparisonIds?.length) || (!complete && !confirmReading))) {
      setError('请填写概述、实际方法，并加入一项发现、未决问题或场景对读。确认完整阅读后即可标为就绪。');
      return;
    }
    const prior = new Map(run.reading.map(item=>[item.documentId,item]));
    const reading = confirmReading ? sourceIds.map(id=>{
      const doc = documents.get(id);
      return {documentId:id,sha256:doc.sha256,ranges:doc.length?[[0,doc.length]]:[],note:prior.get(id)?.note||''};
    }) : undefined;
    setSaving(true);
    try {
      const {result} = await request('/api/research-runs/'+encodeURIComponent(run.id), {
        method:'POST',
        body:JSON.stringify({report,reading,stage:ready?'ready':'synthesizing',expectedRevision:run.revision,requestId:crypto.randomUUID()}),
      });
      await onSaved(result);
    } catch(error) {
      setError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };
  return <div className="report-workspace" data-panel={panel}>
    <nav className="report-workspace-switch" aria-label="报告工作区">
      <button type="button" className="button" aria-pressed={panel==='manual'} onClick={()=>setPanel('manual')}>我的报告</button>
      <button type="button" className="button" aria-pressed={panel==='ai'} onClick={()=>setPanel('ai')}>AI 分析</button>
    </nav>
    <form className="report-editor memo-editor" onSubmit={save}>
    <ReportScopeNotice run={run}/>
    <h3>我的报告</h3>
    {!currentRun?<p className="analysis-warning" role="alert">项目在编辑期间已变化。请保留未保存的文字，关闭编辑后重新打开最新报告。</p>:null}
    {missingSource?<p className="analysis-warning" role="alert">有资料已经移出项目。请用当前资料新建研究任务。</p>:null}
    <label>分析概述<textarea value={report.overview} onChange={changeField('overview')} rows={3} maxLength={15000}/></label>
    <label>实际分析方法<textarea value={report.methodDescription} onChange={changeField('methodDescription')} rows={3} maxLength={15000}/></label>
    {framework?<fieldset className="report-source-group">
      <legend>框架个案对照</legend>
      {framework.cells.map((cell,index)=>{
        const dimension = framework.dimensions.find(item=>item.id===cell.dimensionId);
        return <section key={index} className="report-editor-item">
          <h4>{documents.get(cell.documentId)?.name??'资料不可用'} · {dimension?.label??'维度不可用'}</h4>
          <p>{FRAMEWORK_STATUS_LABELS[cell.status]}</p>
          {cell.question?<p>提问原文　{cell.question.quote}</p>:null}
          {cell.codingIds.map(id=><blockquote key={id}>{codingById.get(id)?.text??'原文引用不可用'}</blockquote>)}
          {cell.status!=='insufficient'?<button type="button" className="text-button" onClick={()=>setReport(current=>({
            ...current,methodReview:{...current.methodReview,cells:current.methodReview.cells.map((row,i)=>
              i===index?{...row,status:'insufficient',codingIds:[]}:row)},
          }))}>改为资料不足</button>:null}
        </section>;
      })}
    </fieldset>:null}
    {report.methodReview?.method==='thematic-reflexive'?<p className="notice">确认前请核对候选主题的原文、反例和适用边界。依据不足的解释可移到未决问题。</p>:null}
    {scopedComparisons.length?<fieldset className="report-source-group"><legend>纳入场景对读</legend>
      {scopedComparisons.map(item=><label key={item.id}><input type="checkbox" checked={selectedComparisons.includes(item.id)} onChange={event=>{
        const checked=event.target.checked;
        setReport(prev=>({...prev,sceneComparisonIds:checked?[...(prev.sceneComparisonIds||[]),item.id]:(prev.sceneComparisonIds||[]).filter(id=>id!==item.id)}));
      }}/> {item.question} · {item.status==='confirmed'?SCENE_OUTCOMES[item.outcome]:'待复核'}</label>)}
    </fieldset>:null}
    {report.findings.map((item,index)=><section className="report-editor-item memo-editor" key={item.id}>
      <div className="research-subhead"><h4>发现 {index+1}</h4><button type="button" className="text-button" onClick={()=>removeItem('findings',item.id)}>移除发现</button></div>
      <label>发现标题<input value={item.title} onChange={event=>updateItem('findings',item.id,{title:event.target.value})} maxLength={200} required/></label>
      <label>发现解释<textarea value={item.interpretation} onChange={event=>updateItem('findings',item.id,{interpretation:event.target.value})} maxLength={15000} required rows={3}/></label>
      <label>适用边界<textarea value={item.limitations} onChange={event=>updateItem('findings',item.id,{limitations:event.target.value})} maxLength={5000} rows={2}/></label>
      {item.codeIds.length?<div className="research-actions" aria-label="发现关联编码">{item.codeIds.map(id=><button key={id} type="button" className="text-button"
        onClick={()=>updateItem('findings',item.id,{codeIds:item.codeIds.filter(codeId=>codeId!==id)})}>取消关联 {state.codes.find(code=>code.id===id)?.name||'已移除的编码'}</button>)}</div>:null}
      {citationControls('findings',item,'evidence','支撑证据')}
      {citationControls('findings',item,'counterEvidence','反例')}
      {evidenceTarget?.id===item.id?renderPicker():null}
    </section>)}
    <div className="research-actions"><button type="button" className="button" disabled={report.findings.length>=50}
      onClick={()=>setReport(value=>({...value,findings:[...value.findings,{id:newId('F'),title:'',interpretation:'',limitations:'',codeIds:[],evidence:[],counterEvidence:[]}]}))}>新增发现</button></div>
    {report.unresolved.length>MAX_UNRESOLVED?<p role="alert">原报告有 {report.unresolved.length} 条未决问题，请整理至 20 条以内再保存。</p>:null}
    {report.unresolved.map((item,index)=><section className="report-editor-item memo-editor" key={item.id}>
      <div className="research-subhead"><h4>未决问题 {index+1}</h4><button type="button" className="text-button" onClick={()=>removeItem('unresolved',item.id)}>移除未决问题</button></div>
      <label>未决问题<input value={item.question} onChange={event=>updateItem('unresolved',item.id,{question:event.target.value})} maxLength={2000} required/></label>
      <label>未决原因<textarea value={item.reason} onChange={event=>updateItem('unresolved',item.id,{reason:event.target.value})} maxLength={5000} rows={2}/></label>
      <label>后续动作<textarea value={item.nextAction} onChange={event=>updateItem('unresolved',item.id,{nextAction:event.target.value})} maxLength={5000} rows={2}/></label>
      {citationControls('unresolved',item,'evidence','相关原文')}
      {evidenceTarget?.id===item.id?renderPicker():null}
    </section>)}
    <div className="research-actions"><button type="button" className="button" disabled={report.unresolved.length>=MAX_UNRESOLVED}
      onClick={()=>setReport(value=>({...value,unresolved:[...value.unresolved,{id:newId('Q'),question:'',reason:'',nextAction:'',evidence:[]}]}))}>新增未决问题</button></div>
    {!complete?<label className="report-coverage"><span><input type="checkbox" checked={confirmReading} onChange={event=>setConfirmReading(event.target.checked)}/> 我已完整阅读并复核所选资料</span></label>:null}
    {error?<p className="analysis-error" role="alert">{error}</p>:null}
    <div className="research-actions">
      <button type="submit" value="draft" className="button" disabled={saving||!currentRun||missingSource||Boolean(evidenceTarget)}>保存报告草稿</button>
      <button type="submit" value="ready" className="button primary" disabled={saving||!currentRun||missingSource||Boolean(evidenceTarget)}>保存并标记可导出</button>
      <button type="button" className="button" onClick={onCancel} disabled={saving}>取消</button>
    </div>
    </form>
    <AIResearchReportPanel key={run.id} setPanel={setPanel} onReviewDirty={setReviewDirty} run={run} report={report} revision={state.project.revision} onRunningChange={onAnalysisRunning} onUseDraft={draft=>{
      setReport(current=>({...current,...draft,...(current.methodReview?{methodReview:current.methodReview}:{}),...(current.sceneComparisonIds?{sceneComparisonIds:current.sceneComparisonIds}:{})}));
      setPanel('manual');
    }}/>
  </div>;

  function renderPicker() {
    const {group,id,field} = evidenceTarget;
    return <EvidencePicker state={state} sourceIds={sourceIds} documents={documents} onCancel={()=>setEvidenceTarget(null)} onAdd={(citation,codeId)=>{
      setReport(value=>({...value,[group]:value[group].map(item=>{
        if(item.id!==id||item[field].some(known=>citationKey(known)===citationKey(citation)))return item;
        return {...item,[field]:[...item[field],citation],...(group==='findings'&&codeId?{codeIds:[...new Set([...item.codeIds,codeId])]}:{})};
      })}));
      setEvidenceTarget(current=>current?.id===id&&current.field===field?null:current);
    }}/>;
  }
}
