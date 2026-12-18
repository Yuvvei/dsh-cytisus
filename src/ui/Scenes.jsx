import React,{useMemo,useState} from 'react';
import {downloadText,errorMessage,readFileBase64,request} from './api.js';
import './Scenes.css';

export const SCENE_OUTCOMES = {
  pending:'待判断', agreement:'一致', partial:'部分一致或补充', tension:'有张力',
  conflict:'直接冲突', unmentioned:'一侧未提及', missing:'缺少可比材料',
};
const STATUS = {draft:'草稿',confirmed:'已确认',stale:'待复核'};
const NOTE_KIND = {observation:'现场观察',reported:'转述',interpretation:'研究者解释',unclassified:'待分类'};
const TARGET = {interview:'访谈当时',recalled:'话里提到的事',other:'另一独立事件',unknown:'尚不清楚'};
const SCOPE = {segment:'具体片段',background:'整次背景',theme:'按主题对读',unlocated:'待定位'};
const ORIGIN = {independent:'独立观察',derived:'同源摘记',unknown:'尚不清楚'};
const ROLES = {other:'研究资料',transcript:'访谈逐字稿','field-note':'现场备忘录'};
const EMPTY = [];
const sceneRequest = async payload => (await request('/api/scene-query',{method:'POST',body:JSON.stringify(payload)})).result;
const blankNote = {kind:'observation',target:'unknown',scope:'unlocated',origin:'unknown',observedAt:'',recordedAt:'',recordedBy:''};

export function sceneSelection(document,selection) {
  if (!document || document.id!==selection.documentId || selection.start>=selection.end) return null;
  return documentAnchor(document,selection.start,selection.end);
}

function documentAnchor(document,start=0,end=document.text.length) {
  const quote=document.text.slice(start,end);
  return quote.trim()?{documentId:document.id,start,end,quote,sha256:document.sha256}:null;
}

function documentName(state,id) {
  return state.documents.find(item=>item.id===id)?.name || '资料已移除';
}

function Choices({title,values,value,onChange}) {
  return <label>{title}<select value={value} onChange={event=>onChange(event.target.value)}>
    {Object.entries(values).map(([id,label])=><option key={id} value={id}>{label}</option>)}
  </select></label>;
}

export function SceneEvidence({state,side,onLocate,label}) {
  const linked=side?.noteId&&state.scenes?.find(item=>item.id===side.sceneId)?.notes.find(item=>item.id===side.noteId);
  const anchor=linked?linked.anchor:side?.documentId?side:null;
  const quote=anchor?.quote??linked?.memoText;
  const noteTitle=linked?.memoId&&(linked.memoTitle||state.memos.find(item=>item.id===linked.memoId)?.title||'分析备忘录');
  return <section className="scene-evidence">
    <strong>{label || (linked?NOTE_KIND[linked.kind]:'原文')}</strong>
    {quote?<><blockquote>{quote}</blockquote><small>{anchor?documentName(state,anchor.documentId):noteTitle}{linked?.memoRevision? ' · 已固定版本':''}</small></>:<p className="muted small">未关联材料</p>}
    {linked?<p className="muted small">{[TARGET[linked.target],SCOPE[linked.scope],ORIGIN[linked.origin],
      linked.observedAt&&'事件 '+linked.observedAt,linked.recordedAt&&'记录 '+linked.recordedAt,linked.recordedBy||linked.memoAuthor].filter(Boolean).join(' · ')}</p>:null}
    {anchor&&onLocate?<button type="button" className="text-button" onClick={()=>onLocate(anchor)}>定位原文</button>:null}
  </section>;
}

function hydrateScene(scene) {
  const {id,title,description='',anchor,scope,conditions,notes,status,version}=scene;
  return {id,title,description,anchor,scope,conditions,notes,version,status:status==='stale'?'draft':status};
}

function newScene(anchor,scope) {
  return {title:'',description:'',anchor,scope,conditions:[],notes:[],status:'confirmed'};
}

function NoteEditor({state,current,onAdd,onCancel,onImport}) {
  const [draft,setDraft]=useState(blankNote);
  const [source,setSource]=useState('selection');
  const [id,setId]=useState('');
  const [pasted,setPasted]=useState('');
  const [name,setName]=useState('');
  const [file,setFile]=useState(null);
  const [imported,setImported]=useState(null);
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState('');
  const change=(key,value)=>setDraft(prev=>({...prev,[key]:value}));
  const memos=state.memos.filter(memo=>!memo.body?.startsWith('{"format":"cytisus-research-run"'));
  const reference=async()=>{
    setLoading(true);
    setError('');
    try {
      if(source==='selection')return onAdd({...draft,anchor:current});
      if(source==='memo')return onAdd({...draft,memoId:id});
      if(source==='document'){
        const response=await request('/api/documents/'+encodeURIComponent(id));
        const anchor=documentAnchor(response.result);
        if(!anchor)throw Error('资料没有可关联的正文。');
        return onAdd({...draft,anchor});
      }
      if(imported) {
        const anchor=documentAnchor(imported);
        if(!anchor)throw Error('备忘录没有可关联的正文。');
        return onAdd({...draft,anchor});
      }
      const result=await onImport(file?{name:file.name,mimeType:file.type,base64:await readFileBase64(file)}:{name:name.trim()||'现场备忘录.txt',text:pasted});
      if(!result)return;
      const documentId=result.document?.id||result.documentId||result.id;
      setImported((await request('/api/documents/'+encodeURIComponent(documentId))).result);
    } catch(error) {
      setError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  };
  const valid=source==='selection'?Boolean(current):source==='import'?Boolean(imported||file||pasted.trim()):Boolean(id);
  return <div className="scene-form scene-note-form">
    <Choices title="引用来源" values={{selection:'阅读器选区',document:'已有资料全文',memo:'现有分析备忘录',import:'粘贴或导入现场备忘录'}} value={source} onChange={value=>{setSource(value);setId('')}}/>
    {source==='selection'?<small className="muted">{current?'已选中 '+documentName(state,current.documentId):'请先到阅读器选中摘录。可以切换资料，场景草稿会保留。'}</small>:null}
    {source==='document'||source==='memo'?<label>{source==='memo'?'分析备忘录':'资料'}<select value={id} onChange={event=>setId(event.target.value)}>
      <option value="">请选择</option>
      {(source==='memo'?memos:state.documents).map(item=><option value={item.id} key={item.id}>{item.name||item.title}</option>)}
    </select></label>:null}
    {source==='import'&&!imported?<><label>文件<input type="file" accept=".txt,.md,.markdown,.csv,.json,.docx,.pdf" onChange={event=>setFile(event.target.files[0]||null)}/></label>
      {!file?<><label>备忘录名称<input value={name} onChange={event=>setName(event.target.value)} maxLength={170}/></label>
        <label>备忘录正文<textarea rows={4} value={pasted} onChange={event=>setPasted(event.target.value)}/></label></>:null}</>:null}
    {source==='import'&&imported?<section className="scene-evidence"><strong>{imported.name} · 正文预览</strong><blockquote>{imported.text}</blockquote>
      <small>关联前可检查正文。文档中的批注或图片等内容可能只保存在原件中。</small></section>:null}
    <Choices title="记录内容" values={NOTE_KIND} value={draft.kind} onChange={value=>change('kind',value)}/>
    <Choices title="所指事件" values={TARGET} value={draft.target} onChange={value=>change('target',value)}/>
    <Choices title="对应范围" values={SCOPE} value={draft.scope} onChange={value=>change('scope',value)}/>
    <Choices title="来源关系" values={ORIGIN} value={draft.origin} onChange={value=>change('origin',value)}/>
    <label>事件时间或顺序<input placeholder="例如 访谈后半段" maxLength={200} value={draft.observedAt} onChange={e=>change('observedAt',e.target.value)}/></label>
    <label>记录时间<input placeholder="例如 访谈当天晚上" maxLength={200} value={draft.recordedAt} onChange={e=>change('recordedAt',e.target.value)}/></label>
    <label>记录者<input maxLength={200} value={draft.recordedBy} onChange={e=>change('recordedBy',e.target.value)}/></label>
    {error?<p className="analysis-error" role="alert">{error}</p>:null}
    <div className="scene-actions"><button className="button" type="button" onClick={reference} disabled={!valid||loading}>{source==='import'&&!imported?'导入并预览':'加入关联材料'}</button>
    <button className="text-button" type="button" disabled={loading} onClick={onCancel}>取消关联</button></div>
  </div>;
}

function ComparisonEditor({item,scene,state,current,busy,onSave,onCancel,onLocate}) {
  const [draft,setDraft]=useState(()=>item?{
    id:item.id,expectedUpdatedAt:item.updatedAt,question:item.question,sceneIds:item.sceneIds,left:item.left,right:item.right,
    outcome:item.outcome,reason:item.reason,followUp:item.followUp,status:item.status==='stale'?'draft':item.status,
  }:{question:'',sceneIds:[scene.id],left:scene.anchor,right:null,outcome:'pending',reason:'',followUp:'',status:'draft'});
  const set=(key,value)=>setDraft(prev=>({...prev,[key]:value}));
  const choices=state.scenes.filter(candidate=>candidate.status==='confirmed');
  const canSave=draft.question.trim()&&(draft.left||draft.right)&&(
    ['pending','missing'].includes(draft.outcome)||(draft.left&&draft.right));
  const submit=status=>{
    const sceneIds=new Set(draft.sceneIds);
    for(const side of [draft.left,draft.right]){
      if(side?.sceneId)sceneIds.add(side.sceneId);
      if(side?.documentId){
        const matching=choices.filter(candidate=>candidate.scope!=='interview'&&side.documentId===candidate.anchor.documentId
          &&side.start>=candidate.anchor.start&&side.end<=candidate.anchor.end);
        if(!matching.some(candidate=>sceneIds.has(candidate.id))){
          const closest=matching.sort((a,b)=>(a.anchor.end-a.anchor.start)-(b.anchor.end-b.anchor.start))[0];
          if(closest)sceneIds.add(closest.id);
        }
      }
    }
    return onSave({...draft,sceneIds:[...sceneIds],status});
  };
  return <div className="scene-form">
    <h3>{draft.id?'编辑对读':'开始对读'}</h3>
    <label>要核对的问题或判断<input value={draft.question} maxLength={500} onChange={event=>set('question',event.target.value)}/></label>
    {['left','right'].map((side,index)=><div key={side}>
      <SceneEvidence state={state} side={draft[side]} label={index?'材料乙':'材料甲'} onLocate={onLocate}/>
      <div className="scene-actions"><button type="button" className="text-button" disabled={!current} onClick={()=>set(side,current)}>使用阅读器选区</button>
      <button type="button" className="text-button" disabled={!draft[side]} onClick={()=>set(side,null)}>清除</button></div>
      <label>从已关联材料中选取<select value="" onChange={event=>{
        const [sceneId,noteId]=event.target.value.split('/');
        if(sceneId&&noteId)set(side,{sceneId,noteId});
      }}>
        <option value="">选择备忘录或观察</option>
        {choices.filter(candidate=>draft.sceneIds.includes(candidate.id)).flatMap(candidate=>candidate.notes.map(note=>
          <option key={candidate.id+'/'+note.id} value={candidate.id+'/'+note.id}>{NOTE_KIND[note.kind]} · {String(note.anchor?.quote||note.memoText||'').slice(0,36)}</option>))}
      </select></label>
    </div>)}
    <Choices title="两份材料的关系" values={SCENE_OUTCOMES} value={draft.outcome} onChange={value=>set('outcome',value)}/>
    <label>判断理由或其他解释<textarea rows={2} maxLength={5000} value={draft.reason||''} onChange={e=>set('reason',e.target.value)}/></label>
    <label>下次想问什么<textarea rows={2} maxLength={5000} value={draft.followUp||''} onChange={e=>set('followUp',e.target.value)}/></label>
    <div className="scene-actions"><button type="button" className="button primary" disabled={busy||!canSave} onClick={()=>submit('confirmed')}>确认对读</button>
      <button type="button" className="button" disabled={busy||!canSave} onClick={()=>submit('draft')}>保存对读草稿</button>
      <button type="button" className="text-button" disabled={busy} onClick={onCancel}>取消</button>
    </div>
  </div>;
}

export function SceneComparisonCard({item,state,onLocate,children}) {
  return <article className="scene-comparison">
    <div className="scene-card-title"><h4>{item.question}</h4><span className="memo-status">{STATUS[item.status]} · {SCENE_OUTCOMES[item.outcome]}</span></div>
    <div className="scene-compare-evidence">
      <SceneEvidence state={state} side={item.left} label="材料甲" onLocate={onLocate}/>
      <SceneEvidence state={state} side={item.right} label="材料乙" onLocate={onLocate}/>
    </div>
    {item.reason?<p className="scene-interpretation">{item.reason}</p>:null}
    {item.followUp?<p className="small">待追问 · {item.followUp}</p>:null}
    {children}
  </article>;
}

function Context({sceneId,state,onLocate}) {
  const [context,setContext]=useState(null);
  const [error,setError]=useState('');
  const [working,setWorking]=useState(false);
  const load=async offset=>{
    setWorking(true);
    setError('');
    try{
      const data=await sceneRequest({operation:'context',sceneId,contextTurns:2,limit:30,offset,...(offset?{snapshotSha256:context.snapshotSha256}:{})});
      setContext(previous=>offset?{...data,items:[...previous.items,...data.items]}:data);
    }catch(error){setError(errorMessage(error))}finally{setWorking(false)}
  };
  return <div>
    <button type="button" className="text-button" disabled={working} onClick={()=>context?setContext(null):load(0)}>{context?'收起相邻问答':'查看相邻问答'}</button>
    {context?<div className="scene-form">{context.items.filter(item=>item.kind==='turn').map((item,index)=>
      <SceneEvidence key={index} state={state} side={item.citation} onLocate={onLocate} label={item.label||'发言'}/>
    )}{context.nextOffset!=null?<button type="button" className="text-button" disabled={working} onClick={()=>load(context.nextOffset)}>继续读取</button>:null}</div>:null}
    {error?<p className="analysis-error" role="alert">{error}</p>:null}
  </div>;
}

export function SceneInspector({state,document,active,busy,onAct,onLocate,onAnalysis,focusId,onFocus}) {
  const [draft,setDraft]=useState(null);
  const [editingNote,setEditingNote]=useState(false);
  const [comparisonDraft,setComparisonDraft]=useState(null);
  const [confirming,setConfirming]=useState('');
  const current=sceneSelection(document,state.selection);
  const scenes=state.scenes||EMPTY;
  const local=scenes.filter(scene=>scene.anchor.documentId===state.selection.documentId);
  const selected=scenes.find(scene=>scene.id===focusId);
  const set=(key,value)=>setDraft(previous=>({...previous,[key]:value}));
  const save=async status=>{
    const result=await onAct('save_scene',{...draft,status},status==='confirmed'?'场景已确认':'场景草稿已保存');
    if(result){onFocus(result.scene?.id||result.id||draft.id);setDraft(null)}
  };
  const saveComparison=async payload=>{
    if(await onAct('save_scene_comparison',payload,'对读已保存'))setComparisonDraft(null);
  };
  const importNote=payload=>onAct('import_document',{...payload,role:'field-note'},'现场备忘录已导入');
  const remove=async (action,id)=>{
    if(confirming!==id){setConfirming(id);return;}
    if(await onAct(action,{id},'记录已移除，可以撤销'))setConfirming('');
  };
  const edit=scene=>{setDraft(hydrateScene(scene));setComparisonDraft(null);setEditingNote(false)};
  return <div className="inspector-scroll scene-inspector" hidden={!active} data-unsaved-project-form={draft||comparisonDraft?'true':undefined}>
    <div className="scene-card-title"><h2>访谈场景</h2><button type="button" className="text-button" onClick={onAnalysis}>打开场景比较</button></div>
    <div className="scene-actions">
      <button type="button" className="button primary" disabled={!current||Boolean(draft)||Boolean(comparisonDraft)||busy} onClick={()=>setDraft(newScene(current,'segment'))}>选区设为场景</button>
      <button type="button" className="text-button" disabled={!document||Boolean(draft)||Boolean(comparisonDraft)||busy}
        onClick={()=>{const anchor=documentAnchor(document);if(anchor)setDraft(newScene(anchor,'interview'))}}>记录整次访谈背景</button>
    </div>
    <p className="muted small">选中原话设为场景。保存后可以关联笔记、对读和回查。</p>
    {document?<div className="scene-actions scene-role">
      <Choices title="当前资料用途" values={ROLES} value={state.documents.find(item=>item.id===document.id)?.role||'other'}
        onChange={role=>onAct('set_document_role',{id:document.id,role},'资料用途已保存')}/>
    </div>:null}
    {draft?<div className="scene-form">
      <h3>{draft.id?'编辑场景':'新建场景'}</h3>
      <SceneEvidence state={state} side={draft.anchor} label={draft.scope==='interview'?'整次访谈':'场景范围'} onLocate={onLocate}/>
      {current?<button type="button" className="text-button" disabled={busy} onClick={()=>setDraft(prev=>({...prev,anchor:current,scope:'segment'}))}>改用阅读器选区</button>:null}
      <label>场景名称<input value={draft.title} maxLength={200} onChange={event=>set('title',event.target.value)}/></label>
      <label>场景说明<textarea rows={2} value={draft.description} maxLength={5000} onChange={event=>set('description',event.target.value)}/></label>
      <h4>场景条件</h4>
      {draft.conditions.map((item,index)=><div className="scene-form scene-condition" key={index}>
        <label>条件名称<input placeholder="例如 负责人" value={item.name} maxLength={100} onChange={event=>replaceCondition(index,{name:event.target.value})}/></label>
        <label>条件值<input placeholder="例如 在场或已离场" value={item.value} maxLength={200} onChange={event=>replaceCondition(index,{value:event.target.value})}/></label>
        <label>条件依据<select value={item.noteId||''} onChange={event=>replaceCondition(index,{noteId:event.target.value||undefined})}>
          <option value="">研究者确认</option>
          {draft.notes.filter(note=>note.id&&note.kind==='observation'&&note.target==='interview'&&['segment','background'].includes(note.scope)).map(note=>
            <option value={note.id} key={note.id}>{String(note.anchor?.quote||note.memoText||'现场观察').slice(0,40)}</option>)}
        </select></label>
        <button type="button" className="text-button" onClick={()=>set('conditions',draft.conditions.filter((_,i)=>i!==index))}>移除条件</button>
      </div>)}
      <button type="button" className="text-button" onClick={()=>set('conditions',[...draft.conditions,{name:'',value:''}])}>添加场景条件</button>
      <h4>关联材料</h4>
      {draft.notes.map((note,index)=><div key={note.id||index}>
        <div className="scene-evidence"><strong>{NOTE_KIND[note.kind]} · {TARGET[note.target]} · {SCOPE[note.scope]}</strong>
          <blockquote>{note.anchor?.quote||note.memoText||state.memos.find(item=>item.id===note.memoId)?.title}</blockquote>
          {note.anchor?<button type="button" className="text-button" onClick={()=>onLocate(note.anchor)}>定位原文</button>:null}
        </div>
        <button type="button" className="text-button" onClick={()=>setDraft(prev=>({...prev,notes:prev.notes.filter((_,i)=>i!==index),conditions:prev.conditions.map(item=>item.noteId&&item.noteId===note.id?{...item,noteId:undefined}:item)}))}>取消此关联</button>
      </div>)}
      {editingNote?<NoteEditor state={state} current={current} onImport={importNote} onCancel={()=>setEditingNote(false)} onAdd={note=>{setDraft(prev=>({...prev,notes:[...prev.notes,note]}));setEditingNote(false)}}/>:
        <button type="button" className="text-button" onClick={()=>setEditingNote(true)}>关联现场备忘录或分析笔记</button>}
      <div className="scene-actions">
        <button type="button" className="button primary" disabled={!canSaveScene()} onClick={()=>save('confirmed')}>确认场景</button>
        <button type="button" className="button" disabled={!canSaveScene()} onClick={()=>save('draft')}>保存场景草稿</button>
        <button type="button" className="text-button" disabled={busy} onClick={()=>{setDraft(null);setEditingNote(false)}}>取消</button>
      </div>
    </div>:null}
    {selected&&!draft?<section className="scene-form">
      <div className="scene-card-title"><h3>{selected.title}</h3><span className="memo-status">{STATUS[selected.status]}</span></div>
      <SceneEvidence state={state} side={selected.anchor} label="访谈片段" onLocate={onLocate}/>
      {selected.description?<p>{selected.description}</p>:null}
      {selected.conditions.length?<p className="muted small">{selected.conditions.map(item=>item.name+' · '+item.value).join('　')}</p>:null}
      <Context key={selected.id} sceneId={selected.id} state={state} onLocate={onLocate}/>
      {selected.notes.map(note=><SceneEvidence key={note.id} state={state} side={{sceneId:selected.id,noteId:note.id}} onLocate={onLocate}/>)}
      {comparisonDraft?<ComparisonEditor key={comparisonDraft.id||'new'} item={comparisonDraft.id?comparisonDraft:null} scene={selected} state={state} current={current}
        onLocate={onLocate} busy={busy} onSave={saveComparison} onCancel={()=>setComparisonDraft(null)}/>:
        <div className="scene-actions">
          <button type="button" className="button primary" disabled={busy||selected.status==='stale'} onClick={()=>setComparisonDraft({})}>开始对读</button>
          <button type="button" className="text-button" disabled={busy} onClick={()=>edit(selected)}>编辑场景</button>
          <button type="button" className="text-button danger" disabled={busy} onClick={()=>remove('remove_scene',selected.id)}>{confirming===selected.id?'确认移除场景':'移除场景'}</button>
        </div>}
      {!comparisonDraft?state.sceneComparisons?.filter(item=>item.sceneIds.includes(selected.id)).map(item=>
        <SceneComparisonCard key={item.id} state={state} item={item} onLocate={onLocate}>
          <div className="scene-actions">
            <button className="text-button" type="button" disabled={busy} onClick={()=>setComparisonDraft(item)}>编辑对读</button>
            <button className="text-button danger" type="button" disabled={busy} onClick={()=>remove('remove_scene_comparison',item.id)}>{confirming===item.id?'确认移除对读':'移除对读'}</button>
          </div>
        </SceneComparisonCard>):null}
    </section>:null}
    {local.length?<div className="scene-form"><h3>当前资料的场景</h3>
      {local.map(scene=><button type="button" className="scene-list-item" aria-pressed={scene.id===focusId} key={scene.id}
        disabled={Boolean(draft)||Boolean(comparisonDraft)} onClick={()=>onFocus(scene.id)}><span>{scene.title}</span><small>{STATUS[scene.status]}</small></button>)}
    </div>:null}
  </div>;

  function replaceCondition(index,patch){
    set('conditions',draft.conditions.map((item,i)=>i===index?{...item,...patch}:item));
  }
  function canSaveScene(){
    return !busy&&!editingNote&&Boolean(draft.title.trim())&&draft.conditions.every(item=>item.name.trim()&&item.value.trim());
  }
}

export function SceneAnalysis({state,onLocate,onOpenScene,researchRunId=''}) {
  const [view,setView]=useState('evidence');
  const [outcome,setOutcome]=useState('');
  const [review,setReview]=useState('');
  const [condition,setCondition]=useState('');
  const [scope,setScope]=useState('configured');
  const [metric,setMetric]=useState('scenes');
  const [sourceRole,setSourceRole]=useState('transcript');
  const [codeId,setCodeId]=useState('');
  const [matrix,setMatrix]=useState(null);
  const [cell,setCell]=useState(null);
  const [working,setWorking]=useState(false);
  const [error,setError]=useState('');
  const conditions=useMemo(()=>[...new Set((state.scenes||EMPTY).flatMap(scene=>scene.conditions.map(item=>item.name)))],[state.scenes]);
  const conditionName=condition||conditions[0];
  const comparisons=(state.sceneComparisons||EMPTY).filter(item=>(!outcome||item.outcome===outcome)&&(!review||item.status===review));
  const query={conditionName,scope,metric,sourceRole,codeIds:codeId?[codeId]:undefined};
  const run=async operation=>{
    setWorking(true);
    setError('');
    try{
      const args=operation==='csv'&&matrix?matrix.query:query;
      const data=await sceneRequest({operation,...args,...(researchRunId?{researchRunId}:{})});
      if(operation==='csv')downloadText(typeof data==='string'?data:data.csv,'场景比较.csv','text/csv;charset=utf-8');
      else {setMatrix(data);setCell(null);}
    }catch(error){setError(errorMessage(error))}finally{setWorking(false)}
  };
  const openCell=async (rowId,codeId,offset=0)=>{
    setWorking(true);
    setError('');
    try{
      const data=await sceneRequest({operation:'cell',query:matrix.query,rowId,codeId,...(researchRunId?{researchRunId}:{}),
        snapshotSha256:matrix.snapshotSha256,querySha256:matrix.querySha256,offset,limit:30});
      setCell(current=>({...data,rowId,codeId,items:offset?[...current.items,...data.items]:data.items}));
    }catch(error){setError(errorMessage(error))}finally{setWorking(false)}
  };
  return <section className="scene-analysis" aria-label="场景比较">
    <div className="scene-actions">
      <button type="button" className={view==='evidence'?'button primary':'button'} aria-pressed={view==='evidence'} onClick={()=>setView('evidence')}>证据对读</button>
      <button type="button" className={view==='matrix'?'button primary':'button'} aria-pressed={view==='matrix'} onClick={()=>setView('matrix')}>交叉矩阵</button>
    </div>
    {view==='evidence'?<>
      <div className="scene-analysis-controls">
        <Choices title="对读结果" values={{'':'全部',...SCENE_OUTCOMES}} value={outcome} onChange={setOutcome}/>
        <Choices title="复核状态" values={{'':'全部',...STATUS}} value={review} onChange={setReview}/>
      </div>
      {comparisons.length?comparisons.map(item=><SceneComparisonCard key={item.id} state={state} item={item} onLocate={onLocate}>
        <div className="scene-actions">{item.sceneIds.map(id=>{
          const scene=state.scenes.find(candidate=>candidate.id===id);
          return scene?<button type="button" className="text-button" key={id} onClick={()=>onOpenScene(scene)}>{scene.title}</button>:null;
        })}</div>
      </SceneComparisonCard>):<p className="panel-empty">{outcome||review?'没有符合筛选条件的对读。':'在阅读器圈选原话，然后从右栏「场景」记录对读。'}</p>}
    </>:<>
      <div className="scene-analysis-controls">
        <label>场景条件<select value={conditionName||''} onChange={e=>setCondition(e.target.value)}>
          {!conditions.length?<option value="">尚未记录条件</option>:null}
          {conditions.map(name=><option key={name}>{name}</option>)}
        </select></label>
        <label>主题码<select value={codeId} onChange={e=>setCodeId(e.target.value)}>
          <option value="">全部编码</option>{state.codes.map(code=><option key={code.id} value={code.id}>{code.name}</option>)}
        </select></label>
        <Choices title="编码层级" values={{configured:'按编码设置',direct:'仅直接编码',aggregate:'含下级编码'}} value={scope} onChange={setScope}/>
        <Choices title="证据来源" values={{transcript:'访谈逐字稿','field-note':'已核实的现场摘录',all:'两类来源'}} value={sourceRole} onChange={setSourceRole}/>
        <Choices title="统计口径" values={{scenes:'场景数',references:'正式引用数'}} value={metric} onChange={setMetric}/>
      </div>
      <div className="scene-actions">
        <button type="button" className="button primary" disabled={working} onClick={()=>run('matrix')}>运行场景矩阵</button>
        <button type="button" className="button" disabled={working||!matrix} onClick={()=>run('csv')}>导出此结果 CSV</button>
      </div>
      {matrix?<><p className="muted small">数字用于找到证据。跨格可能引用同一场景。快照 {matrix.snapshotSha256.slice(0,12)} · 查询 {matrix.querySha256.slice(0,12)}</p>
        {matrix.rows.length&&matrix.columns.length?<div className="scene-matrix-scroll"><table className="analysis-table scene-matrix">
          <thead><tr><th scope="col">场景条件</th>{matrix.columns.map(column=><th scope="col" key={column.id}>{column.label}</th>)}</tr></thead>
          <tbody>{matrix.rows.map((row,index)=><tr key={row.id}><th scope="row">{row.label}</th>
            {matrix.cells[index].map((item,column)=><td key={item.codeId}><button type="button"
              aria-label={row.label+' · '+matrix.columns[column].label+' · 查看证据'} disabled={working}
              onClick={()=>openCell(row.id,item.codeId)}>{cellValue(item)}</button></td>)}
          </tr>)}</tbody>
        </table></div>:<p className="panel-empty">当前范围暂无可显示的场景或主题。</p>}
        {matrix.excluded? <Excluded items={matrix.excluded}/>:null}
      </>:null}
      {cell?<section className="scene-form scene-cell-detail">
        <div className="scene-card-title"><h3>格子证据 · {matrix.rows.find(row=>row.id===cell.rowId)?.label} · {matrix.columns.find(column=>column.id===cell.codeId)?.label}</h3>
          <button type="button" className="text-button" onClick={()=>setCell(null)}>收起证据</button></div>
        {cell.items.length?cell.items.map((item,index)=>{
          const scene=state.scenes.find(candidate=>candidate.id===item.sceneId);
          return <div key={index} className="scene-cell-entry">
            {item.citation?<SceneEvidence state={state} side={item.citation} label={item.sceneTitle||'命中原话'} onLocate={onLocate}/>:null}
            {scene?<button type="button" className="text-button" onClick={()=>onOpenScene(scene)}>打开场景与笔记</button>:null}
          </div>;
        }):<p className="panel-empty">本格没有符合条件的正式编码引用。</p>}
        {cell.nextOffset!=null?<button className="button" type="button" disabled={working} onClick={()=>openCell(cell.rowId,cell.codeId,cell.nextOffset)}>加载更多证据</button>:null}
      </section>:null}
    </>}
    {error?<p className="analysis-error" role="alert">{error}</p>:null}
  </section>;

  function cellValue(item){
    if(item.status==='no-material')return '无材料';
    if(item.denominator==null)return item.value;
    return item.denominator?item.value+' / '+item.denominator:'无材料';
  }
}

function Excluded({items}){
  const labels={draft:'草稿',stale:'待复核',unknownCondition:'条件值未记录'};
  const entries=Object.entries(items).filter(([,count])=>Number.isFinite(count)&&count>0);
  return entries.length?<p className="muted small">范围说明 · {entries.map(([key,count])=>(labels[key]||key)+' '+count).join(' · ')}</p>:null;
}
