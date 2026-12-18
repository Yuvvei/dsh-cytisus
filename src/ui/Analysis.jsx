import React,{useEffect,useMemo,useState} from 'react';
import {Icon} from './icons.jsx';
import {request,downloadText} from './api.js';
import {ReviewPanel,MemosPanel} from './ResearchPanels.jsx';
import {SceneAnalysis} from './Scenes.jsx';
import {VisualizationsPanel} from './Visualizations.jsx';

const METRICS=[['referenceCount','引用条数'],['sourceCount','去重资料数'],['caseCount','去重案例数'],['coveredUnits','覆盖单元'],['coverage','覆盖率']];
const number=(value)=>value===null||value===undefined?'—':typeof value==='number'&&!Number.isInteger(value)?value.toFixed(4):value.toLocaleString('zh-CN');

function MetricSelect({value,onChange,options=METRICS}){return <select value={value} onChange={e=>onChange(e.target.value)} aria-label="统计口径">{options.map(([id,label])=><option key={id} value={id}>{label}</option>)}</select>}

function ScopeBar({scope,setScope,currentOnly,setCurrentOnly,cooccurrence,setCooccurrence,metric,setMetric,onRun,busy}){
  return <div className="analysis-controls">
    <label>统计口径<select value={scope} onChange={e=>setScope(e.target.value)}><option value="configured">按每个编码的父子设置</option><option value="direct">仅直接编码</option><option value="aggregate">包含全部子编码</option></select></label>
    <label>资料范围<select value={currentOnly?'current':'all'} onChange={e=>setCurrentOnly(e.target.value==='current')}><option value="all">全部资料</option><option value="current">当前资料</option></select></label>
    <label>共现口径<select value={cooccurrence} onChange={e=>setCooccurrence(e.target.value)}><option value="document">同一份资料</option><option value="overlap">区间严格重叠</option></select></label>
    <label>图表指标<MetricSelect value={metric} onChange={setMetric}/></label>
    <button className="button primary" disabled={busy} onClick={()=>onRun({chart:'both',table:'sourceCode'})}>{busy?'计算中…':'运行分析'}</button>
  </div>;
}

function StatsTable({result,scope}) {
  if(!result)return <p className="panel-empty">点击“运行分析”后在这里显示确定性统计。未运行前不显示任何推测数值。</p>;
  const rows=result.codeStats;
  return <div className="table-scroll"><table className="analysis-table"><thead><tr><th>编码</th><th>引用数</th><th>资料数</th><th>案例数</th><th>覆盖单元</th><th>覆盖率</th></tr></thead><tbody>
    {rows.map(item=>{const cell=item[scope];return <tr key={item.codeId}><td title={item.codeId}>{item.name}{item.scope==='aggregate'?<small>（含子编码）</small>:null}</td><td>{number(cell.referenceCount)}</td><td>{number(cell.sourceCount)}</td><td>{number(cell.caseCount)}</td><td>{number(cell.coveredUnits)}</td><td>{cell.coverage===null?'—':(cell.coverage*100).toFixed(2)+'%'}</td></tr>})}
  </tbody></table>{result.codeStatsTotal>rows.length?<p className="muted small">仅显示前 {rows.length} 个编码，共 {result.codeStatsTotal} 个；完整数据请导出 CSV。</p>:null}</div>;
}

function SearchPanel({state,result,onSearch,busy,onLocate}) {
  const [text,setText]=useState('');
  const docs=useMemo(()=>new Map(state.documents.map(doc=>[doc.id,doc])),[state.documents]);
  const matches=result?.matches??[];
  return <div className="analysis-section">
    <form className="search-form" onSubmit={e=>{e.preventDefault();if(text.trim())onSearch(text.trim())}}><input value={text} onChange={e=>setText(e.target.value)} maxLength={10000} placeholder="输入要在资料中查找的字面文本"/><button className="button" disabled={busy||!text.trim()} type="submit"><Icon name="search" size={16}/>全文检索</button></form>
    <p className="muted small">字面匹配，区分大小写；结果为原始 UTF-16 半开区间。共 {result?.matchesTotal??0} 条，显示前 {matches.length} 条。</p>
    <div className="match-list">{matches.map((match,index)=><div className="match-row" key={`${match.sourceId}:${match.start}:${index}`}><div><strong>{docs.get(match.sourceId)?.name||match.sourceId}</strong><span className="muted small">{match.start}–{match.end}</span></div><p>“{match.text}”</p><button className="text-button" disabled={docs.get(match.sourceId)?.sha256!==match.sourceVersion} onClick={()=>onLocate(match.sourceId,match.start,match.end)}>在原文定位</button></div>)}{result&&!matches.length?<p className="panel-empty">没有找到匹配文本。</p>:null}</div>
  </div>;
}

function MatrixPanel({result,onRun,busy,cooccurrence}) {
  const [table,setTable]=useState('sourceCode');const [metric,setMetric]=useState('referenceCount');
  const data=result?.table;
  const options=table==='cooccurrence'?[['sourceCount','去重资料数'],...(cooccurrence==='overlap'?[['overlapUnits','重叠单元']]:[])]:METRICS;
  const selectedMetric=options.some(([id])=>id===metric)?metric:options[0][0];
  const shownMetric=result?.uiMetric??data?.metric;
  return <div className="analysis-section">
    <div className="analysis-controls"><label>矩阵类型<select value={table} onChange={e=>{setTable(e.target.value);setMetric(e.target.value==='cooccurrence'?'sourceCount':'referenceCount')}}><option value="sourceCode">资料 × 编码</option><option value="caseCode">案例 × 编码（整份资料关联）</option><option value="cooccurrence">编码共现</option></select></label><label>热力指标<MetricSelect value={selectedMetric} onChange={setMetric} options={options}/></label><button className="button" disabled={busy} onClick={()=>onRun({chart:'heatmap',table,metric:selectedMetric})}>生成矩阵</button><button className="button" disabled={busy} onClick={()=>onRun({table,metric:selectedMetric,includeCsv:true,csvTable:table,chart:null})}>导出 CSV</button>{result?.charts?.heatmap?<button className="button" onClick={()=>downloadText(result.charts.heatmap,'编码矩阵.svg','image/svg+xml;charset=utf-8')}>保存热力图 SVG</button>:null}</div>
    {result?.charts?.heatmap?<div className="chart-box" dangerouslySetInnerHTML={{__html:result.charts.heatmap}}/>:null}
    {data?<div className="table-scroll"><table className="analysis-table matrix"><thead><tr><th></th>{data.columns.map(column=><th key={column.id} title={column.id}>{column.name}</th>)}</tr></thead><tbody>{data.rows.map((row,r)=><tr key={row.id}><th title={row.id}>{row.name}</th>{data.cells[r].map((cell,c)=><td key={data.columns[c].id}>{number(data.name==='cooccurrence'?(shownMetric==='overlapUnits'?cell.overlapUnits:cell.value):cell[shownMetric])}</td>)}</tr>)}</tbody></table></div>:null}
    {!data&&!result?<p className="panel-empty">选择矩阵类型后生成。行列超过 100×50 时请使用 CSV。</p>:null}
  </div>;
}

function parseAttributes(text){
  const result={};
  for(const line of text.split('\n')){const trimmed=line.trim();if(!trimmed)continue;const index=trimmed.indexOf('=');if(index<1)throw Error(`属性行“${trimmed}”缺少等号。`);const key=trimmed.slice(0,index).trim(),raw=trimmed.slice(index+1).trim();if(!key)throw Error('属性名不能为空。');if(raw==='null')result[key]=null;else if(raw==='true')result[key]=true;else if(raw==='false')result[key]=false;else if(raw!==''&&Number.isFinite(Number(raw)))result[key]=Number(raw);else result[key]=raw;}
  return result;
}

function CasesPanel({state,onAct,busy,onToast}) {
  const [name,setName]=useState('');const [attributes,setAttributes]=useState('');const [sourceIds,setSourceIds]=useState(state.selection.documentId?[state.selection.documentId]:[]);const [confirming,setConfirming]=useState(null);const [confirmName,setConfirmName]=useState('');
  const docs=useMemo(()=>new Map(state.documents.map(doc=>[doc.id,doc])),[state.documents]);
  const create=async()=>{try{const payload={name:name.trim(),sourceIds,...(attributes.trim()?{attributes:parseAttributes(attributes)}:{})};const ok=await onAct('create_case',payload,'案例已创建');if(ok){setName('');setAttributes('');}}catch(e){onToast(e.message)}};
  return <div className="analysis-section">
    <div className="case-form"><label>案例名称<input value={name} maxLength={200} onChange={e=>setName(e.target.value)} placeholder="例如：受访者一"/></label><label>属性（每行“属性名=值”；值可为文本、数字、true/false 或 null）<textarea rows={3} value={attributes} onChange={e=>setAttributes(e.target.value)} placeholder={'组别=实验组\n年龄=42'}/></label><fieldset><legend>关联资料</legend><div className="check-list">{state.documents.map(doc=><label key={doc.id} className="check-row"><input type="checkbox" checked={sourceIds.includes(doc.id)} onChange={e=>setSourceIds(e.target.checked?[...sourceIds,doc.id]:sourceIds.filter(id=>id!==doc.id))}/><span>{doc.name}</span></label>)}{!state.documents.length?<p className="muted small">还没有可关联的资料。</p>:null}</div></fieldset><button className="button primary" disabled={busy||!name.trim()} onClick={create}>创建案例</button></div>
    <div className="case-list">{state.cases.map(item=><div className="case-row" key={item.id}><div><strong>{item.name}</strong><span className="muted small">{item.sourceIds.map(id=>docs.get(id)?.name||id).join('、')||'未关联资料'} · {Object.entries(item.attributes).map(([key,value])=>`${key}=${value===null?'null':value}`).join('；')||'无属性'}</span></div><div className="case-actions"><button className="text-button" onClick={()=>onAct('assign_case_sources',{id:item.id,sourceIds:state.selection.documentId?[...new Set([...item.sourceIds,state.selection.documentId])]:item.sourceIds},'已关联当前资料')} disabled={busy||!state.selection.documentId}>关联当前资料</button>{confirming===item.id?<span className="inline-confirm"><input value={confirmName} onChange={e=>setConfirmName(e.target.value)} placeholder="重复案例名称"/><button className="text-button danger" disabled={busy||confirmName!==item.name} onClick={async()=>{if(await onAct('delete_case',{id:item.id,confirmName:item.name},'案例已删除')){setConfirming(null);setConfirmName('')}}}>确认删除</button><button className="text-button" onClick={()=>setConfirming(null)}>取消</button></span>:<button className="text-button danger" onClick={()=>{setConfirming(item.id);setConfirmName('')}}>删除</button>}</div></div>)}{!state.cases.length?<p className="panel-empty">还没有案例。案例用于把整份资料显式关联到受访者、机构或事件；不会从文件名自动推断。</p>:null}</div>
  </div>;
}

function OrganizePanel({state,onAct,busy,researchRunId=''}) {
  const [sourceId,setSourceId]=useState('');const [targetId,setTargetId]=useState('');
  const merge=async()=>{if(researchRunId||!sourceId||!targetId)return;if(await onAct('merge_codes',{id:sourceId,intoId:targetId},'编码已合并，可撤销')){setSourceId('');setTargetId('')}};
  return <div className="analysis-section organize-grid">
    <section><h3>合并编码</h3><p className="muted small">{researchRunId?'独立任务码本中的编码由码本版本流程管理，这里不能直接合并编码。':'源编码的正式引用与子编码迁入目标编码，源编码被删除。重复范围会去重。'}</p><label>源编码<select value={sourceId} onChange={e=>setSourceId(e.target.value)}><option value="">请选择</option>{state.codes.map(code=><option key={code.id} value={code.id}>{code.name}</option>)}</select></label><label>目标编码<select value={targetId} onChange={e=>setTargetId(e.target.value)}><option value="">请选择</option>{state.codes.filter(code=>code.id!==sourceId).map(code=><option key={code.id} value={code.id}>{code.name}</option>)}</select></label><button className="button" disabled={busy||Boolean(researchRunId)||!sourceId||!targetId} onClick={merge}>合并</button></section>
  </div>;
}

export function AnalysisDialog({state,onClose,onToast,onAct,onCodingAct,onLocate,onLocateScene,onOpenScene,busy,initialTab='overview',selectedCode='',researchRunId='',researchTaskTitle=''}){
  const actForCoding=onCodingAct||onAct;
  const [tab,setTab]=useState(initialTab);const [scope,setScope]=useState('configured');const [currentOnly,setCurrentOnly]=useState(false);const [cooccurrence,setCooccurrence]=useState('document');const [metric,setMetric]=useState('referenceCount');const [result,setResult]=useState(null);const [searchResult,setSearchResult]=useState(null);const [loading,setLoading]=useState(false);const [error,setError]=useState('');const [display,setDisplay]=useState('selected');
  useEffect(()=>{
    const escape=event=>{if(event.key==='Escape')onClose()};
    document.addEventListener('keydown',escape);
    return()=>document.removeEventListener('keydown',escape);
  },[onClose]);
  const sourceIds=currentOnly&&state.selection.documentId?[state.selection.documentId]:undefined;
  const run=async({chart='bar',table='sourceCode',includeCsv=false,csvTable='codeStats',metric:requestedMetric=metric}={})=>{
    setLoading(true);setError('');
    try{
      const query={scope,cooccurrence,sourceIds};
      const body={query,table,chart,metric:requestedMetric,...(includeCsv?{includeCsv:true,csvTable}:{}),...(researchRunId?{researchRunId}:{})};
      const response=await request('/api/analysis',{method:'POST',body:JSON.stringify(body)});
      if(includeCsv){downloadText(response.result.csv,`${csvTable}-${new Date().toISOString().slice(0,10)}.csv`,'text/csv;charset=utf-8');onToast('CSV 已开始下载');}
      else setResult({...response.result,uiMetric:requestedMetric});
    }catch(e){setError(e.message)}finally{setLoading(false)}
  };
  const runSearch=async text=>{
    setLoading(true);setError('');
    try {
      const {result}=await request('/api/search',{method:'POST',body:JSON.stringify({text,sourceIds})});
      setSearchResult(result);
    }catch(e){setError(e.message)}finally{setLoading(false)}
  };
  return <div className="modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget)onClose()}}><section className="modal analysis-modal" role="dialog" aria-modal="true" aria-label="分析工作台">
    <header><div><h2>分析工作台</h2><p className="muted small">{researchRunId?`当前范围：研究任务「${researchTaskTitle||'已选任务'}」的独立码本与编码；数值来自任务范围的不可变快照，重复运行同一查询会得到相同结果。`:'所有数值来自当前项目的不可变快照；重复运行同一查询会得到相同结果。'}</p></div><button className="icon-button" aria-label="关闭分析" onClick={onClose}><Icon name="close"/></button></header>
    <div className="analysis-tabs" role="tablist">{['overview','scenes','review','memos','matrix','visualizations','search','cases','organize'].map((id,index)=><button key={id} role="tab" aria-selected={tab===id} className={tab===id?'active':''} onClick={()=>setTab(id)}>{['统计概览','场景比较','主题引用','分析备忘录','矩阵与图','更多图示','全文检索','案例','整理编码'][index]}</button>)}</div>
    <div className="analysis-body">
      {['overview','matrix'].includes(tab)?<ScopeBar scope={scope} setScope={setScope} currentOnly={currentOnly} setCurrentOnly={setCurrentOnly} cooccurrence={cooccurrence} setCooccurrence={setCooccurrence} metric={metric} setMetric={setMetric} onRun={run} busy={loading}/>:null}
      {tab==='search'?<div className="analysis-controls"><label>检索资料<select value={currentOnly?'current':'all'} onChange={e=>setCurrentOnly(e.target.value==='current')}><option value="all">全部资料</option><option value="current">当前资料</option></select></label></div>:null}
      {error?<p className="analysis-error" role="alert">{error}</p>:null}
      {['overview','matrix'].includes(tab)&&result&&result.manifest.project.version!==state.project.revision?<p className="analysis-warning">项目已变更；下方结果对应版本 {result.manifest.project.version}，请重新运行分析。</p>:null}
      {tab==='search'&&searchResult&&searchResult.project.version!==state.project.revision?<p className="analysis-warning">项目已变更；请重新检索以核对最新正文。</p>:null}
      {tab==='overview'?<>
        <div className="kpis">{result?[['资料',result.totals.sources],['编码',result.totals.codes],['正式引用',result.totals.referenceCount],['案例',result.totals.cases],['正文单元',result.totals.eligibleTextUnits]].map(([label,value])=><div className="kpi" key={label}><span>{label}</span><strong>{number(value)}</strong></div>):null}</div>
        {result?.charts?.bar?<><button className="button" onClick={()=>downloadText(result.charts.bar,'编码分布.svg','image/svg+xml;charset=utf-8')}>保存柱状图 SVG</button><div className="chart-box" dangerouslySetInnerHTML={{__html:result.charts.bar}}/></>:null}
        <div className="analysis-subhead"><h3>编码统计</h3><label>显示口径<select value={display} onChange={e=>setDisplay(e.target.value)}><option value="selected">按父级设置</option><option value="direct">仅直接</option><option value="aggregate">含子编码</option></select></label><button className="text-button" disabled={loading} onClick={()=>run({chart:null,table:'sourceCode',includeCsv:true,csvTable:'codeStats'})}>导出完整 CSV</button></div>
        <StatsTable result={result} scope={display}/>
        {result?<p className="muted small">此面板案例统计沿用整份资料关联；案例仅关联整份资料，不记录逐段归属。覆盖率 = 所选引用区间并集 / 所选资料正文总长（UTF-16）。同一受访者多次提及会增加引用数，但不增加资料数或案例数。快照 {result.manifest.snapshotSha256.slice(0,16)}… · 查询 {result.manifest.querySha256.slice(0,16)}…</p>:null}
      </>:null}
      {tab==='matrix'?<MatrixPanel result={result} onRun={run} busy={loading} cooccurrence={cooccurrence}/>:null}
      <div hidden={tab!=='scenes'}><SceneAnalysis state={state} researchRunId={researchRunId} onLocate={onLocateScene} onOpenScene={onOpenScene}/></div>
      {tab==='visualizations'?<VisualizationsPanel state={state} researchRunId={researchRunId} onLocate={(documentId,start,end)=>{onLocate(documentId,start,end);onClose()}}/>:null}
      {tab==='review'?<ReviewPanel state={state} onAct={actForCoding} busy={busy} initialCodeId={selectedCode} researchRunId={researchRunId} onLocate={(documentId,start,end)=>{onLocate(documentId,start,end);onClose()}}/>:null}
      {tab==='memos'?<MemosPanel state={state} onAct={onAct} busy={busy} onToast={onToast} onLocate={(documentId,start,end)=>{onLocate(documentId,start,end);onClose()}}/>:null}
      {tab==='search'?<SearchPanel state={state} result={searchResult} onSearch={runSearch} busy={loading} onLocate={(documentId,start,end)=>{onLocate(documentId,start,end);onClose()}}/>:null}
      {tab==='cases'?<CasesPanel state={state} onAct={onAct} busy={busy} onToast={onToast}/>:null}
      {tab==='organize'?<OrganizePanel state={state} onAct={actForCoding} busy={busy} researchRunId={researchRunId}/>:null}
    </div>
    <footer><button className="button" onClick={onClose}>关闭</button></footer>
  </section></div>;
}
