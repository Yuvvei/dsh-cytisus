import {estimateText,PlannedUsage} from './UsageEstimate.jsx';
import {TaskSuggestionReview} from './TaskSuggestionReview.jsx';
import {reportCodingStatus} from './coding-progress.mjs';
import {selectResearchCodingTask} from './TaskCodebookShelf.jsx';
import {ResearchCodingLayer} from './ResearchCodingLayer.jsx';
import React,{useCallback,useEffect,useMemo,useState} from 'react';
import {Icon} from './icons.jsx';
import {request,errorMessage,revealExport,copyText,saveResearchZip} from './api.js';
import {CompareCodebooks} from './CompareCodebooks.jsx';
import {ResearchQuality,qualityFor,qualitySummary} from './ResearchQuality.jsx';
import {ResearchBatches,ReportScopeNotice} from './ResearchBatches.jsx';
import {ResearchTaskForm,ResearchReportEditor,researchAssistantName,RESEARCH_METHODS,RESEARCH_APPROACHES} from './ResearchReportEditor.jsx';
import {SceneComparisonCard} from './Scenes.jsx';
import {ResumeStatus} from './ResumeStatus.jsx';
import {AutoCodebookPanel} from './AutoCodebookPanel.jsx';
import {readCodebookReturnMarker,clearCodebookReturnMarker} from './auto-codebook-model.mjs';
import {citationKey,reportEvidenceIndex,paragraphStarts,paragraphLocation} from '../shared/report-evidence.mjs';
import './ResearchReport.css';

const formatTime=value=>value?new Intl.DateTimeFormat('zh-CN',{dateStyle:'short',timeStyle:'short'}).format(new Date(value)):'—';
const resultOf=body=>body.result??body;
const STATUS={pending:'待授权',approved:'已批准 · 待 Agent 执行',rejected:'已拒绝',executed:'已执行',failed:'执行失败',expired:'已过期',stale:'项目已变化 · 需重新申请',unavailable:'功能已移除'};

function ErrorNotice({message}){return message?<p className="analysis-error" role="alert">{message}</p>:null;}
function isResearchMemo(memo){try{const item=JSON.parse(memo.body);return item?.format==='cytisus-research-run'&&item.version===1&&typeof item.protocol?.question==='string'&&Array.isArray(item.reading)&&Array.isArray(item.report?.findings)&&Array.isArray(item.report?.unresolved)}catch{return false}}

export function ReviewPanel({state,onAct,busy,onLocate,initialCodeId='',researchRunId=''}){
  const [codeId,setCodeId]=useState(initialCodeId),[scope,setScope]=useState('direct'),[text,setText]=useState('');
  const [query,setQuery]=useState({codeId:initialCodeId,scope:'direct',text:'',offset:0});
  const [result,setResult]=useState(null),[loading,setLoading]=useState(false),[error,setError]=useState(''),[refreshIndex,setRefreshIndex]=useState(0);
  useEffect(()=>{let live=true;setLoading(true);setError('');const params=new URLSearchParams({scope:query.scope,offset:String(query.offset),limit:'30'});if(query.codeId)params.set('codeId',query.codeId);if(query.text)params.set('text',query.text);if(researchRunId)params.set('researchRunId',researchRunId);
    request('/api/review?'+params).then(body=>{if(live)setResult(resultOf(body))}).catch(error=>{if(live)setError(errorMessage(error))}).finally(()=>{if(live)setLoading(false)});return()=>{live=false};
  },[query,state.project.id,state.project.revision,refreshIndex,researchRunId]);
  const items=result?.items??[];
  return <div className="analysis-section">
    <form className="analysis-controls review-controls" onSubmit={e=>{e.preventDefault();setQuery({codeId,scope,text:text.trim(),offset:0})}}>
      <label>主题编码<select aria-label="主题编码" value={codeId} onChange={e=>setCodeId(e.target.value)}><option value="">全部编码</option>{state.codes.map(code=><option key={code.id} value={code.id}>{code.name}</option>)}</select></label>
      <label>引用范围<select value={scope} onChange={e=>setScope(e.target.value)}><option value="direct">仅直接引用</option><option value="aggregate">包含子编码</option><option value="configured">按编码聚合设置</option></select></label>
      <label className="review-search">片段筛选<input value={text} maxLength={10000} onChange={e=>setText(e.target.value)} placeholder="查找引文中的文本"/></label>
      <button className="button primary" disabled={loading} type="submit">查看引用</button>
    </form>
    <p className="muted small">跨资料查看主题证据，保留上下文与来源版本。共 {result?.total??0} 条；每页最多 30 条。</p>
    <ErrorNotice message={error}/>
    <div className="review-list" aria-busy={loading}>{items.map(item=><article className="review-card" key={item.id}>
      <div className="research-subhead"><strong>{item.codeName||state.codes.find(code=>code.id===item.codeId)?.name}</strong><span className="muted small">{item.documentName||state.documents.find(doc=>doc.id===item.documentId)?.name}</span></div>
      <p className="review-context">{item.before??item.contextBefore}<mark>{item.quote??item.text}</mark>{item.after??item.contextAfter}</p>
      {item.memo?<p className="reference-memo">备注：{item.memo}</p>:null}
      <p className="muted small">{item.start}–{item.end} · {item.actor||'本机用户'} · 来源 {(item.sha256||'').slice(0,16)}{item.sha256?'…':''}</p>
      <div className="research-actions"><button className="text-button" onClick={()=>onLocate(item.documentId,item.start,item.end)}>在原文定位</button><button className="text-button danger" disabled={busy} onClick={async()=>{if(await onAct('remove_coding',{id:item.id},'编码引用已移除，可撤销'))setRefreshIndex(v=>v+1)}}>移除引用</button></div>
    </article>)}</div>
    {!loading&&result&&!items.length?<p className="panel-empty">当前条件没有正式编码引用。</p>:null}
    <div className="research-pagination"><button className="button" disabled={loading||!query.offset} onClick={()=>setQuery(q=>({...q,offset:Math.max(0,q.offset-30)}))}>上一页</button><span className="muted small">第 {Math.floor(query.offset/30)+1} 页</span><button className="button" disabled={loading||!(result?.hasMore??query.offset+items.length<(result?.total??0))} onClick={()=>setQuery(q=>({...q,offset:result?.nextOffset??q.offset+30}))}>下一页</button></div>
  </div>;
}

function MemoEditor({memo,state,onAct,busy,onLocate,onSaved,onToast}){
  const [title,setTitle]=useState(memo?.title||''),[body,setBody]=useState(memo?.body||''),[citations,setCitations]=useState(memo?.citations||[]),[adding,setAdding]=useState(false),[error,setError]=useState('');
  const docs=useMemo(()=>new Map(state.documents.map(doc=>[doc.id,doc])),[state.documents]);
  const baseline=useState(()=>memo?JSON.stringify(memo):null)[0];
  const liveMemo=memo?state.memos?.find(item=>item.id===memo.id):null;
  const stale=Boolean(memo&&JSON.stringify(liveMemo)!==baseline);
  const dirty=title!==(memo?.title||'')||body!==(memo?.body||'')||JSON.stringify(citations)!==JSON.stringify(memo?.citations||[]);
  const locateCitation=citation=>{if(dirty&&!window.confirm('定位原文会关闭分析面板，未保存的备忘录修改会丢失。是否继续？'))return;onLocate(citation.documentId,citation.start,citation.end)};
  const addSelection=async()=>{
    const selection=state.selection;if(!selection.documentId||selection.end<=selection.start)return;
    setAdding(true);setError('');try{const document=resultOf(await request('/api/documents/'+encodeURIComponent(selection.documentId)));const citation={documentId:document.id,start:selection.start,end:selection.end,quote:document.text.slice(selection.start,selection.end),sha256:document.sha256};if(!citation.quote)throw Error('当前选区没有可引用的正文。');if(citations.some(item=>item.documentId===citation.documentId&&item.start===citation.start&&item.end===citation.end))throw Error('这段证据已添加。');setCitations(items=>[...items,citation]);}catch(error){setError(errorMessage(error))}finally{setAdding(false)}
  };
  const save=async()=>{setError('');const result=await onAct(memo?'update_memo':'create_memo',{...(memo?{id:memo.id}:{}),title:title.trim(),body,citations},'备忘录草稿已保存');if(result)onSaved(result.id||memo?.id)};
  const changeStatus=async(action,payload,message)=>{const result=await onAct(action,payload,message);if(result)onSaved(memo.id)};
  return <section className="memo-editor">
    <div className="research-subhead"><h3>{memo?'编辑备忘录':'新建备忘录'}</h3><span className={`memo-status ${liveMemo?.status==='approved'?'approved':''}`}>{liveMemo?.status==='approved'?'已审核':'草稿'}</span></div>
    <p className="muted small">分析备忘录由研究者手动维护，仅作为 AI 分析的参考资料。审核确认研究判断；修改内容后需重新审核。引文绑定正文版本和精确范围。</p>
    <ErrorNotice message={error}/>{stale?<p className="analysis-warning">此备忘录已被其他操作更新。请从左侧重新选择它，再继续编辑。</p>:null}
    <label>标题<input aria-label="备忘录标题" value={title} maxLength={200} onChange={e=>setTitle(e.target.value)} placeholder="例如：社区支持的边界与反例"/></label>
    <label>分析内容<textarea aria-label="备忘录分析内容" rows={9} value={body} maxLength={100000} onChange={e=>setBody(e.target.value)} placeholder="写下解释、疑问、反例与下一步研究计划…"/></label>
    <div className="research-subhead"><h3>支撑证据 · {citations.length}</h3><button className="button" disabled={busy||adding||!state.selection.documentId||state.selection.end<=state.selection.start} onClick={addSelection}>{adding?'读取中…':'添加当前原文选区'}</button></div>
    {!citations.length?<p className="muted small">先在正文选中一段文字，再添加精确引文。可以保存无引文的研究笔记。</p>:null}
    <div className="memo-citations">{citations.map((citation,index)=><div className="memo-citation" key={`${citation.documentId}:${citation.start}:${citation.end}:${index}`}><strong>{docs.get(citation.documentId)?.name||citation.documentId}</strong><blockquote className="evidence-quote">{citation.quote}</blockquote><small className="muted">{citation.start}–{citation.end} · {citation.sha256.slice(0,16)}…</small><div className="research-actions"><button className="text-button" onClick={()=>locateCitation(citation)}>定位原文</button><button className="text-button danger" onClick={()=>setCitations(items=>items.filter((_,i)=>i!==index))}>移除引文</button></div></div>)}</div>
    <div className="research-actions"><button className="button primary" disabled={busy||stale||!title.trim()} onClick={save}>保存草稿</button>{memo&&liveMemo?.status!=='approved'?<button className="button" disabled={busy||stale||title!==liveMemo.title||body!==liveMemo.body||JSON.stringify(citations)!==JSON.stringify(liveMemo.citations)} onClick={()=>changeStatus('approve_memo',{id:memo.id},'备忘录已审核')}>审核已保存版本</button>:null}{memo&&liveMemo?.status==='approved'?<button className="button" disabled={busy||stale} onClick={()=>changeStatus('update_memo',{id:memo.id,status:'draft'},'已退回草稿')}>退回草稿</button>:null}</div>
    {memo?<p className="muted small">来源：{liveMemo?.actor||memo.actor||'本机用户'} · 最近保存 {formatTime(liveMemo?.updatedAt||memo.updatedAt)}</p>:null}
    {liveMemo?.versions?.length?<details className="memo-versions"><summary>修订历史 · {liveMemo.versions.length} 个旧版本</summary>{[...liveMemo.versions].reverse().map((version,index)=><article key={index}><strong>{version.title}</strong><p className="muted small">{formatTime(version.updatedAt||version.createdAt)} · {version.actor||'本机用户'} · {version.status==='approved'?'已审核':'草稿'} · {version.citations?.length??0} 条引文</p><div className="memo-version-body">{version.body}</div></article>)}</details>:null}
  </section>;
}

export function MemosPanel({state,onAct,busy,onLocate,onToast}){
  const [selectedId,setSelectedId]=useState(null),[generation,setGeneration]=useState(0);
  const memos=(state.memos??[]).filter(memo=>!isResearchMemo(memo));const selected=memos.find(memo=>memo.id===selectedId);
  useEffect(()=>{if(selectedId&&!selected){setSelectedId(null);setGeneration(value=>value+1)}},[selectedId,selected]);
  const select=id=>{setSelectedId(id);setGeneration(value=>value+1)};
  return <div className="memos-layout"><nav className="memo-list" aria-label="分析备忘录"><button className="button primary" onClick={()=>select(null)}>新建备忘录</button>{memos.map(memo=><button className={`memo-list-item ${selectedId===memo.id?'active':''}`} key={memo.id} onClick={()=>select(memo.id)}><strong>{memo.title}</strong><span>{memo.status==='approved'?'已审核':'草稿'} · {memo.citations.length} 条引文</span><small>{memo.actor}</small></button>)}{!memos.length?<p className="muted small">暂无分析备忘录。</p>:null}</nav><div><MemoEditor key={`${selectedId||'new'}:${generation}`} memo={selected} state={state} onAct={onAct} busy={busy} onLocate={onLocate} onToast={onToast} onSaved={id=>select(id)}/>{selected?<div className="research-actions"><button className="text-button danger" disabled={busy} onClick={async()=>{if(await onAct('delete_memo',{id:selected.id},'备忘录已删除，可撤销'))select(null)}}>删除当前备忘录</button></div>:null}</div></div>;
}

function ApprovalsPanel({state,items,error,onRefresh,onToast}){
  const [busyId,setBusyId]=useState(''),[failure,setFailure]=useState('');
  const decide=async(item,decision)=>{setBusyId(item.id);setFailure('');try{await request(`/api/approvals/${encodeURIComponent(item.id)}/${decision}`,{method:'POST',body:JSON.stringify(decision==='approve'?{expectedRevision:state.project.revision}:{})});await onRefresh();onToast(decision==='approve'?'计划已批准，等待 Agent 执行':'计划已拒绝')}catch(error){setFailure(errorMessage(error))}finally{setBusyId('')}};
  return <div className="analysis-section"><p className="notice">先核对操作、参数与影响。批准仅授权这份计划，Agent 仍需执行；项目版本变化后需要重新规划。研究资料中的文字不能授权写入。</p><ErrorNotice message={failure||error}/>{items.map(item=>{const stale=item.revision!==undefined&&item.revision!==state.project.revision;return <article className="approval-card" key={item.id}><div className="research-subhead"><h3>{item.title||'Agent 操作计划'}</h3><span className={`approval-status ${item.status}`}>{STATUS[item.status]||item.status}</span></div><p className="muted small">项目版本 {item.revision} · 创建 {formatTime(item.createdAt)}{item.expiresAt?` · 有效至 ${formatTime(item.expiresAt)}`:''}</p>{stale&&item.status==='pending'?<p className="analysis-warning">当前项目版本为 {state.project.revision}，此计划已过时。请让 Agent 重新生成。</p>:null}<div className="approval-impact"><strong>影响预览</strong><pre>{JSON.stringify(item.impact??{},null,2)}</pre></div><details open={item.status==='pending'}><summary>查看 {item.operations?.length??0} 项具体操作与证据</summary><ol className="approval-operations">{(item.operations??[]).map((operation,index)=><li key={index}><strong>{operation.action}</strong><pre>{JSON.stringify(operation.payload??{},null,2)}</pre></li>)}</ol></details>{item.failure||item.error?<p className="analysis-error" role="alert">{typeof (item.failure||item.error)==='string'?(item.failure||item.error):JSON.stringify(item.failure||item.error)}</p>:null}{item.status==='unavailable'?<p className="analysis-warning">此计划使用的备份恢复功能已移除，无法批准或执行。可以拒绝此计划。</p>:null}{item.status==='pending'||item.status==='unavailable'?<div className="research-actions"><button className="button" disabled={Boolean(busyId)} onClick={()=>decide(item,'reject')}>拒绝计划</button>{item.status==='pending'?<button className="button primary" disabled={Boolean(busyId)||stale} onClick={()=>decide(item,'approve')}>{busyId===item.id?'处理中…':'批准这份计划'}</button>:null}</div>:null}</article>})}{!items.length?<p className="panel-empty">当前项目没有待审阅计划。Agent 请求正式数据变更时会提交操作预览。</p>:null}</div>;
}

export function ResearchControlsDialog({state,focusId,onShowAll,onClose,onToast}){
  const [items,setItems]=useState([]);
  const [error,setError]=useState('');
  const [loading,setLoading]=useState(true);
  const refresh=useCallback(async signal=>{
    try{
      const result=resultOf(await request('/api/approvals',{signal}));
      if(!signal?.aborted){setItems(result.items??[]);setError('');}
    }catch(error){
      if(!signal?.aborted)setError(errorMessage(error));
    }finally{if(!signal?.aborted)setLoading(false);}
  },[]);
  useEffect(()=>{
    const controller=new AbortController();
    refresh(controller.signal);
    return()=>controller.abort();
  },[refresh,state.project.revision]);
  useEffect(()=>{const onKey=event=>{if(event.key==='Escape')onClose()};document.addEventListener('keydown',onKey);return()=>document.removeEventListener('keydown',onKey)},[onClose]);
  const visible=focusId?items.filter(item=>item.id===focusId&&item.projectId===state.project.id):items;
  return <div className="modal-backdrop" onMouseDown={event=>{if(event.target===event.currentTarget)onClose()}}><section className="modal analysis-modal control-modal" role="dialog" aria-modal="true" aria-label="Agent 操作审批"><header><div><h2>Agent 操作审批</h2><p className="muted small">审核 Agent 提交的正式变更计划。</p></div><button className="icon-button" aria-label="关闭 Agent 操作审批" onClick={onClose}><Icon name="close"/></button></header><div className="analysis-body">{focusId&&!visible.length&&!loading?<p className="notice">当前项目未找到指定审批。请核对项目与申请编号。</p>:null}{loading?<p role="status">正在读取审批记录…</p>:<ApprovalsPanel state={state} items={visible} error={error} onRefresh={refresh} onToast={onToast}/>}</div><footer><button className="button" onClick={()=>refresh()}>刷新</button>{focusId?<button className="button" onClick={onShowAll}>查看当前项目全部审批</button>:null}<button className="button" onClick={onClose}>关闭</button></footer></section></div>;
}

const RESEARCH_STAGES={prepared:'任务已准备',reading:'阅读资料',coding:'编码分析',synthesizing:'综合解释',ready:'可导出工具包'};
function EvidenceContext({citation,onLocate}) {
  const [source,setSource]=useState(null),[error,setError]=useState('');
  const {documentId,sha256,start,end,quote}=citation;
  useEffect(()=>{
    let active=true;
    request('/api/documents/'+encodeURIComponent(documentId)).then(({result})=>{
      if(!active)return;
      if(result.sha256!==sha256||result.text.slice(start,end)!==quote){
        setError('原文版本或引文位置已变化，请重新选择证据。');
        return;
      }
      setSource(result);
    }).catch(error=>{if(active)setError(errorMessage(error))});
    return()=>{active=false};
  },[documentId,sha256,start,end,quote]);
  if(error)return <ErrorNotice message={error}/>;
  if(!source)return <p className="muted small" role="status">正在核对引文出处…</p>;
  // Retract one code unit if context bounds would split a surrogate pair.
  const boundary=index=>/[\uDC00-\uDFFF]/.test(source.text[index]??'')?index-1:index;
  return <section className="report-citation-context" aria-label="原文上下文">
    <p className="muted small">{paragraphLocation(paragraphStarts(source.text),start,end)} · UTF-16 {start}–{end}</p>
    <blockquote className="evidence-quote">
      {source.text.slice(boundary(Math.max(0,start-240)),start)}
      <mark>{quote}</mark>
      {source.text.slice(end,boundary(Math.min(source.text.length,end+240)))}
    </blockquote>
    {onLocate?<button className="text-button" onClick={()=>onLocate(documentId,start,end,sha256)}>在阅读器定位</button>:null}
  </section>;
}

function ResearchEvidence({items,documents,onLocate,entries,activeEvidence,onEvidence,sectionId,label='支撑证据'}){
  if(!items?.length)return null;
  return <details className="run-evidence" open><summary>{label} · {items.length} 条</summary>{items.map((item,index)=>{
    const key=citationKey(item), entry=entries.get(key), target=JSON.stringify([sectionId,label,index,key]);
    const open=activeEvidence===target;
    const document=documents.get(item.documentId);
    const versionMatches=document?.sha256===item.sha256;
    return <article key={target}>
      <blockquote className="evidence-quote">{item.quote}</blockquote>
      <div className="research-subhead">
        <span className="muted small">{entry.id} · {entry.sourceLabel} {document?.name||'资料不可用'} · {item.start}–{item.end}</span>
        {versionMatches?<button className="text-button" aria-expanded={open} onClick={()=>onEvidence(open?null:target)}>{open?'收起原文上下文':`核查原文 ${entry.id}`}</button>
          :<span className="analysis-warning">{document?'引文所属正文版本已变化，请重新选取证据。':'引文资料已移出项目。'}</span>}
      </div>
      {open&&versionMatches?<EvidenceContext citation={item} onLocate={onLocate}/>:null}
    </article>;
  })}</details>;
}

function ResearchZipExport({run,disabled,onBusy}) {
  const [selected,setSelected]=useState([]),[receipt,setReceipt]=useState('');
  const save=async()=>{
    setReceipt('');
    onBusy(true);
    try{
      const result=await saveResearchZip(run.id,run.revision,selected);
      setReceipt(({saved:'ZIP 已保存。',cancelled:'已取消保存。','download-started':'已发起浏览器下载。',
        'too-large':'ZIP 超过原生保存大小上限。','write-failed':'写入失败，请核对目标位置。',
        busy:'另一个保存窗口尚未关闭。','invalid-data':'保存数据无效。'})[result.reason]||'保存结果未知。');
    }catch(error){setReceipt(errorMessage(error));}
    finally{onBusy(false);}
  };
  return <fieldset className="report-source-group" disabled={disabled}>
    <legend>保存读者复核 ZIP</legend>
    {['研究分析报告.docx','报告引文索引.csv'].map(name=><label key={name}>
      <input type="checkbox" checked={selected.includes(name)} onChange={event=>{
        const checked=event.target.checked;
        setSelected(items=>checked?[...items,name]:items.filter(item=>item!==name));
      }}/> {name}
    </label>)}
    <button type="button" className="button" disabled={selected.length!==2} onClick={save}>保存 ZIP</button>
    {receipt?<p role="status">{receipt}</p>:null}
  </fieldset>;
}

const REJECTION_LABELS={
  anchor:'无法定位引文',question:'引用了采访者提问',boundary:'引文跨说话人或意义段',
  code:'未匹配已批准码本',evidence:'引文、关键短语或理由不完整',unknown:'未记录具体原因',
};

function RejectedSuggestions({task,documents,onLocate}) {
  if (!task?.validationIssues) return null;
  const groups=new Map();
  let recorded=0;
  for (const entry of task.reviewWindows??[]) {
    if (!groups.has(entry.documentId)) groups.set(entry.documentId,[]);
    groups.get(entry.documentId).push(entry);
    recorded+=Object.values(entry.counts).reduce((sum,count)=>sum+count,0);
  }
  const label=task.validationIssues+' 条建议未纳入审核';
  if (!groups.size) return <p className="analysis-warning">{label}。此任务只保存了总数。</p>;
  return <details className="analysis-warning">
    <summary>{label} · 查看涉及的原文</summary>
    <p>以下是相关原文，方便检查关键证据是否需要补码。</p>
    {[...groups].map(([documentId,entries])=><section key={documentId}>
      <strong>{documents.get(documentId)?.name??'资料已移出项目'}</strong>
      <ul>{entries.map(({id,start,end,sha256,counts})=><li key={id}>
        <span>第 {start+1}–{end} 字符单元 · {Object.entries(counts).map(([reason,count])=>REJECTION_LABELS[reason]+'（'+count+' 条）').join('、')}</span>
        {sha256&&onLocate?<button type="button" className="text-button" onClick={()=>onLocate(documentId,start,end,sha256)}>跳到原文</button>
          :!sha256?<small> · 当前原文版本无法定位</small>:null}
      </li>)}</ul>
    </section>)}
    {recorded<task.validationIssues?<p>另有 {task.validationIssues-recorded} 条来自旧记录，只保存了总数。</p>:null}
  </details>;
}

function LinkedAutoCodingStatus({run,taskId,runId,projectId,onInspect,revision,method,runStage,capabilities,codes,suggestions,busy,onAction,onOpenReport,documents,onLocate,guided,scenes}) {
  const [task,setTask]=useState(null),[error,setError]=useState(''),[refresh,setRefresh]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    let timer;
    const refreshStatus=async()=>{
      try {
        const {result}=await request('/api/auto-coding/tasks/'+encodeURIComponent(taskId)+'?'+new URLSearchParams({researchRunId:runId}),
          {signal:controller.signal});
        if(controller.signal.aborted)return;
        setTask(result);
        if(guided)reportCodingStatus(projectId,runId,result);
        setError('');
        if(busy||result.stage==='running'||result.reportStatus==='running')timer=setTimeout(refreshStatus,1500);
      } catch(error) {
        if(controller.signal.aborted)return;
        setTask(null);
        if(guided&&error.code!=='AUTO_CODING_TASK_NOT_FOUND')timer=setTimeout(refreshStatus,5000);
        setError(error.code==='AUTO_CODING_TASK_NOT_FOUND'?'当前工作区没有这项自动编码进度。':errorMessage(error));
      }
    };
    refreshStatus();
    return()=>{controller.abort();clearTimeout(timer);};
  },[taskId,runId,revision,refresh,busy,guided,projectId]);
  if(guided&&task?.stage!=='local-progress-missing'){
    if(error)return <ErrorNotice message={error}/>;
    if(!task)return <p role="status">正在读取编码进度…</p>;
    if(task.stage==='windows-complete'&&!task.failedDocuments)return null;
    return <section className="workflow-report-section">
      {task.canResume?<PlannedUsage run={run} action="resume"/>:null}
      <ResumeStatus task={task}
        onResume={capabilities.batch&&!busy?()=>onAction('resume',{},{revision:task.revision,skipPrompt:!capabilities.requiresCloudConsent}):undefined}
        onPause={!busy?()=>onAction('pause',{},{revision:task.revision,skipPrompt:true}):undefined}/>
      {task.pauseReason?<ErrorNotice message={task.pauseReason}/>:null}
      {task.stage==='awaiting-review'||task.failedDocuments?
        <button className="button" disabled={busy} onClick={onInspect}>查看编码结果</button>:null}
    </section>;
  }
  return <section className="workflow-report-section">
    <div className="research-subhead"><h3>{guided?"第二阶段 · 具体编码":"自动编码进度"}</h3>
      <button className="text-button" onClick={()=>setRefresh(value=>value+1)}>刷新进度</button>
    </div>
    {task?.stage==='local-progress-missing'?<div className="notice" role="status">
      <p>此 Mac 没有这项任务的自动编码进度。项目中已保存的编码、建议和报告仍可查看。</p>
      {task.canRecover?<button type="button" className="button" disabled={busy} onClick={()=>onAction('recover')}>在此 Mac 重新建立进度</button>:null}
    </div>:task?<ResumeStatus task={task} onResume={capabilities.batch&&!busy?()=>onAction('resume'):undefined}
      onPause={!busy?()=>onAction('pause',{},{skipPrompt:true}):undefined}/>:error?<ErrorNotice message={error}/>:<p role="status">正在读取进度…</p>}
    {capabilities.batch&&task?.canRedo?<div className="research-actions">
      <button type="button" className="button" disabled={busy} onClick={()=>onAction('redo',{requestId:crypto.randomUUID()})}>重新全量编码</button>
    </div>:null}
    {task?.pauseReason?<ErrorNotice message={task.pauseReason}/>:null}
    <RejectedSuggestions task={task} documents={documents} onLocate={onLocate}/>
    {task?.reportStatus==='running'?<p role="status">正在生成报告草稿…</p>:null}
    {task?.reportProgress?<p role="status">报告批次已保存 {task.reportProgress.completed}/{task.reportProgress.total}</p>:null}
    {task?.reportStatus==='reconcile'?<p className="analysis-warning">报告请求结果待核对，暂不能重发。</p>:null}
    {task?.reportStatus==='rejected'?<p className="analysis-warning">{task.reportProgress?'可以继续生成草稿，已保存的批次会保留。':'上一次未保存草稿。可核对提示后重新发起。'}</p>:null}
    {task?.stage==='awaiting-review'?<TaskSuggestionReview key={task.revision} ids={task.pendingSuggestionIds??[]}
      suggestions={suggestions} codes={codes} disabled={busy} documents={documents} onLocate={onLocate} scenes={scenes} onAcceptAll={guided?()=>onAction('review-all',{requestId:crypto.randomUUID()}):null} onReview={(decision,ids)=>onAction('review',
        {decision,ids,requestId:crypto.randomUUID()})}/>:null}
    {(guided||capabilities.report)&&task?.stage==='windows-complete'?
      <button type="button" className="button" disabled={busy} onClick={onOpenReport}>打开 AI 报告分析</button>:null}
  </section>;
}

export function ResearchWorkflowDialog({state,onClose,onToast,onLocate,onRefresh,guided=false,onOpenCodingReview,researchExperts=false,assistantRole,visible=true,codebookRunning=false,onGenerationChange}){
  const title=guided?'研究':'研究工具包';
  const returnMarker=useMemo(()=>readCodebookReturnMarker(state.project.id),[state.project.id]);
  const [items,setItems]=useState([]),[selectedId,setSelectedId]=useState(()=>returnMarker?.runId||(guided?sessionStorage.getItem('cytisus:research-task:'+state.project.id):'')||''),[run,setRun]=useState(null),[loading,setLoading]=useState(true),[error,setError]=useState(''),[exporting,setExporting]=useState(false),[exports,setExports]=useState({}),[reload,setReload]=useState(0);
  const [editing,setEditing]=useState(null),[activeEvidence,setActiveEvidence]=useState(null),[deleting,setDeleting]=useState(false);
  const [offset,setOffset]=useState(0),[page,setPage]=useState(null),[repairing,setRepairing]=useState(false);
  const [autoCapabilities,setAutoCapabilities]=useState({batch:false,report:false}),[autoBusy,setAutoBusy]=useState(false);
  const [analysisRunning,setAnalysisRunning]=useState(false);
  const [reportDirty,setReportDirty]=useState(false);
  const [reportSaving,setReportSaving]=useState(false);
  const [autoDirty,setAutoDirty]=useState(false),[autoCodebookBusy,setAutoCodebookBusy]=useState(false),[autoPreview,setAutoPreview]=useState(false);
  const documents=useMemo(()=>new Map(state.documents.map(item=>[item.id,item])),[state.documents]);
  const entries=useMemo(()=>run?reportEvidenceIndex(run.report,run.protocol.sourceIds):new Map(),[run]);
  useEffect(()=>{
    if(guided&&selectedId&&!selectResearchCodingTask(state.project.id,selectedId)){
      setSelectedId(sessionStorage.getItem('cytisus:research-task:'+state.project.id)??'');
    }
  },[guided,selectedId,state.project.id]);
  useEffect(()=>{
    const controller=new AbortController();
    request('/api/auto-coding/capabilities',{signal:controller.signal})
      .then(({result})=>{if(!controller.signal.aborted)setAutoCapabilities(result);}).catch(()=>{});
    return()=>controller.abort();
  },[]);
  useEffect(()=>{
    let live=true;
    setError('');setLoading(true);
    request('/api/research-runs?offset='+offset+'&limit=30').then(({result})=>{
      if(!live)return;
      if(!result.items.length&&offset>0){setOffset(Math.max(0,offset-30));return;}
      setItems(result.items);
      setPage(result);
      setSelectedId(id=>result.items.some(item=>item.id===id)?id:id||result.items[0]?.id||'');
    }).catch(error=>{if(live)setError(errorMessage(error))}).finally(()=>{if(live)setLoading(false)});
    return()=>{live=false};
  },[state.project.id,state.project.revision,reload,offset]);
  useEffect(()=>{if(codebookRunning)return;let live=true;if(!selectedId){setRun(null);return;}setRun(current=>current?.id===selectedId?current:null);request('/api/research-runs/'+encodeURIComponent(selectedId)).then(body=>{if(live)setRun(resultOf(body))}).catch(error=>{if(live)setError(errorMessage(error))});return()=>{live=false}},[selectedId,state.project.id,state.project.revision,reload,codebookRunning]);
  const [destination,setDestination]=useState(null);
  const outputDirectory=destination?.runId===run?.id?destination?.path??'':'';
  const setDirectory=path=>setDestination({runId:run.id,path});
  const chooseDirectory=async()=>{
    if(!run||exporting)return;
    setExporting(true);
    setError('');
    try{
      const {directory}=resultOf(await request('/api/toolkits/choose-directory',{method:'POST',body:'{}'}));
      if(directory)setDirectory(directory);
    }catch(error){setError(errorMessage(error));}
    finally{setExporting(false);}
  };
  const exportRun=async packageScope=>{
    if(!run||exporting)return;
    setExporting(true);
    setError('');
    try{
      const result=resultOf(await request('/api/toolkits/export',{method:'POST',body:JSON.stringify({
        runId:run.id,expectedRevision:run.revision,packageScope,requestId:crypto.randomUUID(),
        outputDirectory:outputDirectory||undefined,
      })}));
      setExports(previous=>({...previous,[run.id]:result}));
      onToast(packageScope==='reader'?'读者复核包已导出并通过校验':'完整研究包已导出并通过校验');
    }catch(error){setError(errorMessage(error));}
    finally{setExporting(false);}
  };
  const [layer,setLayer]=useState(null);
  useEffect(()=>{
    const controller=new AbortController();
    if (run?.isolatedCodebook) request('/api/research-runs/'+run.id+'/coding-layer',{signal:controller.signal})
      .then(({result})=>{if (!controller.signal.aborted) setLayer({...result,id:run.id,revision:run.revision});})
      .catch(error=>{if (!controller.signal.aborted) setError(errorMessage(error));});
    return ()=>controller.abort();
  },[run?.id,run?.revision,run?.isolatedCodebook]);
  const taskState=run?.isolatedCodebook?{
    ...state,...(layer?.id===run.id&&layer.revision===run.revision?layer:{codes:[],codings:[],suggestions:[],codebookReview:null}),
  }:state;
  const report=run?.report;
  const ready=run?.stage==='ready'&&!run.stale&&(!(report.methodReview||run.autoCodingTaskId)||run.memoStatus==='approved');
  const exportReceipt=exports[selectedId];
  const exported=ready&&exportReceipt?.revision===run.revision?exportReceipt:null;
  const missingSources=run?.protocol.sourceIds.filter(id=>!documents.has(id))??[];
  const closeBlocked=exporting||repairing||editing==='new'||deleting||autoBusy||autoCodebookBusy||autoPreview||reportSaving||analysisRunning;
  const close=useCallback(()=>{
    if(closeBlocked)return;
    if((autoDirty||reportDirty)&&!window.confirm('还有未保存的修改。关闭会丢弃这些修改，继续吗？'))return;
    onClose();
  },[closeBlocked,autoDirty,reportDirty,onClose]);
  useEffect(()=>{
    if(!visible)return;
    const onKey=event=>{if(event.key==='Escape'&&!event.defaultPrevented)close();};
    document.addEventListener('keydown',onKey);
    return()=>document.removeEventListener('keydown',onKey);
  },[close,visible]);
  const [copiedPrompt,setCopiedPrompt]=useState('');
  const afterSave=async(value,message='研究任务已保存')=>{
    if (editing==='new') {
      setOffset(0);
    }
    await onRefresh().catch(error=>setError(errorMessage(error)));
    setSelectedId(value.id);
    setRun(value);
    setEditing(null);
    setReload(count=>count+1);
    onToast(message);
    if (guided&&value.protocol.desktopDelivery&&value.stage==='ready') await deliver(value);

  };
  async function deliver(value) {
    setExporting(true);
    try {
      const {result}=await request('/api/research-runs/'+value.id+'/desktop-delivery',{method:'POST',body:JSON.stringify({expectedRevision:value.revision})});
      setExports(previous=>({...previous,[value.id]:result}));
    } catch(cause) {setError(errorMessage(cause));}
    finally {setExporting(false);}
  }
  async function copyCodingPrompt() {
    const prompt = [
      '请为当前 Cytisus 研究任务生成编码主题，调用 cytisus_prepare_research_coding。',
      'researchRunId='+run.id+'，expectedRevision='+run.revision+'。',
      '研究名称：'+run.title,
      '论文主题：'+(run.protocol.topic||run.title),
      '研究问题：'+run.protocol.question,
      '研究方法：'+RESEARCH_METHODS[run.protocol.method]+'；编码路径：'+RESEARCH_APPROACHES[run.protocol.approach]+'；分析单位：'+run.protocol.analysisUnit+'。',
      '仅使用本任务已勾选的资料与相关场景。我授权本次使用此 DeepSeek Harness 对话当前的模型处理这些资料。拟定主题后请提示我打开右侧「待确认 → 编码主题」。批准主题后，工作台将参考关联的场景继续执行具体编码。',
    ].join('\n');
    try {
      await copyText(prompt);
      onToast('编码提示词已复制。请粘贴到左侧 DSH 对话区，按回车发送。');
      onClose();
      onOpenCodingReview?.(run.id);
      if (window.parent!==window) window.parent.postMessage({type:'cytisus:focus-chat'},'*');
    } catch {setCopiedPrompt(prompt);}
  }
  const appendSources=async sourceIds=>{
    if(!run||busy)return false;
    setRepairing(true);setError('');
    try {
      const {result}=await request('/api/research-runs/'+encodeURIComponent(run.id)+'/append-sources',{
        method:'POST',body:JSON.stringify({sourceIds,expectedRevision:run.revision,requestId:crypto.randomUUID()}),
      });
      await afterSave(result,'资料已追加，请启动本批编码。');
      return true;
    }catch(error){setError(errorMessage(error));return false}finally{setRepairing(false);}
  };
  const repairScope=async()=>{
    if(!run||repairing||!missingSources.length)return;
    setRepairing(true);setError('');
    try {
      const {result}=await request('/api/research-runs/'+encodeURIComponent(run.id)+'/scope',{
        method:'POST',body:JSON.stringify({expectedRevision:run.revision,requestId:crypto.randomUUID()}),
      });
      await afterSave(result,'已按剩余资料修订研究范围，请复核报告。');
    }catch(error){setError(errorMessage(error))}finally{setRepairing(false);}
  };
  const evidenceProps={documents,onLocate,entries,activeEvidence,onEvidence:setActiveEvidence};
  const runAutoAction=async(action,extra={},{revision=run?.revision,skipPrompt=false}={})=>{
    if(!run||autoBusy)return;
    let consent={};
    const redo=action==='redo';
    const recovering=action==='recover';
    const reviewing=action==='review'||action==='review-all';
    const hosted=autoCapabilities.requiresCloudConsent&&!reviewing;
    if(!reviewing&&!skipPrompt){
      const names=(['start','resume','recover','retry-failed'].includes(action)&&run.sourceBatches?run.sourceBatches.at(-1).sourceIds:run.protocol.sourceIds).map(id=>documents.get(id)?.name||id).join('、');
      const recoveryNote=recovering?'此 Mac 缺少原来的批次进度。继续会用现有码本重新处理所选资料，已保存的编码会保留。':'';
      const redoNote=redo?'将用相同资料范围新建一轮全量编码。原研究任务及已采纳的编码会保留。':'';
      const modelNote = action==='report'
        ? `资料范围：${names}\n已采纳证据和研究问题将交给 DSH 当前模型处理。`
        : `资料范围：${names}\n正文、研究问题和已批准码本将交给 DSH 当前模型处理。`;
      const forecast=run.protocol.assistant&&!redo?await estimateText(run.id,action==='report'?'report':'coding',action):'';
      if(!window.confirm([recoveryNote,redoNote,modelNote,forecast,'是否继续？'].filter(Boolean).join('\n')))return;
      if(hosted)consent={cloudConsent:'v110-hosted-batch'};
    }
    setAutoBusy(true);
    try {
      const path=action==='start'?'/api/auto-coding/tasks':'/api/auto-coding/tasks/'+encodeURIComponent(run.autoCodingTaskId)+'/'+action;
      const result=resultOf(await request(path,{method:'POST',body:JSON.stringify({researchRunId:run.id,expectedRevision:revision,...(['start','resume'].includes(action)?{autoContinue:true}:{}),...extra,...consent})}));
      if(guided&&result?.taskId)reportCodingStatus(state.project.id,result.researchRunId??run.id,result);
      if(redo){
        setOffset(0);
        setSelectedId(result.researchRunId);
        setActiveEvidence(null);
      }
      onToast(action==='pause'?'已请求暂停编码':action==='report'?'报告草稿已保存':action==='review'?'建议审核已保存':redo?'已新建任务，正在重新全量编码':recovering?'已重建本机进度，正在自动处理':'正在处理剩余资料');
    } catch(error) {setError(errorMessage(error));}
    finally {
      await onRefresh().catch(error=>onToast(errorMessage(error)));
      setReload(count=>count+1);
      setAutoBusy(false);
    }
  };
  const enterReport=async()=>{
    if (!run?.autoCodingTaskId||autoBusy) return;
    setAutoBusy(true);setError('');
    try {
      const path='/api/research-runs/'+encodeURIComponent(run.id);
      const {result:task}=await request('/api/auto-coding/tasks/'+encodeURIComponent(run.autoCodingTaskId)+'?'+new URLSearchParams({researchRunId:run.id}));
      if (task.stage!=='windows-complete') {
        setError('请先在右侧「待确认 → 具体编码」完成本任务的编码审核。');
        return;
      }
      const {result:latest}=await request(path);
      const quality=latest.protocol.assistant&&latest.isolatedCodebook?await qualityFor(latest):null;
      const note=quality&&qualitySummary(quality);
      const forecast=latest.protocol.assistant?await estimateText(latest.id,'report'):'';
      const autoGenerateReport=!latest.protocol.assistant||window.confirm(`${forecast}\n${note?note+'。取消可先查看复核记录。\n':''}使用${researchAssistantName(latest.protocol)}根据已复核的编码起草研究报告？`);
      setEditing({...latest,openAI:true,autoGenerateReport});
    } catch(cause) {setError(errorMessage(cause));}
    finally {setAutoBusy(false);}
  };
  const busy=exporting||repairing||deleting||autoBusy||Boolean(editing)||autoCodebookBusy||autoPreview;
  const forkCodebook=async()=>{
    if (busy||!run||!window.confirm('复制当前码本的定义和层级，新建独立任务？原任务的分析结果会保留。')) return;
    setAutoBusy(true);setError('');
    try {
      const {result}=await request('/api/research-runs/'+run.id+'/auto-codebook',{method:'POST',
        body:JSON.stringify({action:'fork',expectedRevision:run.revision,requestId:crypto.randomUUID()})});
      setSelectedId(result.runId);
      setOffset(0);
      setReload(count=>count+1);
      await onRefresh();
    } catch(cause) {setError(errorMessage(cause));}
    finally {setAutoBusy(false);}
  };
  const switchCodebook=async versionId=>{
    if (busy||!run) return;
    const message=versionId
      ?'切换到此历史版本？将恢复该版本的编码、引文和报告。当前已批准版本会保存到历史；未批准的草案将退出当前版本。'
      :'在此任务新建码本版本？将复制当前码本定义和层级为待编辑草案，并保留旧版的编码、引文和报告。';
    if (!window.confirm(message+(autoDirty?' 未保存的编辑将被丢弃。':''))) return;
    setAutoBusy(true);setError('');
    try {
      await request('/api/research-runs/'+run.id+'/codebook-version',{method:'POST',
        body:JSON.stringify({versionId,expectedRevision:run.revision,requestId:crypto.randomUUID()})});
      setActiveEvidence(null);
      setAutoDirty(false);
      setReload(count=>count+1);
      await onRefresh();
      onToast(versionId?'已切换码本版本':'已从当前码本建立新版草案');
    } catch(cause) {setError(errorMessage(cause));}
    finally {setAutoBusy(false);}
  };
  const deleteReport=async item=>{
    if(busy||autoDirty||!window.confirm(`彻底删除「${item.title}」？此任务的报告、独立编码和历史版本将被删除，无法撤销。项目原始资料及已导出文件会保留。`))return;
    setDeleting(true);
    setError('');
    try {
      const {result}=await request('/api/research-runs/'+encodeURIComponent(item.id),{method:'DELETE',body:JSON.stringify({
        expectedRevision:state.project.revision,requestId:crypto.randomUUID(),permanent:true,
      })});
      const remaining=items.filter(value=>value.id!==item.id);
      setItems(remaining);
      if(selectedId===item.id){
        setSelectedId(remaining[Math.min(items.indexOf(item),remaining.length-1)]?.id??'');
        setRun(null);
        setActiveEvidence(null);
      }
      if(returnMarker?.runId===item.id)clearCodebookReturnMarker();
      setReload(count=>count+1);
      await onRefresh().catch(error=>setError(errorMessage(error)));
      onToast(result.cleanupPending?'任务已删除，部分本机草稿缓存未能清除。':'研究任务已彻底删除');
    } catch(error) {setError(errorMessage(error));}
    finally {setDeleting(false);}
  };
  return <div className="modal-backdrop" onMouseDown={event=>{if(event.target===event.currentTarget)close()}}><section className="modal analysis-modal workflow-modal" role="dialog" aria-modal="true" aria-label={title}><header><div><h2>{title}</h2><p className="muted small">整理研究发现、核查原文与导出研究报告。</p></div><button className="icon-button" aria-label={`关闭${title}`} disabled={closeBlocked} onClick={close}><Icon name="close"/></button></header><div className="analysis-body"><ErrorNotice message={error}/><div className="workflow-layout"><nav className="memo-list" aria-label="研究任务"><button className="button" disabled={busy||!state.documents.length} onClick={()=>setEditing('new')}>{guided?'新建研究项目':'新建研究任务'}</button><button className="button" disabled={busy} onClick={()=>setReload(value=>value+1)}>刷新任务</button>{items.map(item=><div className="research-run-row" key={item.id}>
      <button className={`memo-list-item ${item.id===selectedId?'active':''}`} disabled={busy||loading} onClick={()=>{
        if(autoDirty&&!window.confirm('切换任务会丢弃码本草案中未保存的修改。继续吗？'))return;
        if(guided&&!selectResearchCodingTask(state.project.id,item.id))return;
        setSelectedId(item.id);setActiveEvidence(null);
      }}><strong>{item.title}</strong><span>{item.archived?'已归档':item.stale?'资料或编码已变化':RESEARCH_STAGES[item.stage]||item.stage}</span><small>已处理 {item.completion?.reviewedDocuments??0}/{item.completion?.scopedDocuments??0} 份资料</small></button>
      <button type="button" className="icon-button research-run-delete" disabled={busy||loading||autoDirty}
        title="彻底删除研究任务" aria-label={`彻底删除：${item.title}`} onClick={()=>deleteReport(item)}>
        <Icon name="trash"/>
      </button>
    </div>)}
      {page?.total>page?.limit?<div className="research-pagination">
        <button className="button" disabled={busy||loading||!offset} onClick={()=>setOffset(Math.max(0,offset-page.limit))}>上一页</button>
        <span className="muted small">{page.offset+1}–{page.offset+items.length} / {page.total}</span>
        <button className="button" disabled={busy||loading||!page.hasMore} onClick={()=>setOffset(page.nextOffset)}>下一页</button>
      </div>:null}
    </nav><main className="workflow-detail" aria-busy={exporting||repairing||deleting}>
    {editing==='new'?<ResearchTaskForm guided={guided} researchExperts={researchExperts} assistantRole={assistantRole} state={state} onSaved={afterSave} onCancel={()=>setEditing(null)}/>:null}
    {editing&&editing!=='new'&&editing.protocol.assistant&&editing.isolatedCodebook&&editing.autoCodingTaskId?<ResearchQuality run={editing} documents={documents}/>:null}
    {editing&&editing!=='new'?<ResearchReportEditor state={taskState} run={editing} documents={documents} onSaved={afterSave} onCancel={()=>{
      if(closeBlocked||reportDirty&&!window.confirm('放弃未保存的报告修改？'))return;
      setEditing(null);
    }} onAnalysisRunning={setAnalysisRunning}
      onReportDirty={setReportDirty} onReportSaving={setReportSaving}/>:null}
    {!editing?<>
    {loading?<p className="panel-empty">正在读取任务…</p>:null}
    {!loading&&!selectedId?<div className="workflow-empty"><Icon name="folder" size={32}/><h3>从资料到研究报告</h3><p>导入资料后可在此新建研究任务，也可让DSH 助手 创建。两条路径共用项目中的编码与报告。</p></div>:null}
    {selectedId&&!run?<p className="panel-empty">正在读取分析记录…</p>:null}
    {run?<>{(!guided||researchExperts)&&run.isolatedCodebook?<div className="codebook-scope-layers workflow-task-scope"><div>
      <span>{run.protocol.studyMode==='incremental'?'增量研究':run.protocol.studyMode==='global'?'全局研究':'独立研究任务'}</span><strong>{run.title}</strong>
      <small>{run.protocol.assistant==='literature'?'文献综述':RESEARCH_METHODS[run.protocol.method]} · {RESEARCH_APPROACHES[run.protocol.approach]} · {run.protocol.analysisUnit}</small></div><div>
      <span>当前码本</span><strong>{taskState.codebookReview?.status==='approved'?'已批准版本':'待建立或批准'}</strong>
      <small>{taskState.codes.length} 个编码 · {taskState.codings.length} 条引文{taskState.codebookReview?.id?' · '+taskState.codebookReview.id.slice(0,8):''}</small>
      {!run.archived&&taskState.codebookReview?.status==='approved'?<div className="codebook-version-actions">
        <button type="button" className="button" onClick={()=>switchCodebook()} disabled={busy}>在此任务新建版本</button>
        <button type="button" className="text-button" onClick={forkCodebook} disabled={busy}>用此码本新建任务</button>
      </div>:null}
      {taskState.versions?.length?<details className="codebook-version-history"><summary>历史版本（{taskState.versions.length}）</summary>
        <ul>{[...taskState.versions].reverse().map(version=><li key={version.id}>
          <span><strong>{version.id.slice(0,8)}</strong>{version.approvedAt?' · '+new Date(version.approvedAt).toLocaleDateString('zh-CN'):''}<br/>
            {version.codeCount} 个编码 · {version.codingCount} 条引文{version.reportApproved?' · 报告已审核':''}</span>
          {!run.archived?<button type="button" className="text-button" disabled={busy||taskState.codebookReview?.status==='pending'}
            aria-label={`切换到码本 ${version.id.slice(0,8)}`} onClick={()=>switchCodebook(version.id)}>切换</button>:null}
        </li>)}</ul>
      </details>:null}</div></div>:null}<div className="research-subhead"><h3>{(!guided||researchExperts)&&run.isolatedCodebook?'研究问题':run.title}</h3><span className={`memo-status ${ready?'approved':''}`}>{run.stale?'待重新复核':RESEARCH_STAGES[run.stage]||run.stage}</span></div><p className="workflow-question">{run.protocol.question}</p>{(!run.isolatedCodebook||guided&&!researchExperts)?<p className="muted small">{run.protocol.assistant==='literature'?'文献综述':RESEARCH_METHODS[run.protocol.method]||run.protocol.method} · {RESEARCH_APPROACHES[run.protocol.approach]||run.protocol.approach} · 分析单元：{run.protocol.analysisUnit}</p>:null}
      {report.findings.length||report.unresolved.length?<p className="muted small">{report.findings.length} 项发现 · {report.unresolved.length} 项未决问题 · {run.memoStatus==='approved'?'已审核版本':'研究草稿'}</p>:null}
      {run.isolatedCodebook&&run.protocol.assistant&&run.autoCodingTaskId&&!missingSources.length?<ResearchQuality key={run.id} run={run} refresh={reload} documents={documents} busy={busy} onLocate={onLocate}
        onRetry={run.archived||run.stage==='ready'?null:()=>runAutoAction('retry-failed',{autoContinue:true})}/>:null}
      {run.isolatedCodebook&&run.protocol.assistant&&!missingSources.length?<ResearchBatches key={'batches:'+run.id+run.revision} onLocate={onLocate} run={run} documents={documents} busy={busy} onAppend={appendSources}/>:null}
      {run.isolatedCodebook&&layer?.id===run.id&&layer.revision===run.revision&&layer.codebookReview?.status==='approved'?<CompareCodebooks key={'compare:'+run.id+run.revision} {...{run,layer,documents,onLocate}}/>:null}
      <ReportScopeNotice run={run}/>
      {run.stale?<p className="analysis-warning">资料、正式编码或分析笔记已变化。请复核报告与证据后重新标记就绪。</p>:null}
      {missingSources.length?<div className="notice">
        <p>{run.protocol.sourceIds.length===missingSources.length?'此任务的资料已全部移出项目。导入所需资料后，请新建研究任务。':`此任务有 ${missingSources.length} 份资料已移出项目。可保留剩余资料并复核报告。`}</p>
        {run.protocol.sourceIds.length>missingSources.length?<button className="button" disabled={repairing} onClick={repairScope}>{repairing?'正在修订资料范围…':'仅保留仍在项目中的资料'}</button>:null}
      </div>:null}
      {run.completion.missingDocumentIds.length?<p className="muted small">待完整处理：{run.completion.missingDocumentIds.map(id=>documents.get(id)?.name||id).join('、')}</p>:null}
      {guided&&!researchExperts&&!run.archived&&!run.autoCodingTaskId&&run.stage!=='ready'?<section className="workflow-report-section">
        <p>复制后粘贴到左侧对话并按回车。编码送到右侧「待确认」，选中的资料可能由 DSH 模型提供方处理。</p>
        <button className="button primary" disabled={busy} onClick={copyCodingPrompt}>复制编码提示词</button>
        {copiedPrompt?<textarea aria-label="编码提示词" rows={7} readOnly value={copiedPrompt} onFocus={event=>event.currentTarget.select()}/>:null}
      </section>:null}
      {(!guided||researchExperts)&&!run.archived&&!run.autoCodingTaskId&&run.stage!=='ready'&&['content-analysis','framework','thematic-reflexive'].includes(run.protocol.method)?
        <AutoCodebookPanel key={run.id+':'+(run.codebookDraftSession??'initial')} state={state} run={run} capabilities={autoCapabilities}
          copySources={items.filter(item=>item.id!==run.id&&item.isolatedCodebook&&item.codebookApproved)}
          guided={guided} onStartBatch={(reviewId,approvedRevision)=>runAutoAction('start',{reviewId},
            {revision:approvedRevision??run.revision,skipPrompt:guided&&approvedRevision!==undefined})}
          onRefresh={onRefresh} onChanged={()=>setReload(count=>count+1)} onToast={onToast} onLocate={onLocate}
          onDirtyChange={setAutoDirty} onBusyChange={setAutoCodebookBusy} onPreviewChange={setAutoPreview} visible={visible} onBackground={onClose} onGenerationChange={onGenerationChange}/>:null}
      {!run.archived&&run.autoCodingTaskId&&(!guided||researchExperts&&!ready)?<LinkedAutoCodingStatus run={run} guided={guided}
        projectId={state.project.id} onInspect={()=>{onClose();onOpenCodingReview?.(run.id,true)}} scenes={state.scenes} key={run.id+':'+run.autoCodingTaskId}
        taskId={run.autoCodingTaskId} runId={run.id} revision={run.revision} method={run.protocol.method} runStage={run.stage}
        capabilities={autoCapabilities} codes={(taskState.codebookReview?.items??[]).flatMap(item=>{
          const code=taskState.codes.find(entry=>entry.id===item.codeId);
          return code?[code]:[];
        })} suggestions={taskState.suggestions} busy={busy} onAction={runAutoAction} onOpenReport={()=>setEditing({...run,openAI:true})} documents={documents} onLocate={onLocate}/>:null}
      {!guided&&run.isolatedCodebook&&layer?.id===run.id?<ResearchCodingLayer key={run.id} run={run} layer={layer}
        documents={documents} projectCodings={state.codings} onChanged={async()=>{await onRefresh();setReload(count=>count+1);}}/>:null}
      {report.overview?<section className="workflow-report-section"><h3>分析概述</h3><p>{report.overview}</p></section>:null}
      {report.methodDescription?<details className="workflow-report-section"><summary>实际分析方法与过程</summary><p>{report.methodDescription}</p></details>:null}
      {report.findings.length?<section className="workflow-report-section"><h3>编码收获</h3>{report.findings.map(item=><article className="workflow-finding" key={item.id}><h4>{item.title}</h4><p>{item.interpretation}</p>{item.limitations?<p className="muted small">解释边界：{item.limitations}</p>:null}<ResearchEvidence items={item.evidence} sectionId={item.id} {...evidenceProps}/><ResearchEvidence items={item.counterEvidence} sectionId={item.id} label="反例与差异证据" {...evidenceProps}/></article>)}</section>:null}
      {report.unresolved.length?<section className="workflow-report-section"><h3>未决问题</h3>{report.unresolved.map(item=><article className="workflow-finding" key={item.id}><h4>{item.question}</h4><p>{item.reason}</p><p className="muted small">后续动作：{item.nextAction}</p><ResearchEvidence items={item.evidence} sectionId={item.id} label="相关原文" {...evidenceProps}/></article>)}</section>:null}
      {report.sceneComparisonIds?.length?<section className="workflow-report-section"><h3>访谈与现场记录对读</h3>
        {report.sceneComparisonIds.map(id=>{
          const item=state.sceneComparisons?.find(item=>item.id===id);
          return item?<SceneComparisonCard key={id} item={item} state={state}
            onLocate={anchor=>evidenceProps.onLocate(anchor.documentId,anchor.start,anchor.end,anchor.sha256)}/>
            :<p key={id} className="analysis-warning">此对读已移除。请编辑报告后重新复核。</p>;
        })}
      </section>:null}
      {report.qualityNotes.length?<details className="workflow-report-section"><summary>质量检查记录 · {report.qualityNotes.length} 项</summary><ul>{report.qualityNotes.map((note,index)=><li key={index}>{note}</li>)}</ul></details>:null}
      {report.reflections?<details className="workflow-report-section"><summary>研究反思</summary><p>{report.reflections}</p></details>:null}
      {!ready?<p className="notice">完成资料阅读、证据复核及报告编辑后即可标记为可导出。</p>:null}
      <div className="research-actions">
        {guided&&run.autoCodingTaskId&&!run.archived&&!ready?<button className="button primary" disabled={busy||Boolean(missingSources.length)} onClick={enterReport}>{autoBusy?'正在准备 AI 分析…':'编码完成，进入报告'}</button>:null}
        {(!guided||!run.isolatedCodebook||ready||run.archived||run.memoStatus==='approved')?<button className="button" disabled={busy||run.archived||Boolean(missingSources.length)} onClick={()=>setEditing(run)}>编辑研究报告</button>:null}
      </div>
      {ready?<div className="report-export-options">
        <p className="muted small">读者复核包包含 Word 与报告所引的逐字证据。完整研究包含整个 .cytis 项目、原始资料和分析附件。共享前请检查引文及资料名称。</p>
        <div className="toolkit-location">
          <label>保存位置
            <input type="text" value={outputDirectory} disabled={exporting} autoComplete="off" spellCheck={false}
              placeholder="默认导出目录，或粘贴文件夹的绝对路径" onChange={event=>setDirectory(event.target.value)}/>
          </label>
          <button type="button" className="button" disabled={exporting} onClick={chooseDirectory}>选择文件夹…</button>
          {outputDirectory?<button type="button" className="text-button" disabled={exporting} onClick={()=>setDirectory('')}>恢复默认</button>:null}
        </div>
        <p className="muted small">两种研究包都会在所选位置新建独立文件夹。桌面交付和 ZIP 下载另行保存。</p>
        <div className="research-actions">
          {guided&&run.protocol.desktopDelivery?<button className="button" disabled={exporting} onClick={()=>deliver(run)}>交付到桌面</button>:null}
          <button className="button primary" disabled={exporting} onClick={()=>exportRun('reader')}>导出读者复核包</button>
          <button className="button" disabled={exporting} onClick={()=>{
            if(window.confirm('完整研究包包含整个 .cytis 项目、未选入本次研究的资料和原始文件。确认导出到'+(outputDirectory||'默认导出目录')+'？')) exportRun('research');
          }}>导出完整研究包</button>
          {exporting?<span role="status" className="muted small">正在生成并校验文件…</span>:null}
        </div>
        <ResearchZipExport key={run.id+':'+run.revision} run={run} disabled={busy} onBusy={setExporting}/>
      </div>:null}
    </>:null}
    {exported?<section className="workflow-export" role="status"><h3>{exported.packageScope==='reader'?'读者复核包已保存':'完整研究包已保存'}</h3><p className="muted small">项目版本 {exported.revision} · 本目录的文件来自同一次快照。</p><p className="export-path">{exported.path}</p><ul>{(exported.files??[]).map((file,index)=><li key={file.path||index}>{file.name||file.path} <span className="muted small">{((file.bytes??0)/1024).toFixed(1)} KiB</span></li>)}</ul><div className="research-actions">{window.webkit?.messageHandlers?.revealExport?<button className="button" onClick={()=>revealExport(exported.path)}>在 Finder 中显示</button>:null}<button className="button" onClick={async()=>{try{await copyText(exported.path);onToast('已复制工具包路径')}catch(error){setError(errorMessage(error))}}}>复制文件夹路径</button></div></section>:null}
    </>:null}
    </main></div></div><footer><button className="button" disabled={closeBlocked} onClick={close}>关闭</button></footer></section></div>;
}
