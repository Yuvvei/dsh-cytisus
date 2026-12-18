import React,{useMemo,useState} from 'react';
import './CodeDetails.css';

// Only formal coding references are included here; pending suggestions remain in their own tab.
export function CodeDetails({state,selectedCode,onSelectCode,onLocate,onBack,onEdit}){
  const [childLimit,setChildLimit]=useState(40),[directLimit,setDirectLimit]=useState(40),[nestedLimit,setNestedLimit]=useState(40);
  const detail=useMemo(()=>{
    const byId=new Map(state.codes.map(code=>[code.id,code]));
    const code=byId.get(selectedCode);
    if(!code)return null;
    const path=[],seen=new Set();
    for(let node=code;node&&!seen.has(node.id);node=byId.get(node.parentId)){
      seen.add(node.id);path.unshift(node);
    }
    const children=new Map();
    for(const item of state.codes){
      if(!children.has(item.parentId))children.set(item.parentId,[]);
      children.get(item.parentId).push(item);
    }
    const levels=new Map(),descendantIds=new Set(),queue=(children.get(code.id)||[]).map(item=>({item,level:path.length+1}));
    for(let i=0;i<queue.length;i++){
      const {item,level}=queue[i];
      if(item.id===code.id||descendantIds.has(item.id))continue;
      descendantIds.add(item.id);
      if(!levels.has(level))levels.set(level,[]);
      levels.get(level).push(item);
      for(const child of children.get(item.id)||[])queue.push({item:child,level:level+1});
    }
    const direct=[],nested=[];
    for(const ref of state.codings){
      if(ref.codeId===code.id)direct.push(ref);
      else if(descendantIds.has(ref.codeId))nested.push(ref);
    }
    return {code,path,levels,direct,nested,byId,documents:new Map(state.documents.map(doc=>[doc.id,doc]))};
  },[state.codes,state.codings,state.documents,selectedCode]);
  if(!detail)return null;
  const {code,path,levels,direct,nested,byId,documents}=detail;
  const renderRefs=(refs,includeCode,limit,setLimit)=>refs.length?<div className="code-detail-ref-list">{refs.slice(0,limit).map(ref=><article className="code-detail-ref" key={ref.id}>
    <div className="code-detail-ref-meta">{documents.get(ref.documentId)?.name||'未知资料'}{includeCode?` · ${byId.get(ref.codeId)?.name||'未知编码'}`:''}</div>
    <button className="code-detail-quote" onClick={()=>onLocate(ref)} title="在原资料中定位">“{ref.text}”</button>
    {ref.memo?<p className="code-detail-ref-memo">备注：{ref.memo}</p>:null}
  </article>)}{refs.length>limit?<button className="code-detail-more" onClick={()=>setLimit(limit+40)}>显示更多（剩余 {refs.length-limit} 条）</button>:null}</div>:<p className="code-detail-empty">暂无正式引用</p>;
  let shownChildren=0;
  return <section className="code-details" aria-label="编码详情">
    <div className="code-detail-header"><h2>编码详情</h2><div className="code-detail-actions">{onEdit?<button className="code-detail-edit" onClick={()=>onEdit(code)}>编辑编码</button>:null}{onBack?<button className="code-detail-back" onClick={onBack}>返回资料编码</button>:null}</div></div>
    <div className="code-detail-title"><span className="color-dot" style={{backgroundColor:code.color}}/><strong>{code.name}</strong><span className="code-detail-level">第 {path.length} 级</span></div>
    <p className="code-detail-path">层级路径：{path.map(item=>item.name).join(' / ')}</p>
    <p className="code-detail-description">{code.description||'暂无编码说明'}</p>
    <div className="code-detail-subordinates"><h3>下辖编码 <span>{[...levels.values()].reduce((sum,items)=>sum+items.length,0)}</span></h3>
      {levels.size?<div className="code-detail-levels">{[...levels].map(([level,items])=>{const visible=items.slice(0,Math.max(0,childLimit-shownChildren));shownChildren+=visible.length;return visible.length?<div className="code-detail-level-group" key={level}><span>第 {level} 级</span><div>{visible.map(item=><button key={item.id} onClick={()=>onSelectCode(item.id)}>{item.name}</button>)}</div></div>:null})}{[...levels.values()].reduce((sum,items)=>sum+items.length,0)>childLimit?<button className="code-detail-more" onClick={()=>setChildLimit(childLimit+40)}>显示更多下级编码</button>:null}</div>:<p className="code-detail-empty">没有下级编码</p>}
    </div>
    <div className="code-detail-references"><h3>直接引用 <span>{direct.length}</span></h3>{renderRefs(direct,false,directLimit,setDirectLimit)}
      {levels.size?<><h3>下级编码引用 <span>{nested.length}</span></h3>{renderRefs(nested,true,nestedLimit,setNestedLimit)}</>:null}
    </div>
  </section>;
}
