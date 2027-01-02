import {UsageEstimate,PlannedUsage} from './UsageEstimate.jsx';
import {generatedCodebookStructureIssues} from '../shared/codebook-structure.mjs';
import {RESEARCH_MS} from '../shared/dsh-policy.mjs';
import React,{useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {request} from './api.js';
import {CodebookDraft} from './CodebookDraft.jsx';
import {
  AUTO_CODEBOOK_STAGE_LABELS,canUseExistingCodes,codingNoun,createAutoCodebookClient,describeAutoCodebookError,
  gapsOfDraft,itemDepth,methodLabel,nextRequestId,normalizeItems,normalizeStatus,orderedItems,previewSourceName,
  readCodebookReturnMarker,rememberCodebookReturn,clearCodebookReturnMarker,reviewFromStatus,sourceChars,totalPreviewChars,
  validateDraftItems,validatePreview,descendantKeys,
} from './auto-codebook-model.mjs';
import './AutoCodebook.css';

const EMPTY_STATUS={stage:'missing',source:null,draft:null,preview:null,reviewId:null,blockingReason:'',projectRevision:null,allowedActions:[]};
const STAGE_TONE={'scope-blocked':'rejected',missing:'',running:'pending',draft:'pending',pending:'pending',approved:'approved',rejected:'rejected',stale:'rejected',reconcile:'rejected',legacy:'rejected'};
const MAX_ACTION_WAIT=660000;

function newItemKey(){return `new-${Date.now().toString(36)}-${Math.random().toString(36).slice(2,7)}`}
function serializeItems(items){return items.map(item=>({key:item.key,parentKey:item.parentKey??null,name:item.name,definition:item.definition,inclusion:item.inclusion,exclusion:item.exclusion,...(item.existingCodeId?{existingCodeId:item.existingCodeId}:{}),examples:item.examples}))}
function itemLabel(item){return String(item?.name??'').trim()||'未命名编码'}
function draftGapList(draft){return gapsOfDraft(draft)}
function statusNote(status){
  if(status.blockingReason)return status.blockingReason;
  if(status.stage==='running')return '服务端正在处理上次请求；研究工具包关闭后仍会在后台继续。';
  if(status.stage==='reconcile')return '上次请求的结果尚未对账。先刷新状态，系统不会自动重发。';
  return '';
}
function withTimeout(task,ms=MAX_ACTION_WAIT){
  const controller=new AbortController();
  let timer;
  const renew=()=>{clearTimeout(timer);timer=setTimeout(()=>controller.abort(),ms);};
  renew();
  return Promise.resolve(task(controller.signal,renew)).finally(()=>clearTimeout(timer));
}

function PreviewDialog({preview,documents,run,targetDepth,busy,progress,onConfirm,onCancel,onStop,onBackground,error}){
  const ref=useRef(null);
  const busyRef=useRef(busy);
  const cancelRef=useRef(onCancel);
  const backgroundRef=useRef(onBackground);
  backgroundRef.current=onBackground;
  busyRef.current=busy;
  cancelRef.current=onCancel;
  useEffect(()=>{
    const previous=document.activeElement;
    const dialog=ref.current;
    const focusables=()=>[...(dialog?.querySelectorAll('button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[href]')??[])];
    focusables()[0]?.focus();
    const onKey=event=>{
      if(event.key==='Escape'){
        event.preventDefault();event.stopPropagation();
        if(!busyRef.current)cancelRef.current();
        else backgroundRef.current?.();
        return;
      }
      if(event.key!=='Tab')return;
      const list=focusables();
      if(!list.length)return;
      const first=list[0],last=list[list.length-1];
      if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus();}
      else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus();}
    };
    document.addEventListener('keydown',onKey,true);
    return()=>{document.removeEventListener('keydown',onKey,true);try{previous?.focus?.()}catch{}};
  },[]);
  const total=totalPreviewChars(preview);
  const method=methodLabel(run.protocol.method);
  return <div className="auto-codebook-preview-backdrop" onMouseDown={event=>{if(event.target===event.currentTarget&&!busy)onCancel()}}>
    <section ref={ref} className="auto-codebook-preview" role="dialog" aria-modal="true" aria-labelledby="auto-codebook-preview-title">
      <header><div><p className="eyebrow">发送前确认</p><h3 id="auto-codebook-preview-title">{preview.adaptiveDepth?'码本草案将使用的资料':'码本草案将使用的样本'}</h3></div><button type="button" className="icon-button" aria-label={onBackground?"返回操作面板":"关闭样本范围预览"} disabled={busy&&!onBackground} onClick={onBackground??onCancel}>×</button></header>
      <p>{method}。{preview.readingReady?'将使用已保存的阅读摘要和引文，直接重试码本综合。':preview.readingPartial?'将从上次中断处继续通读，已保存的段落无需重读。':preview.adaptiveDepth?'本次会通读下列资料的分析范围。':'本次只从下列资料抽取样本。'}{run.protocol.assistant==='literature'?'已识别的参考文献表和附录会排除在编码范围外。':null}草案生成后，仍要先由研究者人工批准，才会创建编码。</p>
      <dl className="auto-codebook-preview-meta">
        <div><dt>研究方法</dt><dd>{method} · 目标 {targetDepth} 级</dd></div>
        <div><dt>发送目的地</dt><dd>{preview?.destination||'DSH 当前模型（由 DSH 设置决定）'}</dd></div>
        <div><dt>范围合计</dt><dd>{preview.sources.length} 份资料 · {preview.readingReady?'复用已读结果':total.toLocaleString()+' 个字符'}</dd></div>
      </dl>
      <UsageEstimate value={preview.estimate}/>
      <ul className="auto-codebook-preview-sources">
        {preview.sources.map(source=><li key={`${source.documentId}:${source.start}:${source.end}`}><strong>{previewSourceName(source,documents)}</strong><span>{sourceChars(source).toLocaleString()} 个字符</span><small>{source.sha256?`版本 ${source.sha256.slice(0,12)}…`:'版本未提供'}</small></li>)}
      </ul>
      {busy?<div className="auto-codebook-progress" role="status">
        <span>{progress?.label??'正在拟定编码主题'}{progress?.total>0?` · 已读 ${progress.completed} / ${progress.total} 份`:''}</span>
        <progress aria-label="码本草案生成进度" max={progress?.total||undefined} value={progress?.total?progress.completed:undefined}/>
      </div>:null}
      {error?<p className="analysis-error" role="alert">{error}</p>:null}
      <div className="research-actions">{onBackground?<button type="button" className="button" onClick={onBackground}>返回操作面板</button>:<button type="button" className="button" disabled={busy} onClick={onCancel}>取消，不发送</button>}{busy&&onStop?<button type="button" className="button" onClick={onStop}>暂停生成</button>:null}<button type="button" className="button primary" disabled={busy} onClick={onConfirm}>{busy?'正在生成…':preview.readingReady?'确认并重试综合':'确认并生成草案'}</button></div>
    </section>
  </div>;
}

function DraftEditor({items,setItems,status,busy,onLocate,onSave,onSubmit,onRefresh,onDirtyChange,state,run,error,notice}){
  const [selectedKey,setSelectedKey]=useState('');
  const [localError,setLocalError]=useState('');
  const targetDepth=status.draft?.targetDepth??2;
  const validation=useMemo(()=>validateDraftItems(items,{targetDepth}),[items,targetDepth]);
  const ordered=useMemo(()=>orderedItems(items),[items]);
  const structureIssues=status.source==='generated'?generatedCodebookStructureIssues(items,status.adaptiveDepth?undefined:targetDepth,status.adaptiveDepth?1:undefined):[];
  const actualDepth=Math.max(0,...items.map(item=>itemDepth(items,item.key)));
  const containerRef=useRef(null);
  const dirty=useMemo(()=>JSON.stringify(items)!==JSON.stringify(normalizeItems(status.draft?.items)),[items,status.draft]);
  useEffect(()=>{onDirtyChange?.(dirty)},[dirty,onDirtyChange]);
  const update=(key,patch)=>setItems(previous=>previous.map(item=>item.key===key?{...item,...patch}:item));
  const addRoot=()=>{const key=newItemKey();setItems(previous=>[...previous,{key,parentKey:null,name:'',definition:'',inclusion:'',exclusion:'',examples:[]}]);setSelectedKey(key)};
  const addChild=parentKey=>{const key=newItemKey();setItems(previous=>[...previous,{key,parentKey,name:'',definition:'',inclusion:'',exclusion:'',examples:[]}]);setSelectedKey(key)};
  const remove=key=>{
    const item=items.find(entry=>entry.key===key);
    if(!item||item.existingCodeId)return;
    const descendants=descendantKeys(items,key);
    if(descendants.size&&!window.confirm(`删除「${itemLabel(item)}」会同时删除 ${descendants.size} 个下级编码。继续吗？`))return;
    setItems(previous=>previous.filter(entry=>entry.key!==key&&!descendants.has(entry.key)));
  };
  const locate=(item,example)=>{
    if(!onLocate)return;
    rememberCodebookReturn({projectId:state.project.id,runId:run.id,itemKey:item.key,kind:example.kind,quote:example.quote,at:Date.now()});
    onLocate(example.documentId,example.start,example.end,example.sha256);
  };
  const beforeSave=()=>{
    setLocalError('');
    if(!validation.ok){setLocalError(validation.errors.join('；'));return false}
    return true;
  };
  return <div className="auto-codebook-draft" ref={containerRef} data-unsaved-project-form={dirty?'true':undefined}>
    <div className="auto-codebook-draft-head"><div><p className="eyebrow">草案 {status.draft?.revision??''}</p><h4>编辑码本，再提交人工审核</h4></div><span className={`auto-codebook-badge ${STAGE_TONE[status.stage]||''}`}>{dirty?'有未保存修改':'已同步'}</span></div>
    {status.derivedFrom?<p className="muted small">从另一任务的已批准码本复制 · 来源版本 {status.derivedFrom.versionId.slice(0,8)}</p>:null}
    <p className="muted small">提交后请在「待确认」中审核码本。批准后才会正式编码。</p>
    {status.pilot?<details className={'study-quality'+(status.pilot.issues.length?' has-notes':'')}>
      <summary>初稿试编码 <span>{status.pilot.count} 份资料 · {status.pilot.issues.length} 项提示</span></summary>
      <p>试编码只用于检查初稿，不计入正式编码或报告。编辑后请重新核对适用范围。</p>
      {status.pilot.sources?.length?<p>抽查范围 · {status.pilot.sources.join('、')}</p>:null}
      {status.pilot.issues.length?<ul>{status.pilot.issues.map((item,i)=><li key={i}>{item}</li>)}</ul>:null}
    </details>:null}
    {draftGapList(status.draft).length?<div className="notice"><strong>草案缺口</strong><ul>{draftGapList(status.draft).map((gap,index)=><li key={index}>{gap}</li>)}</ul></div>:null}
    {status.blockingReason?<p className="analysis-warning">{status.blockingReason}</p>:null}
    {error?<p className="analysis-error" role="alert">{error}</p>:null}
    {notice?<p className="notice" role="status">{notice}</p>:null}
    {localError||!validation.ok?<p className="analysis-error" role="alert" aria-live="polite">{localError||validation.errors.join('；')}</p>:null}
    {validation.warnings.length?<p className="analysis-warning">{validation.warnings.join('；')}</p>:null}
    <div className="auto-codebook-tree">
      {ordered.map(item=>{
        const depth=itemDepth(items,item.key);
        const existing=Boolean(item.existingCodeId);
        const descendants=descendantKeys(items,item.key);
        const parentOptions=items.filter(candidate=>candidate.key!==item.key&&!descendants.has(candidate.key));
        return <section className={`auto-codebook-item auto-codebook-depth-${Math.min(depth,3)} ${selectedKey===item.key?'selected':''}`} key={item.key} data-auto-item={item.key} onClick={()=>setSelectedKey(item.key)}>
          <div className="auto-codebook-item-head">
            <strong>{itemLabel(item)}</strong>
            <span className="muted small">第 {depth} 级</span>
            {existing?<span className="auto-codebook-reuse">复用现有编码</span>:null}
            <div className="auto-codebook-item-actions">
              {!existing&&depth<targetDepth?<button type="button" className="text-button" onClick={()=>addChild(item.key)}>加下级</button>:null}
              {!existing?<button type="button" className="text-button danger-text" onClick={()=>remove(item.key)}>删除</button>:null}
            </div>
          </div>
          <div className="auto-codebook-fields">
            <label>代码名<input aria-label={`代码名 ${itemLabel(item)}`} value={item.name} maxLength={200} disabled={existing||Boolean(busy)} onChange={event=>update(item.key,{name:event.target.value})}/></label>
            <label>上级<select aria-label={`上级 ${itemLabel(item)}`} value={item.parentKey??''} disabled={existing||Boolean(busy)} onChange={event=>update(item.key,{parentKey:event.target.value||null})}><option value="">无（一级）</option>{parentOptions.map(candidate=><option key={candidate.key} value={candidate.key}>{'　'.repeat(Math.max(0,itemDepth(items,candidate.key)-1))}{itemLabel(candidate)}</option>)}</select></label>
            <label className="auto-codebook-wide">定义<textarea rows={2} aria-label={`定义 ${itemLabel(item)}`} value={item.definition} disabled={existing||Boolean(busy)} onChange={event=>update(item.key,{definition:event.target.value})}/></label>
            <label>纳入规则<textarea rows={2} aria-label={`纳入规则 ${itemLabel(item)}`} value={item.inclusion} disabled={existing||Boolean(busy)} onChange={event=>update(item.key,{inclusion:event.target.value})}/></label>
            <label>排除规则<textarea rows={2} aria-label={`排除规则 ${itemLabel(item)}`} value={item.exclusion} disabled={existing||Boolean(busy)} onChange={event=>update(item.key,{exclusion:event.target.value})}/></label>
          </div>
          <div className="auto-codebook-examples">
            <h5>典型与边界引文</h5>
            {item.examples?.length?item.examples.map((example,index)=><blockquote className="auto-codebook-example" key={`${example.documentId}:${example.start}:${example.end}:${index}`}>
              <span className="auto-codebook-example-kind">{example.kind==='boundary'?'边界':'典型'}</span>
              <p>{example.quote}</p>
              <button type="button" className="text-button" disabled={Boolean(busy)||!onLocate} onClick={()=>locate(item,example)}>在原文中核对</button>
              {!existing&&run.protocol.assistant==='literature'?<button type="button" className="text-button" disabled={Boolean(busy)}
                onClick={()=>update(item.key,{examples:item.examples.filter((_,position)=>position!==index)})}>移除引文</button>:null}
            </blockquote>):<p className="muted small">还没有典型或边界引文。可在具体编码阶段核对证据；不要把示例直接当作正式证据。</p>}
          </div>
        </section>;
      })}
    </div>
    <div className="auto-codebook-add"><button type="button" className="button" disabled={Boolean(busy)||ordered.filter(item=>!item.parentKey).length>=8} onClick={addRoot}>新增一级编码</button><span className="muted small">目标 {targetDepth} 级，当前 {actualDepth} 级。</span></div>
    <div className="research-actions">
      <button type="button" className="button" disabled={Boolean(busy)} onClick={onRefresh}>刷新状态</button>
      <button type="button" className="button" disabled={Boolean(busy)} onClick={()=>{if(beforeSave())onSave()}}>保存草稿</button>
      <button type="button" className="button primary" disabled={Boolean(busy)||!validation.ok||actualDepth<targetDepth||Boolean(structureIssues.length)} onClick={()=>{if(beforeSave())onSubmit()}}>{dirty?'保存并提交人工审核':'提交人工审核'}</button>
    </div>
    {structureIssues.map(issue=><p className="analysis-warning" key={issue}>{issue}</p>)}
    {actualDepth<targetDepth?<p className="analysis-warning">请添加有原文依据的下级编码，达到目标层级后再提交。</p>:null}
    {dirty?<p className="muted small">修改过的定义需要重新核对。提交后将锁定编辑，等待人工批准。</p>:null}
  </div>;
}

export function AutoCodebookPanel({guided=false,state,run,capabilities={batch:false},onStartBatch,onRefresh,onChanged,onToast,onLocate,onDirtyChange,onBusyChange,onPreviewChange,onGenerationChange,onBackground,visible=true,copySources=[]}){
  const [status,setStatus]=useState(null);
  const [items,setItems]=useState([]);
  const [baseline,setBaseline]=useState('');
  const [loading,setLoading]=useState(true);
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [busy,setBusy]=useState('');
  const [previewBusy,setPreviewBusy]=useState(false);
  const [preview,setPreview]=useState(null);
  const [previewOpen,setPreviewOpen]=useState(false);
  const [generationProgress,setGenerationProgress]=useState(null);
  const [targetDepth,setTargetDepth]=useState(2);
  const adaptiveDepth=guided&&Boolean(run.protocol.assistant);
  const generation=useRef(null);
  useEffect(()=>()=>generation.current?.abort(),[]);
  const [starting,setStarting]=useState(false);
  const [lastRequestId,setLastRequestId]=useState('');
  const sectionRef=useRef(null);
  const previewTriggerRef=useRef(null);
  const busyRef=useRef(false);
  const seqRef=useRef(0);
  const previousStage=useRef('');
  const markerHandled=useRef(false);
  const client=useMemo(()=>createAutoCodebookClient({request,runId:run.id}),[run.id]);
  const dirty=useMemo(()=>status?.stage==='draft'&&JSON.stringify(items)!==baseline,[status?.stage,items,baseline]);
  const dirtyRef=useRef(false);
  dirtyRef.current=dirty;
  const expectedRevision=status?.projectRevision??state.project.revision;
  const validation=useMemo(()=>validateDraftItems(items,{targetDepth:status?.draft?.targetDepth??targetDepth}),[items,status?.draft?.targetDepth,targetDepth]);

  const applyStatus=useCallback(next=>{
    setStatus(next);
    if(next.stage==='draft'){
      const normalized=normalizeItems(next.draft?.items);
      setItems(normalized);
      setBaseline(JSON.stringify(normalized));
      setTargetDepth(next.draft?.targetDepth??2);
    }
  },[]);

  const load=useCallback(async({quiet=false,force=false}={})=>{
    if(dirtyRef.current&&!force)return;
    const seq=++seqRef.current;
    if(!quiet){setLoading(true);setError('');}
    try {
      const next=normalizeStatus(await client.load());
      if(seq!==seqRef.current)return;
      if(next.stage==='draft'&&dirtyRef.current&&!force)return;
      applyStatus(next);
    } catch(cause) {
      if(seq!==seqRef.current)return;
      if(describeAutoCodebookError(cause).legacy){setStatus({...EMPTY_STATUS,stage:'legacy'});}
      else setError(describeAutoCodebookError(cause).message);
    } finally {
      if(seq===seqRef.current)setLoading(false);
    }
  },[applyStatus,client]);

  useEffect(()=>{markerHandled.current=false;load();return()=>{seqRef.current+=1}},[load]);

  useEffect(()=>{
    if(status?.stage!=='running' && !(guided&&['missing','rejected','stale'].includes(status?.stage)))return;
    const timer=setInterval(()=>load({quiet:true}),2000);
    return()=>clearInterval(timer);
  },[guided,status?.stage,load]);

  useEffect(()=>{
    onDirtyChange?.(dirty);
  },[dirty,onDirtyChange]);
  useEffect(()=>{
    onBusyChange?.(Boolean(busy||previewBusy||starting));
  },[busy,previewBusy,starting,onBusyChange]);
  useEffect(()=>{onPreviewChange?.(previewOpen)},[previewOpen,onPreviewChange]);
  useEffect(()=>()=>{onDirtyChange?.(false);onBusyChange?.(false);onPreviewChange?.(false)},[]);

  useEffect(()=>{
    if(!status||previousStage.current===status.stage)return;
    previousStage.current=status.stage;
    if(previewOpen)return;
    const target=sectionRef.current?.querySelector('[data-auto-primary]')||sectionRef.current?.querySelector('[data-auto-heading]');
    try{target?.focus?.()}catch{}
  },[status?.stage,previewOpen]);

  useEffect(()=>{
    if(markerHandled.current||status?.stage!=='draft'||!items.length)return;
    const marker=readCodebookReturnMarker(state.project.id);
    if(!marker||marker.runId!==run.id)return;
    markerHandled.current=true;
    clearCodebookReturnMarker();
    const item=sectionRef.current?.querySelector(`[data-auto-item="${marker.itemKey}"]`);
    item?.scrollIntoView?.({block:'center'});
    const target=item?.querySelector('button');
    try{target?.focus?.()}catch{}
    onToast?.('已回到码本草案的引文位置');
  },[status?.stage,items.length,run.id,state.project.id,onToast]);

  const perform=useCallback(async(name,task)=>{
    if(busyRef.current)return null;
    busyRef.current=true;
    setBusy(name);setError('');setNotice('');
    try {return await task();}
    catch(cause){
      const info=describeAutoCodebookError(cause);
      if(info.legacy)setStatus({...EMPTY_STATUS,stage:'legacy'});
      else {setError(info.message);if(info.reconcile){setStatus(previous=>previous?{...previous,stage:'reconcile'}:previous);await load({quiet:true,force:true}).catch(()=>{});}}
      return null;
    } finally {busyRef.current=false;setBusy('');}
  },[load]);

  const openPreview=()=>perform('preview',async()=>{
    previewTriggerRef.current=document.activeElement;
    setPreviewBusy(true);
    try {
      const next=await withTimeout(signal=>client.preview({expectedRevision,targetDepth,adaptiveDepth,signal}));
      const candidate=next?.preview??next;
      const problem=validatePreview(candidate);
      if(problem)throw new Error(problem);
      setPreview(candidate);setPreviewOpen(true);
    } finally {setPreviewBusy(false)}
  });

  const closePreview=()=>{
    if(busy||previewBusy)return;
    setPreviewOpen(false);setPreview(null);
    const trigger=previewTriggerRef.current;
    setTimeout(()=>{try{trigger?.focus?.()}catch{}},0);
  };

  const generate=()=>perform('generate',async()=>{
    if(!preview?.id)return;
    const requestId=nextRequestId();setLastRequestId(requestId);
    const controller=new AbortController();
    generation.current=controller;
    onGenerationChange?.(true);
    const publishProgress=(progress,active)=>{
      if(guided&&window.parent!==window){
        window.parent.postMessage({type:'cytisus:codebook-progress',projectId:state.project.id,runId:run.id,
          role:run.protocol.assistant,progress,active},'*');
      }
    };
    const updateProgress=progress=>{
      setGenerationProgress(progress);
      publishProgress(progress,true);
    };
    updateProgress({label:'正在拟定编码主题'});
    try {
      const next=await withTimeout((signal,renew)=>client.generate({expectedRevision,previewId:preview.id,
        targetDepth:preview.targetDepth??targetDepth,adaptiveDepth:preview.adaptiveDepth,resumeReading:preview.readingReady||Boolean(preview.readingPartial),cloudConsent:'v110-hosted-batch',
        requestId,signal:AbortSignal.any([signal,controller.signal]),onProgress:progress=>{renew();updateProgress(progress);}}),RESEARCH_MS+60_000);
      applyStatus(normalizeStatus(next));
      setPreviewOpen(false);setPreview(null);
      setNotice('码本草案已生成。请核对并提交人工审核。');
      publishProgress({label:'码本草案已生成，请在「研究」中核对。'},false);
      onChanged?.();
    } catch(error) {
      publishProgress({label:controller.signal.aborted?'已暂停码本草案生成。':'码本草案生成未完成，请在「研究」中查看。'},false);
      setPreviewOpen(false);setPreview(null);
      if(!controller.signal.aborted){
        await load({quiet:true,force:true});
        throw error;
      }
      setError('已暂停生成。请重新确认后重试。');
    } finally {generation.current=null;setGenerationProgress(null);onGenerationChange?.(false);}
  });

  const [copySource,setCopySource]=useState('');
  const fromExisting=(origin)=>perform('existing',async()=>{
    const next=await withTimeout(signal=>client.fromExisting({expectedRevision,sourceRunId:origin==='project'?undefined:copySource||undefined,requestId:nextRequestId(),signal}));
    applyStatus(normalizeStatus(next));
    setNotice('已按现有编码起草。草案不会修改既有编码；仍需人工批准。');
    onChanged?.();
  });

  const saveDraft=()=>perform('save',()=>persistDraft(false));
  const submitDraft=()=>perform('submit',()=>persistDraft(true));
  async function persistDraft(submit) {
    const check=validateDraftItems(items,{targetDepth:status?.draft?.targetDepth??targetDepth});
    if(!check.ok)throw new Error(check.errors.join('；'));
    let draftRevision=status?.draft?.revision;
    if(!submit||dirty){
      const saved=normalizeStatus(await withTimeout(signal=>client.saveDraft({expectedRevision,draftRevision,items:serializeItems(items),requestId:nextRequestId(),signal})));
      applyStatus(saved);
      if(!submit||saved.stage!=='draft'){
        if(saved.stage==='draft')setNotice('码本草稿已保存。');
        return;
      }
      draftRevision=saved.draft.revision;
    }
    const next=await withTimeout(signal=>client.submit({expectedRevision,draftRevision,requestId:nextRequestId(),signal}));
    applyStatus(normalizeStatus(next));
    await onRefresh?.();
    setNotice('已提交人工审核。批准前不会创建编码，也不会开始批量编码。');
    onChanged?.();
  }

  const resolveReview=async(action,payload,message,revision)=>{
    if(busyRef.current)return;
    busyRef.current=true;
    setBusy('approve');setError('');setNotice('');
    try {
      if (run.isolatedCodebook) {
        const result=await client.resolve({reviewId:payload.id,keep:payload.keep,expectedRevision:revision});
        if(guided&&payload.keep.length&&result.stage==='approved') await onStartBatch?.(result.reviewId,result.projectRevision);
      }
      else await request('/api/action',{method:'POST',body:JSON.stringify({action,payload,expectedRevision:revision,requestId:nextRequestId()})});
      await onRefresh?.();
      await load({quiet:true,force:true});
      onChanged?.();
      onToast?.(message);
    } catch(cause) {
      const info=describeAutoCodebookError(cause);
      setError(info.message);
      if(info.reconcile)await load({quiet:true,force:true}).catch(()=>{});
    } finally {busyRef.current=false;setBusy('')}
  };

  const startBatch=async()=>{
    if(!status?.reviewId||starting||busyRef.current)return;
    busyRef.current=true;
    setStarting(true);
    try {await onStartBatch?.(status.reviewId)} finally {busyRef.current=false;setStarting(false)}
  };

  const refresh=()=>{
    if(dirty&&!window.confirm('刷新会丢弃码本草案里尚未保存的修改。继续吗？'))return;
    load({force:true});
  };

  const renderStage=()=>{
    if(status.stage==='scope-blocked')return <div className="codebook-scope">
      <div className="codebook-scope-layers">
        <div><span>当前研究任务</span><strong>{run.title}</strong></div>
        <div><span>现有码本归属</span><strong>{status.scopeOwner??'项目历史码本'}</strong>
          <small>{status.scopeReviewStatus?(status.scopeReviewStatus==='pending'?'待批准':'已批准')+' · '+status.scopeCodeCount+' 个编码':'已有自动编码记录'}</small></div>
      </div>
      <p>请新建单独项目并导入所需原文，再为此任务生成码本。现有码本及编码保留在原项目。</p>
    </div>;
    if(status.stage==='legacy'){
      const approved=state.codebookReview?.status==='approved';
      return <div className="auto-codebook-empty"><h4>当前构建尚未提供应用内码本起草</h4><p>研究工具包仍可查看任务和报告。若项目已有批准码本，可继续使用旧的批量入口；要先从零起草，请等后端升级到本版接口。</p>{approved&&capabilities.batch?<button type="button" className="button primary" data-auto-primary onClick={()=>onStartBatch?.(state.codebookReview.id)}>用已批准码本开始自动编码</button>:<p className="muted small">当前没有可用的已批准码本。</p>}</div>;
    }
    if(status.stage==='missing'||status.stage==='rejected'||status.stage==='stale'){
      const rejected=status.stage==='rejected', stale=status.stage==='stale';
      const canRetrySynthesis=adaptiveDepth&&status.readingReady;
      return <div className="auto-codebook-empty">
        <h4>{stale?'草案已过期，需要重新生成':rejected?'上一版草案已退回':canRetrySynthesis?'已完成资料阅读':'从零生成码本草案'}</h4>
        <p>{stale?'项目、资料或编码已变化，旧草案不能继续提交。重新生成前会再次显示模型使用的样本范围。':rejected?'研究者退回了上一版。修改研究问题或层级后重新生成，不会自动循环。':canRetrySynthesis?'可以在 DSH 调整模型或推理档后，只重试最后的码本综合。':'本次不读取项目里的既有编码，只使用本任务选中的资料。先预览发送范围，再生成草案；研究者批准前不会创建编码。'}</p>
        {status.blockingReason?<p className="analysis-warning">{status.blockingReason}</p>:null}
        <label className="auto-codebook-depth">目标层级<select value={targetDepth} disabled={Boolean(busy)} onChange={event=>setTargetDepth(Number(event.target.value))}><option value={1}>一级</option><option value={2}>二级（默认）</option>{(adaptiveDepth?[3]:[3,4,5,6]).map(level=><option key={level} value={level}>{level} 级</option>)}</select></label>
        <p className="muted small">研究方法：{methodLabel(run.protocol.method)}。{run.protocol.method==='thematic-reflexive'?'本方法生成的编码按「暂定工作编码」处理，最终命名由研究者确认。':`本次草案会使用${codingNoun(run.protocol.method)}的标准结构。`}</p>
        {!capabilities.batch?<p className="analysis-warning">当前构建还没有批量编码能力；可以起草并批准码本，批量启动入口需等后端接续。</p>:null}
        <p className="muted small">{adaptiveDepth?'系统会根据已选资料决定实际层级。':'自动生成的码本至少有 3 个一级维度。选择二级或以上时，每个维度至少需要一个二级编码。'}</p>
        <div className="research-actions"><button type="button" className="button primary" data-auto-primary disabled={Boolean(busy)||previewBusy||!status.allowedActions.includes('generate')} onClick={openPreview}>{canRetrySynthesis?'只重试码本综合':adaptiveDepth&&status.readingPartial?'继续通读并生成草案':adaptiveDepth?'生成码本草案':'预览样本范围并生成草案'}</button>{canUseExistingCodes(state)?<button type="button" className="button" disabled={Boolean(busy)} onClick={()=>{setCopySource('');fromExisting('project')}}>用现有编码起草</button>:null}</div>
        {run.isolatedCodebook&&copySources.length?<div className="research-actions">
          <label className="auto-codebook-depth">已有任务码本<select value={copySource} onChange={event=>setCopySource(event.target.value)} disabled={Boolean(busy)}>
            <option value="">请选择来源</option>{copySources.map(item=><option key={item.id} value={item.id}>{item.title}</option>)}
          </select></label>
          <button type="button" className="button" disabled={!copySource||Boolean(busy)} onClick={fromExisting}>复制为独立草案</button>
        </div>:null}
        {canUseExistingCodes(state)?<p className="muted small">已有 {state.codes.length} 个手工编码。只有选择「用现有编码起草」才会复用它们；默认从零。</p>:<p className="muted small">项目里还没有编码；可按研究设计调整码本层级。</p>}
      </div>;
    }
    if(status.stage==='running')return <div className="auto-codebook-running"><p className="eyebrow">生成中</p><h4>正在生成码本草案</h4><p>服务端正在处理上次请求。刷新或关闭研究工具包不会重复发送；重开后仍会读取同一状态。</p>{lastRequestId?<p className="muted small">本次请求编号：{lastRequestId}</p>:null}{statusNote(status)?<p className="analysis-warning">{statusNote(status)}</p>:null}<div className="research-actions"><button type="button" className="button" data-auto-primary disabled={Boolean(busy)} onClick={()=>load({quiet:true})}>刷新状态</button></div></div>;
    if(status.stage==='reconcile')return <div className="auto-codebook-running"><p className="eyebrow">待对账</p><h4>先核对上次请求，不要重发</h4><p>{statusNote(status)||'本机尚未收到 DSH 模型的确定结果。可刷新状态，系统不会自动重发。'}</p><div className="research-actions"><button type="button" className="button primary" data-auto-primary disabled={Boolean(busy)} onClick={()=>load({quiet:true,force:true})}>刷新状态</button></div></div>;
    if(status.stage==='draft')return <DraftEditor {...{items,setItems,status,busy,onLocate,onSave:saveDraft,onSubmit:submitDraft,onRefresh:refresh,onDirtyChange,state,run,error,notice}}/>;
    if(status.stage==='pending'){
      const own=status.source!=='external'&&!status.blockingReason&&Boolean(status.reviewId)&&(run.isolatedCodebook||state.codebookReview?.id===status.reviewId);
      const review=reviewFromStatus(status);
      return <div className="auto-codebook-pending"><h4>码本草案等待人工批准</h4><p>{own?(guided?'草案已提交。批准后自动开始具体编码。':'草案已提交。请在下面逐项确认保留的编码，再启动批量编码。'):'项目已有待审码本（可能来自其他任务或 DSH 助手）。项目一次只能保留一个待审码本，请先在「待确认」处理它，再回到本任务。'}</p>{status.blockingReason?<p className="analysis-warning">{status.blockingReason}</p>:null}
        {own&&guided?<PlannedUsage run={run}/>:null}
        {own?<CodebookDraft review={review} revision={expectedRevision} onDecision={resolveReview} busy={Boolean(busy)}/>:<><ReadOnlyItems items={status.draft?.items??[]}/><div className="research-actions"><button type="button" className="button" onClick={()=>load({quiet:true,force:true})} data-auto-primary>刷新状态</button></div></>}
        {!own?<p className="muted small">其他任务的待审码本批准后，本任务才会解除占用；不会自动把两套码本合并。</p>:<p className="muted small">批准前不会创建编码，也不会开始批量自动编码。</p>}</div>;
    }
    if(status.stage==='approved'){
      const approvedItems=status.draft?.items??[];
      return <div className="auto-codebook-approved"><h4>码本已人工批准</h4><p>已批准 {approvedItems.length} 个编码。现在仍需研究者显式启动批量编码；启动前会再次确认发送的资料范围。</p>{status.blockingReason?<p className="analysis-warning">{status.blockingReason}</p>:null}<ReadOnlyItems items={approvedItems}/>{!run.autoCodingTaskId?<div className="research-actions"><button type="button" className="button primary" data-auto-primary disabled={starting||!capabilities.batch||Boolean(busy)} onClick={startBatch}>{!capabilities.batch?'当前构建未启用批量编码':run.sourceBatches?'仅编码本批新增资料':'用已批准码本开始自动编码'}</button></div>:<p className="notice">已启动自动编码任务；进度见上方状态。</p>}</div>;
    }
    return <p className="panel-empty">码本状态已变化，请刷新。</p>;
  };

  return <section className="auto-codebook" ref={sectionRef} aria-label={guided?"编码主题":"自动编码码本"} aria-busy={Boolean(busy||previewBusy)}>
    <header className="auto-codebook-head"><div><p className="eyebrow">{guided?"第一阶段 · 编码主题":"自动编码"}</p><h3 data-auto-heading tabIndex={-1}>{methodLabel(run.protocol.method)}的码本</h3><p className="muted small">{AUTO_CODEBOOK_STAGE_LABELS[status?.stage]||'正在读取状态'} · 本研究任务</p></div><span className={`auto-codebook-badge ${STAGE_TONE[status?.stage]||''}`}>{AUTO_CODEBOOK_STAGE_LABELS[status?.stage]||'读取中'}</span></header>
    {loading&&!status?<p className="panel-empty" role="status">正在读取码本状态…</p>:null}
    {error?<p className="analysis-error" role="alert">{error}</p>:null}
    {notice?<p className="notice" role="status">{notice}</p>:null}
    {status?renderStage():null}
    {!status&&!loading?<p className="panel-empty">没有读到码本状态。请刷新研究工具包。</p>:null}
    {visible&&previewOpen&&preview?<PreviewDialog preview={preview} documents={new Map(state.documents.map(document=>[document.id,document]))} run={run} targetDepth={targetDepth} busy={Boolean(busy||previewBusy)} progress={generationProgress} onConfirm={generate} onCancel={closePreview} onStop={busy==='generate'?()=>generation.current?.abort():undefined} onBackground={busy==='generate'?onBackground:undefined} error={error}/>:null}
  </section>;
}

function ReadOnlyItems({items}){
  const ordered=orderedItems(items);
  if(!ordered.length)return <p className="muted small">没有可显示的编码条目。</p>;
  return <ul className="auto-codebook-readonly">{ordered.map(item=><li key={item.key} className={item.parentKey?'child':undefined}><strong>{itemLabel(item)}</strong>{item.existingCodeId?<span className="muted small">复用现有编码</span>:null}{item.definition?<p>{item.definition}</p>:null}{item.inclusion?<p className="muted small">纳入：{item.inclusion}</p>:null}{item.exclusion?<p className="muted small">排除：{item.exclusion}</p>:null}</li>)}</ul>;
}
