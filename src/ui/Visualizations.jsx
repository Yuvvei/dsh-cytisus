import React,{useMemo,useRef,useState} from 'react';
import {downloadText,downloadSvgPng,request} from './api.js';
import {STOP_WORDS_BY_CATEGORY} from '../shared/word-stop-categories.mjs';

const KINDS=[['wordcloud','词频 / 词云图'],['wordtree','词语上下文树'],['treemap','编码层级矩形树图'],['sunburst','编码层级旭日图'],['comparison','资料 / 编码 / 案例关联比较图'],['explore','资料 / 编码 / 案例关联探索图'],['cluster','关联模式聚类图'],['projectmap','项目关联图'],['mindmap','思维图（手动）'],['conceptmap','概念图（手动）']];
const labelFor=kind=>KINDS.find(([id])=>id===kind)?.[1]??kind;
const STOP_CATEGORIES=[['particle','语气词'],['number','数字'],['connector','连接词'],['foreign','外文词'],['pronoun','人称代词'],['subjective','感觉 / 觉得']];
const WORD_KINDS=new Set(['wordcloud','wordtree']);
const MANUAL_KINDS=new Set(['mindmap','conceptmap']);

function ManualMapEditor({kind,nodes,setNodes,edges,setEdges,documents,codes,nextId}){
  const patchNode=(id,patch)=>setNodes(items=>items.map(item=>item.id===id?{...item,...patch}:item));
  const removeNode=id=>{setNodes(items=>items.filter(item=>item.id!==id).map(item=>item.parentId===id?{...item,parentId:''}:item));setEdges(items=>items.filter(edge=>edge.from!==id&&edge.to!==id));};
  const nodeOptions=nodes.map(node=><option key={node.id} value={node.id}>{node.label||`未命名节点 ${node.id}`}</option>);
  return <div className="manual-map-editor"><p className="analysis-warning">节点与关系由研究者手动填写，关联资料或编码不会自动证明关系。当前配置未存入项目，关闭分析窗口或切换标签后会丢失；可先保存生成的 SVG。</p><div className="research-subhead"><h3>节点</h3><button className="button" disabled={nodes.length>=100} onClick={()=>setNodes(items=>[...items,{id:`n${nextId.current++}`,label:'',parentId:'',binding:''}])}>添加节点</button></div>{!nodes.length?<p className="panel-empty">还没有节点。请添加并填写名称。</p>:null}
    <div className="manual-nodes">{nodes.map((node,index)=><div className="manual-node" key={node.id}><strong>节点 {index+1}</strong><label>名称<input maxLength={200} value={node.label} onChange={e=>patchNode(node.id,{label:e.target.value})} placeholder="输入节点名称"/></label><label>绑定项目对象（可选）<select value={node.binding} onChange={e=>patchNode(node.id,{binding:e.target.value})}><option value="">不绑定</option><optgroup label="资料">{documents.map(item=><option key={item.id} value={`source:${item.id}`}>{item.name}</option>)}</optgroup><optgroup label="编码">{codes.map(item=><option key={item.id} value={`code:${item.id}`}>{item.name}</option>)}</optgroup></select></label>{kind==='mindmap'?<label>父节点（可选）<select value={node.parentId} onChange={e=>patchNode(node.id,{parentId:e.target.value})}><option value="">无父节点</option>{nodes.filter(other=>other.id!==node.id).map(other=><option key={other.id} value={other.id}>{other.label||`未命名节点 ${other.id}`}</option>)}</select></label>:null}<button className="text-button danger" onClick={()=>removeNode(node.id)}>删除节点</button></div>)}</div>
    {kind==='conceptmap'?<><div className="research-subhead"><h3>关系</h3><button className="button" disabled={edges.length>=250} onClick={()=>setEdges(items=>[...items,{id:`e${nextId.current++}`,from:'',to:'',label:''}])}>添加关系</button></div>{!edges.length?<p className="muted small">尚无关系；可添加节点之间的人工解释关系。</p>:null}<div className="manual-nodes">{edges.map((edge,index)=><div className="manual-node" key={edge.id}><strong>关系 {index+1}</strong><label>起点<select value={edge.from} onChange={e=>setEdges(items=>items.map(item=>item.id===edge.id?{...item,from:e.target.value}:item))}><option value="">请选择</option>{nodeOptions}</select></label><label>终点<select value={edge.to} onChange={e=>setEdges(items=>items.map(item=>item.id===edge.id?{...item,to:e.target.value}:item))}><option value="">请选择</option>{nodeOptions}</select></label><label>关系文字（可选）<input maxLength={200} value={edge.label} onChange={e=>setEdges(items=>items.map(item=>item.id===edge.id?{...item,label:e.target.value}:item))}/></label><button className="text-button danger" onClick={()=>setEdges(items=>items.filter(item=>item.id!==edge.id))}>删除关系</button></div>)}</div></>:null}
  </div>;
}

function Evidence({result,documents,onLocate}){
  const names=new Map(documents.map(doc=>[doc.id,doc.name]));
  const data=result.data??{};
  if(result.kind==='wordcloud')return <details className="visual-evidence"><summary>查看词频和原文位置（显示 {data.entries?.length??0} 个词）</summary><p className="muted small">分词词次不等于主题重要性。每个词最多列出前 3 处，点击可在资料中复核。</p><div className="table-scroll"><table className="analysis-table"><thead><tr><th>词语</th><th>词次</th><th>原文位置</th></tr></thead><tbody>{(data.entries??[]).map(entry=><tr key={entry.word}><td>{entry.word}</td><td>{entry.count}</td><td>{(entry.positions??[]).slice(0,3).map(pos=><button key={`${pos.sourceId}:${pos.start}`} className="text-button visual-location" onClick={()=>onLocate(pos.sourceId,pos.start,pos.end)}>{names.get(pos.sourceId)??pos.sourceId} {pos.start}–{pos.end}</button>)}</td></tr>)}</tbody></table></div>{data.truncated?<p className="muted small">仅显示词频最高的 {data.entries?.length??0} 项，改变显示数量后重新生成。</p>:null}</details>;
  if(result.kind==='wordtree')return <details className="visual-evidence"><summary>查看原文匹配（共 {data.count??0} 处，显示前 100 处）</summary><p className="muted small">按输入文字逐字匹配；分支由后续分词构成，原文上下文如下。</p><div className="visual-matches">{(data.matches??[]).slice(0,100).map(match=><article key={`${match.sourceId}:${match.start}`}><button className="text-button" onClick={()=>onLocate(match.sourceId,match.start,match.end)}>{names.get(match.sourceId)??match.sourceId} {match.start}–{match.end}</button><p>{match.left}<mark>{match.text}</mark>{match.right}</p></article>)}{!data.count?<p className="panel-empty">没有匹配；可调整检索词或资料范围。</p>:null}</div></details>;
  return null;
}

export function VisualizationsPanel({state,onLocate,researchRunId=''}){
  const [kind,setKind]=useState('wordcloud');
  const [currentOnly,setCurrentOnly]=useState(false);
  const [stopCategories,setStopCategories]=useState(()=>STOP_CATEGORIES.map(([id])=>id));const [keptDefaults,setKeptDefaults]=useState([]);const [keepText,setKeepText]=useState('');
  const [term,setTerm]=useState('');const [stopWords,setStopWords]=useState('');const [maxWords,setMaxWords]=useState(40);const [layout,setLayout]=useState('frequency');const [minWordLength,setMinWordLength]=useState(2);const [maxWordLength,setMaxWordLength]=useState('');const [contextLength,setContextLength]=useState(24);
  const [itemType,setItemType]=useState('source');const [first,setFirst]=useState('');const [second,setSecond]=useState('');
  const [mindNodes,setMindNodes]=useState([]);const [conceptNodes,setConceptNodes]=useState([]);const [edges,setEdges]=useState([]);const nextId=useRef(1);
  const [result,setResult]=useState(null);const [loading,setLoading]=useState(false);const [error,setError]=useState('');
  const currentId=state.selection.documentId;
  const scopedDocuments=useMemo(()=>currentOnly?state.documents.filter(doc=>doc.id===currentId):state.documents,[currentOnly,currentId,state.documents]);
  const scopedIds=new Set(scopedDocuments.map(doc=>doc.id));
  const items=itemType==='source'?scopedDocuments:itemType==='case'?state.cases.filter(item=>item.sourceIds.some(id=>scopedIds.has(id))):state.codes;
  const validItem=id=>items.some(item=>item.id===id);
  const stops=stopWords.split(/[\n,，]+/).map(word=>word.trim()).filter(Boolean);
  const keepWords=[...new Set([...keptDefaults,...keepText.split(/[\n,，]+/).map(word=>word.trim()).filter(Boolean)])];
  const invalidStops=stops.length>1000||stops.some(word=>word.length>100)||keepWords.length>1000||keepWords.some(word=>word.length>100);
  const maxValid=Number.isInteger(Number(maxWords))&&Number(maxWords)>=1&&Number(maxWords)<=100;
  const minLengthValid=Number.isInteger(Number(minWordLength))&&Number(minWordLength)>=1&&Number(minWordLength)<=100;
  const maxLengthValid=maxWordLength===''||(Number.isInteger(Number(maxWordLength))&&Number(maxWordLength)>=1&&Number(maxWordLength)<=100&&Number(maxWordLength)>=Number(minWordLength));
  const contextValid=Number.isInteger(Number(contextLength))&&Number(contextLength)>=1&&Number(contextLength)<=80;
  const manual=MANUAL_KINDS.has(kind),nodes=kind==='mindmap'?mindNodes:conceptNodes,setNodes=kind==='mindmap'?setMindNodes:setConceptNodes;
  const bindings=new Set([...state.documents.map(item=>`source:${item.id}`),...state.codes.map(item=>`code:${item.id}`)]);
  let issue='';
  if(manual&&!nodes.length)issue='请先添加节点。';
  else if(manual&&nodes.some(node=>!node.label.trim()||(node.binding&&!bindings.has(node.binding))))issue='请填写每个节点名称，并检查绑定的资料或编码仍然存在。';
  else if(kind==='conceptmap'&&edges.some(edge=>!edge.from||!edge.to||edge.from===edge.to))issue='请为每条关系选择不同的起点和终点。';
  else if(!manual&&!scopedDocuments.length)issue=currentOnly?'请先在主界面选择当前资料。':'请先导入资料。';
  else if(!manual&&scopedDocuments.length>500)issue='本次最多分析 500 份资料，请选择当前资料。';
  else if(!manual&&kind!=='projectmap'&&!WORD_KINDS.has(kind)&&state.codes.length>200)issue='结构图最多分析 200 个编码，请先缩小编码范围。';
  else if(kind==='projectmap'&&scopedDocuments.length+state.codes.length>100)issue='项目关联图最多显示 100 个资料与编码节点；可选择当前资料。';
  else if(kind==='wordcloud'&&(!maxValid||invalidStops))issue='显示数量为 1–100；自定义停用词和保留词各最多 1000 项，每项不超过 100 个字符。';
  else if(kind==='wordcloud'&&(!minLengthValid||!maxLengthValid))issue='词长范围为 1–100，最大词长须大于或等于最小词长。';
  else if(kind==='wordtree'&&(!term.trim()||term.length>100||!maxValid||!contextValid))issue='请填写不超过 100 个字符的检索词；分支数为 1–100，上下文长度为 1–80。';
  else if(kind==='comparison'&&(!validItem(first)||!validItem(second)||first===second))issue='请选择两个不同的资料、编码或案例。';
  else if(kind==='explore'&&!validItem(first))issue='请选择一个资料、编码或案例。';
  else if(kind==='cluster'&&items.length>60)issue='聚类最多分析 60 个对象；资料聚类可改选当前资料。';
  const run=async()=>{
    if(issue)return;
    setLoading(true);setError('');
    const body={kind,...(!manual&&currentOnly?{sourceIds:[currentId]}:{})};
    if(kind==='wordcloud')Object.assign(body,{maxWords:Number(maxWords),stopWords:stops,stopCategories,keepWords,layout,minWordLength:Number(minWordLength),...(maxWordLength!==''?{maxWordLength:Number(maxWordLength)}:{})});
    if(kind==='wordtree')Object.assign(body,{term,maxWords:Number(maxWords),contextLength:Number(contextLength)});
    if(kind==='comparison')Object.assign(body,{itemType,itemIds:[first,second]});
    if(kind==='explore')Object.assign(body,{focusType:itemType,focusId:first});
    if(kind==='cluster')Object.assign(body,{itemType});
    if(manual){body.nodes=nodes.map(node=>({id:node.id,label:node.label,...(kind==='mindmap'&&node.parentId?{parentId:node.parentId}:{}),...(node.binding.startsWith('source:')?{sourceId:node.binding.slice(7)}:node.binding.startsWith('code:')?{codeId:node.binding.slice(5)}:{})}));if(kind==='conceptmap')body.edges=edges.map(edge=>({from:edge.from,to:edge.to,...(edge.label.trim()?{label:edge.label}:{})}));}
    try{const response=await request('/api/visualizations',{method:'POST',body:JSON.stringify({...body,...(researchRunId?{researchRunId}:{})})});setResult({...response.result,revision:response.revision,kind,layout:kind==='wordcloud'?layout:undefined});}
    catch(e){setError(e.message)}finally{setLoading(false)}
  };
  const wordKind=WORD_KINDS.has(kind);
  const resultLabel=result?.kind==='wordcloud'?(result.layout==='cloud'?'词云图':'词频图'):labelFor(result?.kind);
  const savePng=async()=>{try{setError('');await downloadSvgPng(result.svg,`${resultLabel.replaceAll(' / ','-')}.png`)}catch(e){setError(e.message||'PNG 导出失败。')}};
  const stale=result&&(result.revision!==state.project.revision||result.manifest?.project?.id!==state.project.id);
  return <div className="analysis-section visual-panel">
    <div className="visual-intro"><h3>更多图示</h3><p>选择图型和范围后生成。图中计数用于探索材料，解释仍需结合原文核查。</p></div>
    <div className="visual-controls">
      <label>图示类型<select value={kind} onChange={e=>{setKind(e.target.value);setItemType('source');setFirst('');setSecond('');setError('')}}>{KINDS.map(([id,label])=><option key={id} value={id}>{label}</option>)}</select></label>
      {kind==='wordcloud'?<label>展示方式<select value={layout} onChange={e=>setLayout(e.target.value)}><option value="frequency">词频图</option><option value="cloud">词云图</option></select></label>:null}
      {!manual?<label>资料范围<select value={currentOnly?'current':'all'} onChange={e=>setCurrentOnly(e.target.value==='current')}><option value="all">全部资料</option><option value="current">当前资料</option></select></label>:null}
      {kind==='wordtree'?<label>精确检索词<input value={term} maxLength={100} onChange={e=>setTerm(e.target.value)} placeholder="输入要查找的词语或短句"/></label>:null}
      {wordKind?<label>{kind==='wordcloud'?'显示词数':'显示分支数'}<input type="number" min="1" max="100" value={maxWords} onChange={e=>setMaxWords(e.target.value)}/></label>:null}
      {kind==='wordcloud'?<><label>最小词长<input type="number" min="1" max="100" value={minWordLength} onChange={e=>setMinWordLength(e.target.value)}/></label><label>最大词长（可选）<input type="number" min="1" max="100" value={maxWordLength} onChange={e=>setMaxWordLength(e.target.value)} placeholder="不限"/></label></>:null}
      {kind==='wordtree'?<label>上下文长度<input type="number" min="1" max="80" value={contextLength} onChange={e=>setContextLength(e.target.value)}/></label>:null}
      {kind==='wordcloud'?<fieldset className="visual-stop-categories visual-wide"><legend>自动过滤类别</legend><div>{STOP_CATEGORIES.map(([id,label])=><label key={id} className="check-row"><input type="checkbox" checked={stopCategories.includes(id)} onChange={e=>setStopCategories(current=>e.target.checked?[...current,id]:current.filter(item=>item!==id))}/><span>{label}</span></label>)}</div><p className="muted small">勾选的类别自动过滤。展开类别可取消具体词；数字和外文按规则过滤。数字类也会过滤包含“一”的词（如“一个”“一些”“唯一”）；如需保留，可在下方填写保留词或取消数字类。</p>{STOP_CATEGORIES.filter(([id])=>STOP_WORDS_BY_CATEGORY[id]).map(([id,label])=><details key={id} className="visual-stop-list"><summary>{label}：选择要过滤的词</summary><div>{STOP_WORDS_BY_CATEGORY[id].map(word=><label key={word} className="check-row"><input type="checkbox" disabled={!stopCategories.includes(id)} checked={stopCategories.includes(id)&&!keptDefaults.includes(word)} onChange={e=>setKeptDefaults(current=>e.target.checked?current.filter(item=>item!==word):[...new Set([...current,word])])}/><span>{word}</span></label>)}</div></details>)}</fieldset>:null}
      {kind==='wordcloud'?<label className="visual-wide">自定义停用词（逗号或换行分隔）<textarea rows="2" value={stopWords} onChange={e=>setStopWords(e.target.value)} placeholder="例如：这个，那个"/></label>:null}
      {kind==='wordcloud'?<label className="visual-wide">额外保留词（逗号或换行分隔）<textarea rows="2" value={keepText} onChange={e=>setKeepText(e.target.value)} placeholder="例如：支持，AI"/><span className="muted small">保留词不会绕过词长筛选；自定义停用词优先于保留词。调整后请重新生成。</span></label>:null}
      {['comparison','explore','cluster'].includes(kind)?<label>对象类型<select value={itemType} onChange={e=>{setItemType(e.target.value);setFirst('');setSecond('')}}><option value="source">资料</option><option value="code">编码</option>{kind!=='cluster'?<option value="case">案例</option>:null}</select></label>:null}
      {['comparison','explore'].includes(kind)?<label>{kind==='comparison'?'第一个对象':'探索对象'}<select value={validItem(first)?first:''} onChange={e=>setFirst(e.target.value)}><option value="">请选择</option>{items.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>:null}
      {kind==='comparison'?<label>第二个对象<select value={validItem(second)?second:''} onChange={e=>setSecond(e.target.value)}><option value="">请选择</option>{items.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>:null}
    </div>
    {manual?<ManualMapEditor kind={kind} nodes={nodes} setNodes={setNodes} edges={edges} setEdges={setEdges} documents={state.documents} codes={state.codes} nextId={nextId}/>:null}
    {['comparison','explore'].includes(kind)&&itemType==='case'?<p className="muted small">案例按明确关联的整份资料计算，不代表逐段归属关系，也不推断说话人。</p>:null}
    <p className="muted small">{wordKind?'词频基于文本分词及词次；词语上下文树按逐字匹配并展示后续词语。分词和原文位置可在结果中复核。词长按可见字符（Unicode 字素簇）计算。':manual?'手动关系为研究者的解释，不能自动视为证据或因果。':kind==='projectmap'?'资料与编码的连线来自直接正式引用；案例与资料的连线来自显式的整份资料关联。':kind==='cluster'?'聚类使用正式引用的关联有无计算 Jaccard 距离和平均连接；关联模式相似不代表语义相似或因果。':'结构与连线依据所选资料中的直接正式编码引用；层级图父项合计包含后代，引用不重复计入面积。'}</p>
    <div className="visual-actions"><button className="button primary" disabled={loading||Boolean(issue)} onClick={run}>{loading?'生成中…':'生成图示'}</button>{issue?<span className="muted small">{issue}</span>:null}</div>
    {error?<p className="analysis-error" role="alert">{error}</p>:null}
    {result?<><div className="analysis-subhead"><h3>上次生成：{resultLabel}</h3><button className="button" onClick={()=>downloadText(result.svg,`${resultLabel.replaceAll(' / ','-')}.svg`,'image/svg+xml;charset=utf-8')}>保存图示 SVG</button>{result.kind==='wordcloud'?<button className="button" onClick={savePng}>保存图示 PNG</button>:null}</div>{stale?<p className="analysis-warning">项目已变更；此图对应版本 {result.revision}，请重新生成。</p>:<p className="muted small">图示使用上次生成时的设置；修改条件后请重新生成。</p>}<div className="chart-box" dangerouslySetInnerHTML={{__html:result.svg}}/><Evidence key={result.kind} result={result} documents={state.documents} onLocate={onLocate}/></>:<p className="panel-empty">选择图示并设置参数，然后点击“生成图示”。</p>}
  </div>;
}
