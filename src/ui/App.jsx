import {codingCursor} from './coding-intervals.mjs';
import {shouldApplySnapshot} from './workspace-state.mjs';
import {followCodingProgress} from './coding-progress.mjs';
import {StorageFolder} from './StorageFolder.jsx';
import {ChatResearchInbox} from './ChatResearchInbox.jsx';
import {isProjectEnvelope} from '../shared/project-format.mjs';
import React,{lazy,Suspense,useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {Icon,Brand} from './icons.jsx';
import {CodeTree} from './CodeTree.jsx';
import {request,readFileBase64,downloadProject,downloadOriginal,copyText,errorMessage,readyForNativeProject} from './api.js';
import {CodeDetails} from './CodeDetails.jsx';
import {inlineCss,paragraphCss,textLines} from '../shared/document-formatting.mjs';
import {CodeGuidance,confirmDiscardSuggestionDraft} from './SuggestionReview.jsx';
import {CodingReviewPanel} from './CodebookReview.jsx';
import {TaskCodebookShelf,TaskCodingDetails,useResearchCodebook,codingTasks,selectResearchCodingTask} from './TaskCodebookShelf.jsx';
import {SceneInspector} from './Scenes.jsx';
import {codingQuestion} from '../shared/coding-question.mjs';

const AnalysisDialog=lazy(()=>import('./Analysis.jsx').then(module=>({default:module.AnalysisDialog})));
const ResearchControlsDialog=lazy(()=>import('./ResearchPanels.jsx').then(module=>({default:module.ResearchControlsDialog})));
const ResearchWorkflowDialog=lazy(()=>import('./ResearchPanels.jsx').then(module=>({default:module.ResearchWorkflowDialog})));
const DocumentEditor=lazy(()=>import('./DocumentEditor.jsx').then(module=>({default:module.DocumentEditor})));
const COLORS=['#315ce8','#368b7e','#ca8a3c','#b85c70','#8261c6','#3d8fbd'];
const DATE=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',second:'2-digit'});
const appQuery = new URLSearchParams(location.search);
const inboxLink = appQuery.get('panel')==='approvals';
const researchExperts=appQuery.get('researchExperts')==='1';
const dshWorkbench = appQuery.get('dsh')==='1' || inboxLink || researchExperts;
const EMPTY={project:{name:'未命名项目',revision:0},documents:[],codes:[],codings:[],suggestions:[],cases:[],memos:[],scenes:[],sceneComparisons:[],activity:[],selection:{documentId:null,start:0,end:0},statistics:{documents:0,codes:0,codings:0,pending:0}};

function sendAction(action,payload,expectedRevision){
  return request('/api/action',{method:'POST',body:JSON.stringify({action,payload,expectedRevision,requestId:crypto.randomUUID()})});
}
function confirmDiscardProjectDrafts(){
  return !document.querySelector('[data-unsaved-project-form=true]')||window.confirm('切换项目会丢弃未保存的编辑。要继续吗？');
}

function researchUsesDocument(memo,documentId){
  try{
    const run=JSON.parse(memo.body);
    return run?.format==='cytisus-research-run'&&run.version===1&&Array.isArray(run.protocol?.sourceIds)&&run.protocol.sourceIds.includes(documentId);
  }catch{return false;}
}

function Button({icon,children,primary=false,className='',...props}){return <button className={`button ${primary?'primary':''} ${className}`} {...props}>{icon?<Icon name={icon}/>:null}{children}</button>}
function Dialog({title,onClose,children,wide=false}){
  const sectionRef=useRef(null),closeRef=useRef(onClose);closeRef.current=onClose;
  // Capture the opener during the first render, before autoFocus moves into the dialog.
  const previousFocus=useRef(document.activeElement);
  // Keep keyboard focus inside the dialog and return it to the control that opened it.
  useEffect(()=>{
    const section=sectionRef.current,previous=previousFocus.current;
    const focusable=()=>section?[...section.querySelectorAll('button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),a[href],[tabindex]:not([tabindex="-1"])')].filter(node=>node.getClientRects().length):[];
    if(section&&!section.contains(document.activeElement)) (section.querySelector('[autofocus]')||focusable()[0]||section).focus?.({preventScroll:true});
    const key=event=>{
      if(event.key==='Escape'){event.preventDefault();closeRef.current();return}
      if(event.key!=='Tab'||!section)return;
      const items=focusable();
      if(!items.length){event.preventDefault();section.focus({preventScroll:true});return}
      const first=items[0],last=items[items.length-1];
      if(event.shiftKey&&(document.activeElement===first||document.activeElement===section)){event.preventDefault();last.focus()}
      else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus()}
      else if(!section.contains(document.activeElement)){event.preventDefault();first.focus()}
    };
    document.addEventListener('keydown',key);
    return()=>{document.removeEventListener('keydown',key);if(previous?.isConnected&&previous!==document.body)previous.focus?.({preventScroll:true})};
  },[]);
  return <div className="modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget)onClose()}}><section ref={sectionRef} tabIndex={-1} className={`modal ${wide?'wide':''}`} role="dialog" aria-modal="true" aria-label={title}><header><h2>{title}</h2><button className="icon-button" aria-label="关闭对话框" onClick={onClose}><Icon name="close"/></button></header>{children}</section></div>
}

function CodeDialog({state,editing,onSubmit,onClose,busy}){
  const codes=state.codes;
  const [openedAt]=useState(()=>({revision:state.project.revision,projectId:state.project.id}));
  const descriptionInput=useRef(null);
  const [name,setName]=useState(editing?.name||'');const [description,setDescription]=useState(editing?.description||'');const [color,setColor]=useState(editing?.color||COLORS[codes.length%COLORS.length]);const [parentId,setParentId]=useState(editing?.parentId||'');const [aggregate,setAggregate]=useState(editing?.aggregate??false);
  const current=editing&&codes.find(c=>c.id===editing.id);
  const changed=Boolean(editing)&&(state.project.id!==openedAt.projectId||state.project.revision!==openedAt.revision||!current||['name','description','color','parentId','aggregate'].some(key=>(current[key]??null)!==(editing[key]??null)));
  const byId=new Map(codes.map(code=>[code.id,code]));
  const excluded=new Set(editing?[editing.id]:[]);
  let added=true;while(added){added=false;for(const code of codes)if(excluded.has(code.parentId)&&!excluded.has(code.id)){excluded.add(code.id);added=true}}
  const pathFor=code=>{const path=[],seen=new Set();for(let node=code;node&&!seen.has(node.id);node=byId.get(node.parentId)){seen.add(node.id);path.unshift(node.name)}return path.join(' / ')};
  return <Dialog title={editing?'编辑编码':'创建编码'} onClose={onClose}><form onSubmit={e=>{e.preventDefault();if(!changed)onSubmit({...(editing?{id:editing.id}:{}),name,description,color,parentId:parentId||null,aggregate},editing?openedAt.revision:undefined)}}>
    {changed?<p className="notice" role="alert">工作区内容已变化，无法保存此编辑。请关闭并重新打开编码详情，以免覆盖其他修改。</p>:null}
    <label>编码名称<input autoFocus value={name} onChange={e=>setName(e.target.value)} maxLength={200} required placeholder="例如：社区参与"/></label>
    <label>上级编码<select value={parentId} onChange={e=>setParentId(e.target.value)}><option value="">无 · 顶层编码</option>{codes.filter(c=>!excluded.has(c.id)).map(c=><option value={c.id} key={c.id}>{pathFor(c)}</option>)}</select></label>
    <label>编码说明<textarea ref={descriptionInput} rows={4} value={description} onChange={e=>setDescription(e.target.value)} maxLength={5000} placeholder={'定义：这个编码指什么？\n纳入：什么情况下使用？\n排除：哪些相近情形不适用？'}/></label>
    {!description?<button type="button" className="text-button" onClick={()=>{setDescription('定义：\n纳入：\n排除：');descriptionInput.current?.focus()}}>插入定义与使用边界模板</button>:null}
    <label className="check-row"><input type="checkbox" checked={aggregate} onChange={e=>setAggregate(e.target.checked)}/><span>统计时包含全部子编码（父级聚合）</span></label>
    <fieldset><legend>编码颜色</legend><div className="palette">{COLORS.map(c=><button type="button" key={c} className={color===c?'chosen':''} style={{backgroundColor:c}} onClick={()=>setColor(c)} aria-label={`选择颜色 ${c}`}>{color===c?<Icon name="check" size={16}/>:null}</button>)}</div></fieldset>
    <footer><Button type="button" onClick={onClose}>取消</Button><Button primary type="submit" disabled={busy||changed||!name.trim()}>{editing?'保存修改':'创建编码'}</Button></footer>
  </form></Dialog>
}

function DeleteCodeDialog({state,code,busy,onClose,onDelete}){
  const [strategy,setStrategy]=useState('reparent-children');const [references,setReferences]=useState('delete');const [targetId,setTargetId]=useState('');const [openedAt]=useState(()=>({revision:state.project.revision,projectId:state.project.id}));
  const descendants=useMemo(()=>{const ids=new Set([code.id]);let changed=true;while(changed){changed=false;for(const item of state.codes)if(ids.has(item.parentId)&&!ids.has(item.id)){ids.add(item.id);changed=true}}return ids},[state.codes,code.id]);
  const removed=strategy==='cascade'?descendants:new Set([code.id]);
  const children=state.codes.filter(item=>item.parentId===code.id).length;
  const affectedRefs=state.codings.filter(item=>removed.has(item.codeId)).length;
  const affectedSuggestions=state.suggestions.filter(item=>removed.has(item.codeId));
  const pending=affectedSuggestions.filter(item=>item.status==='pending').length,history=affectedSuggestions.length-pending;
  const targets=state.codes.filter(item=>!removed.has(item.id));
  const validTarget=targets.some(item=>item.id===targetId);
  const current=state.codes.find(item=>item.id===code.id);const changed=state.project.id!==openedAt.projectId||state.project.revision!==openedAt.revision;const effectiveReferences=affectedRefs||affectedSuggestions.length?references:'delete';
  return <Dialog title="删除编码" onClose={onClose}><p>确定删除“{current?.name||code.name}”吗？</p>{changed?<p className="notice" role="alert">项目内容已更新，请关闭并重新打开删除确认，核对影响。</p>:!current?<p className="notice">该编码已不存在，请关闭窗口。</p>:null}
    <div className="delete-impact"><p>{children?`包含 ${children} 个直接子编码、${descendants.size-1} 个后代编码。`:'没有子编码。'}{strategy==='cascade'&&descendants.size>1?`本次将删除 ${descendants.size} 个编码。`:''}</p><p>受影响：{affectedRefs} 条正式引用、{pending} 条待审建议、{history} 条历史建议。</p></div>
    {children?<label>子编码<select value={strategy} onChange={e=>setStrategy(e.target.value)}><option value="reparent-children">保留子编码，挂到原父级</option><option value="cascade">一并删除全部后代编码</option></select></label>:null}
    {(affectedRefs||affectedSuggestions.length)?<><label>正式引用和关联建议<select value={references} onChange={e=>setReferences(e.target.value)}><option value="delete">删除</option><option value="reassign">转移到其他编码</option></select></label>{references==='delete'?<p className="muted small">上述正式引用及所有关联的待审、历史建议将被删除。</p>:<><label>目标编码<select value={validTarget?targetId:''} onChange={e=>setTargetId(e.target.value)}><option value="">请选择</option>{targets.map(item=><option value={item.id} key={item.id}>{item.name}</option>)}</select></label><p className="muted small">引用和建议将转移到目标编码；相同资料和区间的引用会去重并保留目标引用，源引用备注可能丢失。重复的待审建议也会去重。</p></>}</>:null}
    <footer><Button onClick={onClose}>取消</Button><Button className="danger" disabled={busy||changed||!current||(effectiveReferences==='reassign'&&!validTarget)} onClick={()=>onDelete({id:current.id,confirmName:current.name,strategy,references:effectiveReferences,...(effectiveReferences==='reassign'?{targetId}:{})},openedAt.revision,openedAt.projectId)}>确认删除</Button></footer>
  </Dialog>
}

function ProjectDialog({mode,name,onSubmit,onClose,busy}){
  const [value,setValue]=useState(mode==='rename'?name:'');
  return <Dialog title={mode==='rename'?'修改项目名称':'新建项目'} onClose={onClose}><form onSubmit={e=>{e.preventDefault();onSubmit(value)}}><label>项目名称<input autoFocus required maxLength={200} value={value} onChange={e=>setValue(e.target.value)} placeholder="给研究项目起个名字"/></label>{mode==='new'?<p className="notice">当前项目将从面板切换为新的空白项目。建议先导出当前项目；切换后可用“撤销”恢复。</p>:null}<footer><Button type="button" onClick={onClose}>取消</Button><Button primary disabled={busy||!value.trim()} type="submit">{mode==='rename'?'保存名称':'创建项目'}</Button></footer></form></Dialog>
}

function Sidebar({state,activeId,selectedCode,documentNavigation,onSelectDocument,onDeleteDocument,onSelectCode,onEditCode,onDeleteCode,onCreate,onImport,onOpenProject,onHistory,onOrganize,inert,busy,codingTask,onCodingLocked,sourceLocked}){
  const [query,setQuery]=useState('');const [tab,setTab]=useState('documents');
  const documentRows=useRef(new Map()),pendingScroll=useRef(null);
  useEffect(()=>{if(!documentNavigation)return;pendingScroll.current=documentNavigation.documentId;setQuery('');setTab('documents')},[documentNavigation]);
  useEffect(()=>{const id=pendingScroll.current;if(!id||tab!=='documents'||query||activeId!==id)return;const frame=requestAnimationFrame(()=>{if(pendingScroll.current!==id)return;const row=documentRows.current.get(id),scroll=row?.closest('.sidebar-scroll');if(!row||!scroll)return;pendingScroll.current=null;const bounds=row.getBoundingClientRect(),viewport=scroll.getBoundingClientRect();if(bounds.top<viewport.top)scroll.scrollTop-=viewport.top-bounds.top;else if(bounds.bottom>viewport.bottom)scroll.scrollTop+=bounds.bottom-viewport.bottom});return()=>cancelAnimationFrame(frame)},[documentNavigation,tab,query,activeId,state.documents]);
  const term=query.trim().toLocaleLowerCase();
  return <aside className="sidebar" inert={inert}><Button primary className="import-main" icon="plus" onClick={onImport} disabled={busy||sourceLocked}>导入文件</Button><div className="sidebar-tabs" role="tablist" aria-label="工作区分类"><button role="tab" aria-selected={tab==='documents'} className={tab==='documents'?'active':''} onClick={()=>setTab('documents')}>资料<span>{state.documents.length}</span></button><button role="tab" aria-selected={tab==='codes'} className={tab==='codes'?'active':''} onClick={()=>{setTab('codes');if(codingTask&&!codingTask.run)onCodingLocked();}}>编码{<span>{codingTask?codingTask.layer?.codes.length??0:state.codes.length}</span>}</button></div><div className="search-box"><Icon name="search" size={17}/><input aria-label="搜索资料或编码" placeholder="搜索资料或编码" value={query} onChange={e=>setQuery(e.target.value)}/></div>
    <div className="sidebar-scroll">{tab==='documents'?<div className="document-list">{state.documents.filter(d=>d.name.toLocaleLowerCase().includes(term)).map(doc=>(
      <div className={`document-entry ${activeId===doc.id?'selected':''}`} key={doc.id}
        ref={node=>{if(node)documentRows.current.set(doc.id,node);else documentRows.current.delete(doc.id)}}>
        <button title={doc.name} className="document-row" onClick={()=>onSelectDocument(doc.id)}>
          <Icon name="file" size={18}/><span>{doc.name}</span>
        </button>
        <button type="button" className="icon-button document-delete" title={sourceLocked?"码本生成期间暂不能删除资料":"删除资料"} disabled={sourceLocked}
          aria-label={`删除资料：${doc.name}`} onClick={()=>onDeleteDocument(doc)}>
          <Icon name="trash" size={16}/>
        </button>
      </div>))}{!state.documents.length?<p className="empty-sidebar">还没有资料<br/>从导入一份访谈开始</p>:null}{state.documents.length&&!state.documents.some(d=>d.name.toLocaleLowerCase().includes(term))?<p className="empty-sidebar">没有匹配的资料</p>:null}</div>:null}
    <div hidden={tab!=='codes'}>{tab==='codes'&&(codingTask?
      <TaskCodebookShelf task={codingTask} selectedCode={selectedCode} term={term} onSelectCode={onSelectCode}
        onCreate={onCreate} onEdit={onEditCode} onDelete={onDeleteCode}/>:
      <><div className="section-heading"><span>编码体系</span><span className="heading-actions"><button className="icon-button" aria-label="整理编码" title="整理编码（合并编码）" onClick={onOrganize}><Icon name="edit" size={16}/></button><button className="icon-button" aria-label="创建编码" title="创建编码" onClick={onCreate}><Icon name="plus"/></button></span></div><CodeTree key={state.project.id||'empty'} codes={state.codes} term={term} selectedCode={selectedCode} onSelectCode={onSelectCode} onEditCode={onEditCode} onDeleteCode={onDeleteCode} onCreate={onCreate}/></>)}</div></div>
    <div className="sidebar-footer"><button onClick={onHistory}><Icon name="history" size={17}/>操作记录</button><button onClick={onOpenProject}><Icon name="folder" size={17}/>打开项目</button></div>
  </aside>
}

function DocumentText({document,codings,codeMap,selection,onSelect,onOpenCode}){
  const ref=useRef(null);
  useEffect(()=>{const node=ref.current?.querySelector('mark.range-selected');const scroll=ref.current?.closest('.document-scroll');if(!node||!scroll)return;const bounds=node.getBoundingClientRect(),viewport=scroll.getBoundingClientRect();if(bounds.top<viewport.top||bounds.bottom>viewport.bottom)node.scrollIntoView({block:'center'});},[document?.id,selection?.documentId,selection?.start,selection?.end]);
  const rendered=useMemo(()=>{
    if(!document)return [];
    const points=new Set([0,document.text.length]);
    const runs=document.formatting?.runs??[];
    for(const range of [...codings,...runs]){points.add(range.start);points.add(range.end);}
    if(selection?.documentId===document.id&&selection.end>selection.start){points.add(selection.start);points.add(selection.end);}
    const lines=document.formatting?textLines(document.text):null;
    if(lines)for(const line of lines){points.add(line.start);points.add(line.end);}
    const sorted=[...points].sort((a,b)=>a-b);
    const referencesAt=codingCursor(codings);
    let runIndex=0;
    const pieces=sorted.slice(0,-1).map((start,i)=>{
      const end=sorted[i+1],refs=referencesAt(start);
      const chosen=selection?.documentId===document.id&&selection.start<end&&selection.end>start;
      while(runIndex<runs.length&&runs[runIndex].end<=start)runIndex++;
      const format=runs[runIndex]?.start<=start?runs[runIndex].style:null;
      const text=document.text.slice(start,end);
      const style=format?inlineCss(format):undefined;
      if(!refs.length&&!chosen)return {start,content:style?<span key={start} style={style}>{text}</span>:<React.Fragment key={start}>{text}</React.Fragment>};
      const color=codeMap.get(refs[0]?.codeId)?.color||'#315ce8';
      const primaryCodeId=refs[0]?.codeId;
      const openCode=primaryCodeId&&onOpenCode?()=>{
        const selected=window.getSelection();if(!selected||!selected.isCollapsed)return;
        onOpenCode(primaryCodeId);
      }:undefined;
      return {start,content:<mark key={start} className={chosen?'range-selected':''}
        style={{...(!chosen?{backgroundColor:color+'21',borderBottomColor:color}:{}),...style}}
        title={refs.map(c=>codeMap.get(c.codeId)?.name).filter(Boolean).join('、')}
        data-code-id={primaryCodeId||undefined} onClick={openCode}>{text}</mark>};
    });
    if(!lines)return pieces.map(piece=>piece.content);
    const paragraphs=new Map(document.formatting.paragraphs.map(item=>[item.start,item.style]));
    let cursor=0;
    return lines.map(line=>{
      const content=[];
      while(pieces[cursor]?.start<line.end)content.push(pieces[cursor++].content);
      while(pieces[cursor]?.start<line.next)cursor++;
      return <React.Fragment key={line.start}><div className="formatted-paragraph" style={paragraphCss(paragraphs.get(line.start))}>{content}</div>{line.next>line.end?<span className="paragraph-separator">{document.text.slice(line.end,line.next)}</span>:null}</React.Fragment>;
    });
  },[document,codings,selection,codeMap,onOpenCode]);
  const readSelection=()=>{
    const selected=window.getSelection();if(!selected||selected.isCollapsed||!selected.rangeCount||!ref.current||!document)return;
    const range=selected.getRangeAt(0);if(!ref.current.contains(range.startContainer)||!ref.current.contains(range.endContainer))return;
    const prefix=range.cloneRange();prefix.selectNodeContents(ref.current);prefix.setEnd(range.startContainer,range.startOffset);
    const start=prefix.toString().length,end=start+range.toString().length;if(end>start)onSelect({documentId:document.id,start,end});
  };
  return <div className="source-text" ref={ref} data-testid="document-text" onMouseUp={readSelection} onKeyUp={e=>{if(e.key==='Shift'||e.key.startsWith('Arrow'))readSelection()}} tabIndex={0}>{rendered}</div>
}

function Reader({state,document,codeMap,onSelect,onClearSelection,onOpenCode,onImport,onDemo,onDownloadOriginal,onStartEdit,edit,editChanged,onCloseEdit,onSaveEdit,busy,sourceLocked}){
  const activeId=state.selection.documentId;const refs=useMemo(()=>state.codings.filter(c=>c.documentId===activeId),[state.codings,activeId]);const metadata=state.documents.find(doc=>doc.id===activeId);const originalSha256=document?.originalSha256||metadata?.originalSha256;const originalAvailable=(document?.originalAvailability??metadata?.originalAvailability)==='available';
  const clearSelection=event=>{
    if(state.selection.start===state.selection.end||window.getSelection()?.isCollapsed===false||
      event.target.closest('mark[data-code-id],button,a'))return;
    onClearSelection({documentId:activeId,start:0,end:0});
  };
  if(edit)return <main className="reader"><Suspense fallback={<div className="document-editor"><p role="status">正在打开编辑器…</p><div><Button onClick={onCloseEdit}>返回阅读</Button></div></div>}>
    <DocumentEditor key={edit.document.sha256} document={edit.document} changed={editChanged} onClose={onCloseEdit} onSave={onSaveEdit}/>
  </Suspense></main>;
  if(!activeId)return <main className="reader empty-reader"><div className="empty-document-icon"><Icon name="file" size={42}/></div><h1>从第一份资料开始</h1><p>导入访谈、观察笔记或研究文档。<br/>选中原文片段，建立有据可查的编码。</p><div className="empty-actions"><Button primary icon="plus" onClick={onImport} disabled={busy||sourceLocked}>导入文件</Button><Button onClick={onDemo} disabled={busy||state.documents.length>0}>载入合成示例</Button></div><span className="file-formats">支持 TXT、Markdown、CSV、JSON、DOCX 和文本型 PDF</span><div className="empty-note"><Icon name="info" size={16}/><span>使用 Cytisus 自有项目格式 .cytis</span></div></main>;
  return <main className="reader"><div className="document-tabs edit-tabs" role="tablist" aria-label="资料视图"><button type="button" className="document-tab" role="tab" aria-selected={true}><Icon name="file" size={18}/><span>{document?.name||'正在读取资料…'}</span></button><button type="button" className="document-tab" role="tab" aria-selected={false} disabled={!document||busy||sourceLocked} title={sourceLocked?"码本生成期间暂不能编辑正文":undefined} onClick={onStartEdit}><Icon name="edit" size={16}/>编辑</button></div><div className="document-scroll" onClick={clearSelection}><header className="document-heading"><h1>{document?.name.replace(/\.[^.]+$/,'')||'正在读取'}</h1><div><span>研究资料 · 文本</span>{document?<span>{document.length.toLocaleString()} 字符单元 · {refs.length} 条编码</span>:null}{document?.importedTextSha256?<span>工作区正文已编辑</span>:null}</div><div className="document-provenance"><span title={originalAvailable?(originalSha256||'原件已留存'):'旧资料原件未留存；历史哈希不代表原始文件可用'}>{originalAvailable?`原件已留存${originalSha256?` · SHA-256 ${originalSha256.slice(0,12)}…`:''}`:'旧资料原件未留存；正文证据仍可使用'}</span><button className="text-button" disabled={!originalAvailable||busy} onClick={()=>onDownloadOriginal(document?.id||activeId,document?.name||metadata?.name||'研究原件')}>下载原件</button></div></header>{document?<DocumentText document={document} codings={refs} codeMap={codeMap} selection={state.selection} onSelect={onSelect} onOpenCode={onOpenCode}/>:<p className="muted">正在读取资料…</p>}</div></main>
}

function ReaderDivider({disabled,collapsed,onToggle}) {
  const resize=(divider,width)=>{
    const workspace=divider.parentElement;
    const available=workspace.getBoundingClientRect().right-divider.previousElementSibling.getBoundingClientRect().left;
    const max=available-217;
    const bounded=Math.max(224,Math.min(width,max));
    workspace.style.setProperty('--inspector-width',bounded+'px');
  };
  return <div className="reader-divider" role="separator" aria-orientation="vertical" aria-label="调整正文和操作台宽度"
    tabIndex={disabled?-1:0} inert={disabled}
    onPointerDown={event=>{
      if(collapsed||event.button!==0||event.target.closest('button'))return;
      event.preventDefault();
      event.currentTarget.focus();
      event.currentTarget.setPointerCapture(event.pointerId);
      event.currentTarget.parentElement.dataset.resizing='';
    }}
    onPointerMove={event=>{
      const divider=event.currentTarget;
      if(divider.hasPointerCapture(event.pointerId)) resize(divider,divider.parentElement.getBoundingClientRect().right-event.clientX-4);
    }}
    onLostPointerCapture={event=>{delete event.currentTarget.parentElement.dataset.resizing;}}
    onKeyDown={event=>{
      if(collapsed||event.target!==event.currentTarget||!['ArrowLeft','ArrowRight'].includes(event.key))return;
      event.preventDefault();
      const divider=event.currentTarget;
      resize(divider,divider.nextElementSibling.getBoundingClientRect().width+(event.key==='ArrowLeft'?20:-20));
    }}>
      <button type="button" className="reader-collapse" aria-controls="cytisus-inspector" aria-expanded={!collapsed}
        aria-label={collapsed?'展开操作台':'收起操作台'} onClick={onToggle}>{collapsed?'‹':'›'}</button>
    </div>;
}

function Inspector({state,codingTask,guided,projectFallback,projectState,document,selectedCode,setSelectedCode,tab,setTab,mode,onBackToDocument,onApply,onCreate,onEdit,onLocate,onLocateDetail,onReviewLocate,onRemove,onReviewDecision,notify,busy,inert,sceneProps,reviewNavigation,taskCodeSelection,onSelectTaskCode,collapsed,codingLocked,onCodingLocked}){
  const [memo,setMemo]=useState('');
  const [basisId,setBasisId]=useState('');
  const codeMap=useMemo(()=>new Map(state.codes.map(c=>[c.id,c])),[state.codes]);
  const selection=state.selection;const quote=document&&selection.documentId===document.id?document.text.slice(selection.start,selection.end):'';
  const pending=useMemo(()=>state.suggestions.filter(s=>s.status==='pending'),[state.suggestions]);const codings=state.codings.filter(c=>c.documentId===selection.documentId);
  const eligibleScenes=(state.scenes||[]).filter(item=>item.status==='confirmed'&&item.anchor.documentId===selection.documentId
    &&item.anchor.start<selection.end&&item.anchor.end>selection.start);
  const basis=eligibleScenes.find(item=>item.id===basisId);
  const apply=async()=>{
    const success=await onApply(memo,basis?{sceneId:basis.id,sceneVersion:basis.version}:undefined);
    if(success){setMemo('');setBasisId('')}
  };
  const pendingReviews=pending.length+(state.codebookReview?.status==='pending'?1:0);
  return <aside className="inspector" id="cytisus-inspector" hidden={collapsed} inert={inert} data-unsaved-project-form={memo.trim()?"true":undefined}><div className="inspector-tabs" role="tablist" aria-label="编码面板"><button role="tab" aria-selected={tab==='coding'} className={tab==='coding'?'active':''} onClick={()=>{if(confirmDiscardSuggestionDraft()){setTab('coding');if(codingLocked)onCodingLocked();}}}>编码</button><button role="tab" aria-selected={tab==='scenes'} className={tab==='scenes'?'active':''} onClick={()=>{if(confirmDiscardSuggestionDraft())setTab('scenes')}}>场景</button><button role="tab" aria-selected={tab==='suggestions'} className={tab==='suggestions'?'active':''} onClick={()=>{setTab('suggestions');if(codingLocked)onCodingLocked();}}>待确认{pendingReviews?<span>{pendingReviews}</span>:null}</button></div>
    {tab==='coding'?codingLocked?<div className="inspector-scroll"><section className="coding-form"><p>请先创建研究项目</p><Button onClick={onCodingLocked}>新建研究项目</Button></section></div>:mode==='task-code'&&taskCodeSelection?
      <div className="inspector-scroll"><TaskCodingDetails state={state} selection={taskCodeSelection} onSelectCode={onSelectTaskCode}
        onLocate={onLocate} onBack={onBackToDocument}/></div>:mode==='code'?<div className="inspector-scroll"><CodeDetails key={selectedCode} state={state} selectedCode={selectedCode} onSelectCode={setSelectedCode} onLocate={onLocateDetail} onBack={onBackToDocument} onEdit={onEdit}/></div>:<div className="inspector-scroll"><section className="coding-form">{projectFallback?<p className="notice">当前没有研究任务，使用项目级编码；创建研究项目后可切换到任务码本。</p>:null}<h2>选中片段</h2><blockquote className={!quote?'no-selection':''}>{quote?`“${quote}”`:'在正文中拖动选中一段文字'}</blockquote>{quote?<div className="range-info">{selection.start}–{selection.end} · {selection.end-selection.start} 个字符单元</div>:null}<label>选择编码<div className="code-choice"><span className="color-dot" style={{backgroundColor:codeMap.get(selectedCode)?.color||'#b6c2d4'}}/><select aria-label="选择编码" value={selectedCode} onChange={e=>setSelectedCode(e.target.value)}><option value="">请选择编码</option>{state.codes.map(c=><option value={c.id} key={c.id}>{c.parentId?'↳ ':''}{c.name}</option>)}</select></div></label>{selectedCode?<CodeGuidance code={codeMap.get(selectedCode)}/>:null}<div className="code-tools"><button className="text-button" onClick={onCreate}><Icon name="plus" size={14}/>新建编码</button>{selectedCode?<button className="text-button" onClick={()=>onEdit(codeMap.get(selectedCode))}><Icon name="edit" size={14}/>编辑编码</button>:null}</div><label>编码备注<textarea value={memo} maxLength={5000} onChange={e=>setMemo(e.target.value)} placeholder="添加编码备注…" rows={3}/></label>
      {eligibleScenes.length&&quote?<label>参考的场景<select value={basis?.id||''} onChange={event=>setBasisId(event.target.value)}>
        <option value="">请选择（可选）</option>{eligibleScenes.map(item=><option key={item.id} value={item.id}>{item.title}</option>)}
      </select></label>:null}<Button primary className="apply-button" disabled={busy||!quote||!selectedCode} onClick={apply}>应用编码</Button>
      {!inert&&researchExperts&&window.parent!==window?<Button type="button" className="ask-assistant"
        disabled={busy||!quote.trim()||!codingTask?.loaded||!codingTask.run} onClick={()=>{
          const text=codingQuestion(document,selection);
          if(text.trim().length>4000){notify('选段太长，请缩小选区后再询问助手。');return;}
          window.parent.postMessage({type:'cytisus:expert-fill-draft',projectId:state.project.id,runId:codingTask.run.id,text},'*');
        }}>询问助手</Button>:null}
      </section><section className="references"><h2>当前资料的编码引用 <span>{codings.length}</span></h2>{codings.length?codings.map(c=><div className="reference" key={c.id}><div className="reference-heading"><span className="color-dot" style={{backgroundColor:codeMap.get(c.codeId)?.color}}/><button onClick={()=>{setSelectedCode(c.codeId);onLocate(c)}}>{codeMap.get(c.codeId)?.name||'未知编码'}</button><button className="icon-button remove-ref" title="移除编码（可撤销）" aria-label="移除编码" disabled={busy} onClick={()=>onRemove(c.id)}><Icon name="trash" size={15}/></button></div><button className="reference-quote" onClick={()=>onLocate(c)}>“{c.text}”</button>{c.memo?<p className="reference-memo">{c.memo}</p>:null}<small>{c.origin==='accepted-suggestion'?'已采纳建议':'手动编码'} · {c.start}–{c.end}</small></div>):<p className="panel-empty">编码引用会保留与原文的关联。<br/>选中片段后，选择编码并应用。</p>}</section></div>:tab==='suggestions'?<CodingReviewPanel codingTask={codingTask} guided={guided} key={state.project.id+':'+reviewNavigation.key} projectFocus={reviewNavigation.project} taskFocus={reviewNavigation.task} state={state} pending={pending} readerDocument={document} onDecision={onReviewDecision} onLocate={onReviewLocate} busy={busy}/>:null}
    <SceneInspector active={tab==='scenes'} state={projectState} document={document} busy={busy} {...sceneProps}/>
  </aside>
}

export function App(){
  const [state,setState]=useState(EMPTY),[document,setDocument]=useState(null),[selectedCode,setSelectedCode]=useState(''),[busy,setBusy]=useState(false),[ready,setReady]=useState(false),[error,setError]=useState(''),[toast,setToast]=useState(''),[undoToast,setUndoToast]=useState(null),[dialog,setDialog]=useState(()=>inboxLink?{type:'chat-inbox',chatId:appQuery.get('chatId')}:null),[projectMenu,setProjectMenu]=useState(false),[pendingProject,setPendingProject]=useState(null);
  const [importReport,setImportReport]=useState(null);

  const [workspaceGeneration,setWorkspaceGeneration]=useState(0);
  const [taskCodeSelection,setTaskCodeSelection]=useState(null);
  const [reviewNavigation,setReviewNavigation]=useState({key:0,project:false});
  const [inspectorCollapsed,setInspectorCollapsed]=useState(()=>dshWorkbench&&sessionStorage.getItem('cytisus:inspector-collapsed')==='1');
  const setInspectorVisibility=collapsed=>{setInspectorCollapsed(collapsed);sessionStorage.setItem('cytisus:inspector-collapsed',collapsed?'1':'0');};
  const [sourceShelf,setSourceShelf]=useState(!dshWorkbench);
  const [inspectorTab,setInspectorTab]=useState('coding'),[inspectorMode,setInspectorMode]=useState('document');
  const [focusedSceneId,setFocusedSceneId]=useState('');
  const [documentNavigation,setDocumentNavigation]=useState(null);
  const [documentEdit,setDocumentEdit]=useState(null);
  const [codebookRunning,setCodebookRunning]=useState(false);
  const workflowVisible=dialog?.type==='workflow';
  const [approvalLink,setApprovalLink]=useState(null);
  const stateRef=useRef(EMPTY),fileInput=useRef(null),projectInput=useRef(null),toastTimer=useRef(null),busyRef=useRef(false),nativeProjectId=useRef(null);
  const notify=useCallback(message=>{setToast(message);setUndoToast(null);clearTimeout(toastTimer.current);toastTimer.current=setTimeout(()=>{setToast('');setUndoToast(null)},5000)},[]);
  const absorb=useCallback((next,requestedFrom)=>{
    const previous=stateRef.current;
    if(!shouldApplySnapshot(previous,next,requestedFrom))return;
    if(next.project.id!==previous.project.id||next.activity.some(item=>item.revision>previous.project.revision&&(item.action==='new_project'||item.action==='import_project'))){
      setWorkspaceGeneration(value=>value+1);
    }
    stateRef.current=next;
    setState(next);
  },[]);
  const refresh=useCallback(async()=>{
    const requestedFrom=stateRef.current;
    const body=await request('/api/state');
    absorb(body.result,requestedFrom);
    setReady(true);
    setError('');
  },[absorb]);
  useEffect(()=>{let live=true;let timer;const poll=async()=>{try{if(live&&!busyRef.current)await refresh()}catch(e){if(live)setError(e.message)}finally{if(live)timer=setTimeout(poll,800)}};poll();return()=>{live=false;clearTimeout(timer);clearTimeout(toastTimer.current)}},[refresh]);
  const docId=state.selection.documentId;
  const selectedDocument=state.documents.find(item=>item.id===docId);
  const docVersion=selectedDocument?.sha256, formattingHash=selectedDocument?.formattingHash;
  const currentDocument=document?.id===docId&&document?.sha256===docVersion&&document?.formattingHash===formattingHash?document:null;
  const editChanged=Boolean(documentEdit&&(documentEdit.projectId!==state.project.id||!state.documents.some(item=>item.id===documentEdit.document.id&&item.sha256===documentEdit.document.sha256&&item.formattingHash===documentEdit.document.formattingHash)));
  useEffect(()=>{let live=true;if(!docId){setDocument(null);return;}request('/api/documents/'+encodeURIComponent(docId)).then(body=>{if(live)setDocument(body.result)}).catch(e=>{if(live)setError(e.message)});return()=>{live=false}},[docId,docVersion,formattingHash]);
  const codingTask=useResearchCodebook(state,dshWorkbench);
  const projectFallback=dshWorkbench&&codingTask.loaded&&!codingTask.run;
  const taskGuided=dshWorkbench&&!projectFallback;
  const codingState=taskGuided?{...state,codes:codingTask.layer?.codes??[],codings:codingTask.layer?.codings??[],
    suggestions:codingTask.layer?.suggestions??[],codebookReview:codingTask.layer?.codebookReview??null}:state;
  const analysisRunId=taskGuided?(codingTask.run?.id||''):'';
  const projectCodes=codingState.codes;
  useEffect(()=>{if(!projectCodes.some(c=>c.id===selectedCode)){if(inspectorMode==='code')setInspectorMode('document');setSelectedCode(projectCodes[0]?.id||'')}},[projectCodes,selectedCode,inspectorMode]);
  const projectId=state.project.id;
  useEffect(()=>{setInspectorMode('document');setInspectorTab('coding');setFocusedSceneId('')},[projectId]);
  const act=useCallback(async(action,payload={},message,expectedRevision)=>{
    if(busyRef.current)return false;busyRef.current=true;setBusy(true);
    try{const body=await sendAction(action,payload,expectedRevision??stateRef.current.project.revision);absorb(body.state);if(message)notify(message);setError('');return body.result??true;}catch(e){notify(errorMessage(e));if(e.code==='REVISION_CONFLICT')await refresh().catch(()=>{});return false;}finally{busyRef.current=false;setBusy(false)}
  },[absorb,notify,refresh]);
  const saveDocumentEdit=async(payload,revision)=>{
    if(stateRef.current.project.id!==documentEdit.projectId) return false;
    if(!await act('edit_document_text',payload,undefined,revision)) return false;
    setDocumentEdit(null);
    notify('正文已保存，可撤销。');
    setUndoToast({action:'edit_document_text',projectId:documentEdit.projectId,revision:revision+1});
    return true;
  };
  const selectRangeOnly=useCallback((range,revision)=>{const s=stateRef.current.selection;if(s.documentId===range.documentId&&s.start===range.start&&s.end===range.end)return true;return act('select_range',{documentId:range.documentId,start:range.start,end:range.end},undefined,revision)},[act]);
  const showDocumentCoding=useCallback(()=>{setTaskCodeSelection(null);setInspectorMode('document');setInspectorTab('coding')},[]);
  useEffect(()=>{if(projectFallback&&inspectorMode==='task-code')showDocumentCoding()},[projectFallback,inspectorMode,showDocumentCoding]);
  const openCode=useCallback(id=>{if(!id||!confirmDiscardSuggestionDraft())return;setTaskCodeSelection(null);setSelectedCode(id);setInspectorMode('code');setInspectorTab('coding')},[]);
  const openTaskCode=useCallback((runId,codeId)=>{
    if(!confirmDiscardSuggestionDraft())return;
    setTaskCodeSelection({projectId:stateRef.current.project.id,runId,codeId});
    setInspectorCollapsed(false);
    sessionStorage.setItem('cytisus:inspector-collapsed','0');
    setInspectorMode('task-code');
    setInspectorTab('coding');
  },[]);
  const selectRange=useCallback(range=>{if(inspectorTab==='coding')showDocumentCoding();selectRangeOnly(range)},[inspectorTab,showDocumentCoding,selectRangeOnly]);
  const locateSelection=useCallback(async (range,revision)=>{if(await selectRangeOnly(range,revision)===false)return false;const selection=stateRef.current.selection;if(selection.documentId!==range.documentId||selection.start!==range.start||selection.end!==range.end)return false;setDocumentNavigation({documentId:selection.documentId});return true},[selectRangeOnly]);
  const locateDetail=useCallback(async range=>{if(await locateSelection(range))showDocumentCoding()},[locateSelection,showDocumentCoding]);
  const importFiles=async files=>{
    if(fileInput.current)fileInput.current.value='';
    if(!files.length||!confirmDiscardSuggestionDraft())return;
    const start=stateRef.current.project;
    if(!start.id||busyRef.current){notify('工作台尚未就绪。请稍后重新选择导入文件。');return;}
    busyRef.current=true;
    setBusy(true);
    setImportReport(null);
    let revision=start.revision, imported=0, stopped='';
    const failures=[];
    try{
      for(const file of files){
        const failed=message=>failures.push({name:file.name,message});
        if(stopped){failed(stopped);continue;}
        if(file.size>20*1024*1024){failed('超过单文件 20 MiB 上限。');continue;}
        let base64;
        try{base64=await readFileBase64(file);}catch(error){failed(error.message);continue;}
        if(stateRef.current.project.id!==start.id){
          stopped='工作区已切换，未导入。';failed(stopped);continue;
        }
        try{
          const body=await sendAction('import_document',{name:file.name,mimeType:file.type,base64},revision);
          absorb(body.state);
          revision=body.state.project.revision;
          imported++;
          showDocumentCoding();
          setError('');
        }catch(error){
          if(error.code==='REVISION_CONFLICT'){
            stopped='工作区在导入期间已变化，未导入。';failed(stopped);
            await refresh().catch(()=>{});
          }else if(error.code==='SESSION_CLOSING'){
            stopped='工作台正在关闭，未导入。';failed(stopped);
          }else if(!error.code){
            failed('无法确认是否已导入，请检查资料列表。');
            stopped='连接中断，未继续导入。';
          }else failed(errorMessage(error));
        }
      }
      if(failures.length)setImportReport({imported,failures});
      else notify(files.length===1?`已导入 ${files[0].name}`:`已导入 ${imported} 份资料`);
    }finally{
      busyRef.current=false;
      setBusy(false);
    }
  };
  const saveOriginal=async(id,name)=>{try{await downloadOriginal(id,name);notify('已准备原件保存')}catch(error){notify(errorMessage(error))}};
  const exportProject=async()=>{try{const body=await request('/api/export');downloadProject(body.result);notify('已准备项目导出文件')}catch(e){notify(e.message)}};
  useEffect(()=>{const saved=async event=>{const item=event.detail;if(!item||typeof item.projectId!=='string'||!Number.isSafeInteger(item.revision)||item.revision<0)return;try{await request('/api/session/saved',{method:'POST',body:JSON.stringify({projectId:item.projectId,revision:item.revision})});notify('项目文件已保存')}catch(e){notify(`项目文件已保存，但保存状态确认失败：${errorMessage(e)}`)}};window.addEventListener('cytisus:project-saved',saved);return()=>window.removeEventListener('cytisus:project-saved',saved)},[notify]);
  const openFile=useCallback(async file=>{if(!file)return false;if(file.size>64*1024*1024){notify('项目文件超过 64 MiB 上限。');return false;}try{const raw=(await file.text()).replace(/^\uFEFF/,'');const parsed=JSON.parse(raw);if(!isProjectEnvelope(parsed))throw Error('这不是有效的 Cytisus 项目。请打开 .cytis 项目文件。');const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(raw));
    setPendingProject({project:parsed,sourceFileSha256:Array.from(new Uint8Array(hash),byte=>byte.toString(16).padStart(2,'0')).join('')});setDialog({type:'open-project'});return true}catch(e){notify(e.message||'项目文件读取失败。');return false}finally{if(projectInput.current)projectInput.current.value=''}},[notify]);
  useEffect(()=>{const receive=async event=>{const item=event.detail;if(!item||typeof item.id!=='string'||typeof item.text!=='string')return;if(documentEdit){notify('请先保存或取消正文编辑，再打开项目。');readyForNativeProject(item.id);return;}nativeProjectId.current=item.id;const opened=await openFile({size:new TextEncoder().encode(item.text).length,text:async()=>item.text});if(!opened){readyForNativeProject(nativeProjectId.current);nativeProjectId.current=null}};window.addEventListener('cytisus:open-project',receive);return()=>window.removeEventListener('cytisus:open-project',receive)},[openFile,documentEdit,notify]);
  useEffect(()=>{
    const receive=event=>{if(typeof event.detail==='string'&&/^[a-f0-9-]{36}$/.test(event.detail))setApprovalLink(event.detail)};
    window.addEventListener('cytisus:open-approval',receive);
    return()=>window.removeEventListener('cytisus:open-approval',receive);
  },[]);
  useEffect(()=>{
    if(ready&&!documentEdit&&approvalLink&&(!dialog||dialog.type==='controls')){
      setDialog({type:'controls',approvalId:approvalLink});setApprovalLink(null);
    }
  },[ready,approvalLink,dialog,documentEdit]);
  useEffect(()=>{if(ready&&dialog?.type!=='open-project'){readyForNativeProject(nativeProjectId.current);nativeProjectId.current=null}},[ready,dialog?.type]);
  const confirmOpen=async()=>{if(busyRef.current||!pendingProject||!confirmDiscardProjectDrafts())return;busyRef.current=true;setBusy(true);try{const body=await request('/api/import-project',{method:'POST',body:JSON.stringify({...pendingProject,expectedRevision:stateRef.current.project.revision,requestId:crypto.randomUUID()})});absorb(body.state);showDocumentCoding();setDialog(null);setPendingProject(null);notify('项目已打开，原工作区可用“撤销”恢复')}catch(e){notify(e.message)}finally{busyRef.current=false;setBusy(false)}};
  const codingLocked=()=>{notify('请先创建研究项目');setDialog({type:'workflow'});};
  const openCodingDialog=(type,code)=>{
    if(taskGuided){
      if(!codingTask.run){codingLocked();return;}
      if(!codingTask.layer){notify('正在读取研究任务码本');return;}
    }
    setDialog({type,code,runId:taskGuided?codingTask.run?.id:undefined});
  };
  const codingAction=async(action,payload={},message,expectedRevision,runId=codingTask.run?.id)=>{
    if(!dshWorkbench)return act(action,payload,message,expectedRevision);
    if(!runId){if(taskGuided){codingLocked();return false;}return act(action,payload,message,expectedRevision);}
    if(busyRef.current)return false;
    if(codingTask.layer?.runId!==runId){notify('研究任务已切换，请重新选择编码');return false;}
    if(codingTask.layer.revision!==stateRef.current.project.revision){notify('正在刷新码本，请稍后重试');return false;}
    busyRef.current=true;setBusy(true);
    try{
      const {result}=await request('/api/research-runs/'+encodeURIComponent(runId)+'/coding-layer',{method:'POST',body:JSON.stringify({
        action,payload,expectedRevision:expectedRevision??stateRef.current.project.revision,
        codebookVersionId:codingTask.layer.codebookReview?.id,
      })});
      await refresh();if(message)notify(message);
      return result??true;
    }catch(cause){notify(errorMessage(cause));return false;}
    finally{busyRef.current=false;setBusy(false);}
  };
  const apply=async (memo,sceneBasis)=>{const s=stateRef.current.selection;if(!document||s.documentId!==document.id)return false;return codingAction('apply_coding',{...s,codeId:selectedCode,quote:document.text.slice(s.start,s.end),memo,...(sceneBasis?{sceneBasis}:{})},'编码已应用到研究项目')};
  const codeMap=useMemo(()=>new Map(projectCodes.map(c=>[c.id,c])),[projectCodes]);
  const close=useCallback(()=>{setDialog(null);setPendingProject(null)},[]);
  const locateSceneEvidence=useCallback(anchor=>{
    const state=stateRef.current;
    if(!state.documents.some(item=>item.id===anchor.documentId&&item.sha256===anchor.sha256)){
      notify('资料正文已更新，请先复核这个片段。');
      return false;
    }
    return locateSelection(anchor,state.project.revision);
  },[locateSelection,notify]);
  const locateAnalysisSceneEvidence=useCallback(async anchor=>{
    if(await locateSceneEvidence(anchor)){setInspectorTab('scenes');close()}
  },[close,locateSceneEvidence]);
  const openScene=useCallback(async scene=>{
    if(!confirmDiscardSuggestionDraft())return false;
    await locateSceneEvidence(scene.anchor);
    setFocusedSceneId(scene.id);
    setInspectorTab('scenes');
    close();
    return true;
  },[close,locateSceneEvidence]);
  const locate=useCallback(async(documentId,start,end)=>{if(!confirmDiscardSuggestionDraft())return;showDocumentCoding();if(await act('select_document',{documentId})===false)return;await act('select_range',{documentId,start,end})},[act,showDocumentCoding]);
  const locateReportEvidence=useCallback(async(documentId,start,end,sha256)=>{
    const matches=()=>stateRef.current.project.id===projectId&&stateRef.current.documents.some(doc=>doc.id===documentId&&doc.sha256===sha256);
    if(!matches()){notify('资料或项目已变化，请重新核查此引文。');return;}
    if(!confirmDiscardSuggestionDraft())return;
    if(!await locateSelection({documentId,start,end},stateRef.current.project.revision)||!matches())return;
    showDocumentCoding();
    setDialog(current=>current?.type==='workflow'?null:current);
  },[projectId,notify,locateSelection,showDocumentCoding]);
  useEffect(()=>{
    if(researchExperts&&window.parent!==window)return followCodingProgress(projectId,request);
  },[researchExperts,projectId]);
  const requestedChat=useRef(null);
  const showCodingReview=(runId,concrete=false)=>{
    if(!selectResearchCodingTask(projectId,runId))return;
    setInspectorVisibility(false);
    setReviewNavigation(value=>({key:value.key+1,project:false,task:concrete}));
    setInspectorTab('suggestions');
  };
  useEffect(()=>{
    if(!researchExperts||window.parent===window)return;
    const task=ready&&codingTask.loaded?codingTask.run:null;
    const role=task?(task.protocol.assistant??'qualitative'):null;
    const lookup=new AbortController();
    const publishWorkspace=()=>{
      const target=requestedChat.current;
      const threadId=task&&target?.projectId===projectId&&target.runId===task.id&&target.role===role
        ?target.threadId:null;
      if(codingTask.loaded)requestedChat.current=null;
      window.parent.postMessage({type:'cytisus:expert-workspace',projectId,
        taskVersion:JSON.stringify([workspaceGeneration,task?.codebookDraftSession,task?.inputsSha256]),
        taskInfo:task?[task.title,({inductive:'归纳',deductive:'演绎',hybrid:'混合'})[task.protocol.approach],
          ({prepared:'准备',reading:'阅读',coding:'编码',synthesizing:'综合',ready:'已确认'})[task.stage]].filter(Boolean).join(' · '):'',
        runId:task?.id??null,role,threadId},'*');
    };
    publishWorkspace();
    const listener=async event=>{
      if(event.source!==window.parent)return;
      const data=event.data;
      if(data?.type==='cytisus:dsh-session'){publishWorkspace();return;}
      if(data?.type==='cytisus:open-thread'&&data.projectId===projectId){
        if(!task||dialog||documentEdit||busy||codebookRunning){
          notify('请先结束当前操作并关闭弹窗，再切换研究任务。');return;
        }
        try{
          const runs=await codingTasks(lookup.signal,data.runId);
          if(lookup.signal.aborted||stateRef.current.project.id!==projectId)return;
          const next=runs.find(run=>run.id===data.runId);
          if(!next||(next.protocol.assistant??'qualitative')!==data.role){
            notify('原研究任务已归档、已删除或助手已变更，无法继续此会话。');return;
          }
          if(selectResearchCodingTask(projectId,next.id))requestedChat.current=data;
        }catch(error){if(!lookup.signal.aborted)notify(errorMessage(error));}
        return;
      }
      if(data?.type==='cytisus:chats'&&event.ports[0]&&data.projectId===projectId){
        const channel=event.ports[0];
        try{
          const {result}=await request('/api/workbench-chats',data.chats?
            {method:'POST',body:JSON.stringify({chats:data.chats,version:data.version})}:{});
          channel.postMessage(result);
        }catch(cause){channel.postMessage({error:errorMessage(cause)});}
        finally{channel.close();}
        return;
      }
      if(data?.type==='cytisus:expert-locate'&&data.projectId===projectId){
        const hit=data.citation;
        const stale=()=>notify('引文或研究任务已变化，请重新检索。');
        if(!task||task.id!==data.runId||role!==data.role||!task.protocol.sourceIds.includes(hit?.documentId)||
          !Number.isSafeInteger(hit.start)||!Number.isSafeInteger(hit.end)||hit.start<0||hit.start>=hit.end)return stale();
        try{
          const {result:doc}=await request('/api/documents/'+encodeURIComponent(hit.documentId),{signal:lookup.signal});
          if(lookup.signal.aborted)return;
          if(hit.sha256!==doc.sha256||hit.end>doc.text.length||doc.text.slice(hit.start,hit.end)!==hit.quote)return stale();
          await locateReportEvidence(hit.documentId,hit.start,hit.end,hit.sha256);
        }catch(error){if(!lookup.signal.aborted)notify(errorMessage(error));}
        return;
      }
      const port=event.ports[0];
      if(data?.type!=='cytisus:expert-request'||!port||!['qualitative','literature'].includes(data.role))return;
      const reply=payload=>port.postMessage(payload);
      const controller=new AbortController();
      port.onmessage=event=>{if(event.data?.type==='pause')controller.abort();};
      try{
        if(data.projectId!==projectId){reply({error:'工作区已切换，请重新发送。'});return;}
        if(!task||task.id!==data.runId||role!==data.role){
          reply({error:'请先创建或选择研究项目，再向对应助手发送消息。'});return;
        }
        const revision=stateRef.current.project.revision;
        const input={
          projectId,message:data.message,assistant:role,history:data.history,threadId:data.threadId,followUp:data.followUp,
          researchRunId:task.id,activeResearchRunId:task.id,
        };
        // Preserve the current question and the existing request limit for escaped text.
        const encoder=new TextEncoder();
        while(input.history?.length&&encoder.encode(JSON.stringify(input)).length>24*1024)input.history=input.history.slice(1);
        const {result}=await request('/api/research-assistant/chat',{method:'POST',signal:controller.signal,onProgress:progress=>reply({progress}),body:JSON.stringify(input)});
        if(stateRef.current.project.id!==projectId||revision!==stateRef.current.project.revision){reply({error:'工作区已变化，请重新发送。'});return;}
        reply({result});
      }catch(cause){reply(controller.signal.aborted?{paused:true}:{error:errorMessage(cause)});}
      finally{port.close();}
    };
    window.addEventListener('message',listener);
    return()=>{lookup.abort();window.removeEventListener('message',listener)};
  },[projectId,ready,dialog,documentEdit,busy,codebookRunning,notify,locateReportEvidence,codingTask.loaded,codingTask.run,workspaceGeneration]);
  const affectedResearchRuns=dialog?.type==='delete-document'
    ? state.memos.filter(memo=>researchUsesDocument(memo,dialog.doc.id)).length : 0;
  const workbench=<div className={dshWorkbench?"app-shell dsh-workbench":"app-shell"}><input hidden type="file" ref={fileInput} multiple accept=".txt,.md,.markdown,.csv,.json,.docx,.pdf" aria-label="导入研究文件" onChange={e=>importFiles([...e.target.files])}/><input hidden type="file" ref={projectInput} accept=".cytis,.json" aria-label="打开工作台项目" onChange={e=>openFile(e.target.files[0])}/>
    <header className="app-header" inert={Boolean(documentEdit)}><div className="brand"><Brand/><div><strong>Cytisus</strong><span>定性分析 · Agent 工作台</span></div></div><div className="project-switch"><button aria-label={`项目菜单：${state.project.name}`} title={state.project.name} onClick={()=>setProjectMenu(!projectMenu)}><span>{state.project.name}</span><Icon name="chevron" size={14}/></button>{projectMenu?<div className="project-menu"><button onClick={()=>{setProjectMenu(false);setDialog({type:'rename'})}}>修改项目名称</button><button disabled={codebookRunning} onClick={()=>{setProjectMenu(false);projectInput.current.click()}}>打开工作台项目</button><button disabled={codebookRunning} onClick={()=>{setProjectMenu(false);setDialog({type:'new'})}}>新建空白项目</button>{dshWorkbench?<button disabled={!ready} onClick={()=>{setProjectMenu(false);setDialog({type:'controls'})}}>Agent 操作审批</button>:null}{dshWorkbench?<button onClick={()=>{setProjectMenu(false);setDialog({type:'storage'})}}>本地数据</button>:null}</div>:null}</div><div className="header-actions">{dshWorkbench?<Button icon="folder" aria-label="资料与码本" onClick={()=>setSourceShelf(shown=>!shown)}>资料与码本</Button>:null}<Button icon="folder" disabled={!ready} onClick={()=>setDialog({type:'workflow'})}>{dshWorkbench?'研究':'研究工具包'}</Button><Button icon="chart" disabled={!ready} onClick={()=>setDialog({type:'analysis',tab:'overview'})}>分析</Button><Button icon="undo" disabled={busy||!ready||codebookRunning} onClick={()=>act('undo',{},'已撤销上一步内容修改')}>回退</Button><Button icon="export" disabled={!ready||busy} onClick={exportProject}>导出项目</Button></div></header>
    {error?<div className="connection-error" role="alert"><Icon name="info" size={17}/>{error}<button onClick={()=>refresh().catch(e=>notify(e.message))}>重新连接</button></div>:null}
    {importReport?<section className="import-result" role="status">
      <div><strong>成功导入 {importReport.imported} 份，{importReport.failures.length} 份需要检查</strong>
        <button type="button" className="text-button" onClick={()=>setImportReport(null)}>关闭导入结果</button>
      </div>
      <ul>{importReport.failures.map(({name,message},index)=><li key={index}>{name} · {message}</li>)}</ul>
    </section>:null}
    <div className={'workspace'+(sourceShelf?'':' workspace-without-shelf')+(dshWorkbench?' dsh-resizable':'')+(inspectorCollapsed?' inspector-collapsed':'')}>{sourceShelf?<Sidebar sourceLocked={codebookRunning} codingTask={taskGuided?codingTask:null} onCodingLocked={()=>notify('请先创建研究项目')} inert={Boolean(documentEdit)} busy={!ready||busy} state={state} activeId={docId} selectedCode={inspectorMode==='code'?selectedCode:''} documentNavigation={documentNavigation} onSelectDocument={documentId=>{if(!confirmDiscardSuggestionDraft())return;if(inspectorTab!=='scenes')showDocumentCoding();if(stateRef.current.selection.documentId!==documentId)act('select_document',{documentId})}} onDeleteDocument={doc=>setDialog({type:'delete-document',doc,projectId:state.project.id,revision:state.project.revision})} onSelectCode={openCode} onEditCode={code=>openCodingDialog('code',code)} onDeleteCode={code=>openCodingDialog('delete-code',code)} onCreate={()=>openCodingDialog('code')} onImport={()=>fileInput.current.click()} onOpenProject={()=>projectInput.current.click()} onHistory={()=>setDialog({type:'history'})} onOrganize={()=>setDialog({type:'analysis',tab:'organize'})}/>:null}<Reader sourceLocked={codebookRunning} state={codingState} document={currentDocument} edit={documentEdit} editChanged={editChanged} onStartEdit={()=>setDocumentEdit({projectId:state.project.id,document:currentDocument})} onCloseEdit={()=>setDocumentEdit(null)} onSaveEdit={saveDocumentEdit} codeMap={codeMap} onSelect={selectRange} onClearSelection={selectRangeOnly} onOpenCode={openCode} onImport={()=>fileInput.current.click()} onDemo={async()=>{if(await act('load_demo',{},'已载入合成示例，可自由练习编码'))showDocumentCoding()}} onDownloadOriginal={saveOriginal} busy={busy}/>{dshWorkbench?<ReaderDivider disabled={Boolean(documentEdit)} collapsed={inspectorCollapsed} onToggle={()=>setInspectorVisibility(!inspectorCollapsed)}/>:null}<Inspector collapsed={inspectorCollapsed} key={workspaceGeneration} taskCodeSelection={taskCodeSelection?.projectId===projectId?taskCodeSelection:null} onSelectTaskCode={openTaskCode} reviewNavigation={reviewNavigation} inert={Boolean(documentEdit)} state={codingState} projectState={state} codingTask={taskGuided?codingTask:null} guided={taskGuided} projectFallback={projectFallback} codingLocked={taskGuided&&!codingTask.run} onCodingLocked={codingLocked} document={currentDocument} selectedCode={selectedCode} setSelectedCode={setSelectedCode} tab={inspectorTab} setTab={setInspectorTab} mode={inspectorMode} onBackToDocument={showDocumentCoding} onApply={apply} onCreate={()=>openCodingDialog('code')} onEdit={code=>openCodingDialog('code',code)} onLocate={selectRangeOnly} onLocateDetail={locateDetail} onRemove={id=>codingAction('remove_coding',{id},'编码已移除，可撤销')} onReviewDecision={act} onReviewLocate={locateSelection} notify={notify} busy={busy} sceneProps={{onAct:act,onLocate:locateSceneEvidence,onAnalysis:()=>setDialog({type:'analysis',tab:'scenes'}),focusId:focusedSceneId,onFocus:setFocusedSceneId}}/></div>
    <footer className="status-bar" inert={Boolean(documentEdit)}><span title="已提交的改动保存在本机，可导出项目副本备份"><span className={`save-indicator ${error?'offline':''}`}><Icon name={error?'info':'check'} size={12}/></span>{error?'连接已断开':busy?'正在保存…':ready?'工作区已保存在本机':'正在连接…'}<span className="revision">版本 {state.project.revision}</span></span></footer>
    {toast?<div className="toast" role="status">{toast}{undoToast&&state.project.id===undoToast.projectId&&state.project.revision===undoToast.revision?<button className="toast-undo" disabled={busy} onClick={()=>act('undo',{expectedAction:undoToast.action,expectedRevision:undoToast.revision,projectId:undoToast.projectId},'已撤销上一步内容修改',undoToast.revision)}>撤销</button>:null}</div>:null}
    {dialog?.type==='delete-document'?<Dialog title="删除资料" onClose={close}>
      <p>从当前项目删除「{dialog.doc.name}」？</p>
      <p className="notice">相关编码引用、建议、案例关联和可回查引证也会移除。电脑中的原文件会保留。</p>
      {affectedResearchRuns?<p>涉及 {affectedResearchRuns} 个研究任务。请到「研究工具包」重新核查研究范围和报告。</p>:null}
      <p className="muted small">报告或备忘录内手工写入的文字仍会保留，可能含有已删除资料的原话。分享前请检查。误删可通过「撤销」恢复。</p>
      <footer><Button onClick={close} disabled={busy}>取消</Button><Button primary disabled={busy} onClick={async()=>{
        if(stateRef.current.project.id!==dialog.projectId){close();return}
        if(await act('delete_document',{id:dialog.doc.id},undefined,dialog.revision)){
          close();notify('资料已删除');setUndoToast({action:'delete_document',projectId:dialog.projectId,revision:dialog.revision+1})
        }
      }}>删除资料</Button></footer>
    </Dialog>:null}
    {dialog?.type==='delete-code'?<DeleteCodeDialog state={codingState} code={dialog.code} busy={busy} onClose={close} onDelete={async(payload,revision,projectId)=>{if(await codingAction('delete_code',payload,undefined,revision,dialog.runId)){close();notify('编码已删除');setUndoToast({action:'delete_code',projectId,revision:revision+1})}}}/>:null}
    {dialog?.type==='code'?<CodeDialog state={codingState} editing={dialog.code} busy={busy} onClose={close} onSubmit={async(payload,revision)=>{const result=await codingAction(dialog.code?'update_code':'create_code',payload,dialog.code?'编码已更新':'编码已创建',revision,dialog.runId);if(result){setSelectedCode(result.id);close()}}}/>:null}
    {dialog?.type==='new'||dialog?.type==='rename'?<ProjectDialog mode={dialog.type} name={state.project.name} busy={busy} onClose={close} onSubmit={async name=>{if(dialog.type==='new'&&!confirmDiscardProjectDrafts())return;if(await act(dialog.type==='new'?'new_project':'rename_project',{name},'工作区已更新')){if(dialog.type==='new')showDocumentCoding();close()}}}/>:null}
    <Suspense fallback={<Dialog title="打开面板" onClose={close}><p role="status">正在加载…</p></Dialog>}>
    {dialog?.type==='controls'?<ResearchControlsDialog key={projectId} state={state} focusId={dialog.approvalId} onShowAll={()=>setDialog({type:'controls'})} onClose={close} onToast={notify}/>:null}
    {dialog?.type==='chat-inbox'?<ChatResearchInbox initialId={dialog.chatId} onClose={close}
      onOpenProjectResearch={()=>setDialog({type:'workflow'})}/>:null}
    {workflowVisible||codebookRunning?<div hidden={!workflowVisible}><ResearchWorkflowDialog visible={workflowVisible} codebookRunning={codebookRunning} onGenerationChange={setCodebookRunning} key={projectId} state={state} guided={dshWorkbench} researchExperts={researchExperts} assistantRole={codingTask.run?.protocol.assistant??'qualitative'}
 onOpenCodingReview={showCodingReview} onClose={close} onToast={notify} onLocate={locateReportEvidence} onRefresh={refresh}/></div>:null}
    {dialog?.type==='storage'?<Dialog title="本地数据" onClose={close}><StorageFolder notify={notify}/></Dialog>:null}
    {dialog?.type==='analysis'?<AnalysisDialog key={`analysis:${analysisRunId||'project'}`} state={codingState} researchRunId={analysisRunId} researchTaskTitle={codingTask.run?.title||''} onClose={close} onToast={notify} onAct={act} onCodingAct={(action,payload,message,expectedRevision)=>(dshWorkbench&&analysisRunId)?codingAction(action,payload,message,expectedRevision,analysisRunId):act(action,payload,message,expectedRevision)} onLocate={locate} busy={busy} initialTab={dialog.tab} selectedCode={inspectorMode==='code'?selectedCode:''} onOpenScene={openScene} onLocateScene={locateAnalysisSceneEvidence}/>:null}
    </Suspense>
    {dialog?.type==='open-project'?<Dialog title="打开工作台项目" onClose={close}><p>即将打开“{pendingProject?.project?.project?.name||'未命名项目'}”。</p><p className="notice">当前工作区会被替换。建议先导出当前项目；打开后也可通过“撤销”恢复原工作区。支持 .cytis 项目和旧版 JSON 项目。打开前会校验完整项目结构。</p><footer><Button onClick={exportProject}>先导出当前项目</Button><Button primary disabled={busy} onClick={confirmOpen}>确认打开</Button></footer></Dialog>:null}
    {dialog?.type==='history'?<Dialog title="操作记录" onClose={close} wide><p className="muted">记录最近 100 次操作。撤销会恢复内容，同时保留操作历史。</p><div className="history-list">{state.activity.length?[...state.activity].reverse().map(event=><div className="history-row" key={event.id}><Icon name={event.channel==='agent'?'link':'check'} size={17}/><div><strong>{event.summary}</strong><small>{event.actor} · 版本 {event.revision}</small></div><time>{DATE.format(new Date(event.createdAt))}</time></div>):<p className="panel-empty">还没有操作记录。</p>}</div><footer><Button onClick={close}>关闭</Button></footer></Dialog>:null}
  </div>;
  return workbench;
}
