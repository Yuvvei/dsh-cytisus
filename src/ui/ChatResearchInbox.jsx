import {useEffect, useRef, useState} from 'react';
import {errorMessage, readFileBase64, request} from './api.js';
import './ChatResearchInbox.css';

const endpoint = '/api/chat-research';
const phases = {
  intake:'等待 Agent 拟稿', 'codebook-review':'待批准码本', coding:'Agent 正在提交编码建议', rejected:'码本已退回',
  'coding-review':'待采纳编码', 'report-writing':'等待 Agent 提交报告', 'report-review':'待确认报告',
  'delivery-pending':'报告已确认，等待桌面交付', delivered:'已交付',
};

function post(path, input, signal) {
  return request(endpoint+path,{method:'POST',body:JSON.stringify(input),signal}).then(body=>body.result);
}

function ReportCitations({items}) {
  return items.map((item,index)=><blockquote key={index}>
    {item.quote}<small>正文位置 {item.start}–{item.end}</small>
  </blockquote>);
}

function ReportPreview({report}) {
  return <div className="chat-evidence">
    <h4>分析概述</h4><p>{report.overview}</p>
    <h4>实际分析方法</h4><p>{report.methodDescription}</p>
    {report.findings.map(item=><section key={item.id}>
      <h4>{item.title}</h4><p>{item.interpretation}</p>
      {item.limitations?<p>解释边界　{item.limitations}</p>:null}
      <ReportCitations items={item.evidence}/>
      {item.counterEvidence.length?<><h5>反例与差异证据</h5><ReportCitations items={item.counterEvidence}/></>:null}
    </section>)}
    {report.unresolved.length?<h4>未决问题</h4>:null}
    {report.unresolved.map(item=><section key={item.id}><h5>{item.question}</h5><p>{item.reason}</p><p>{item.nextAction}</p><ReportCitations items={item.evidence}/></section>)}
    {report.qualityNotes.length?<><h4>质量检查</h4><ul>{report.qualityNotes.map((note,index)=><li key={index}>{note}</li>)}</ul></>:null}
    {report.reflections?<><h4>研究反思</h4><p>{report.reflections}</p></>:null}
  </div>;
}

function CodebookPreview({items}) {
  const levels = new Map();
  return <ol className="chat-evidence">{items.map(item=>{
    const level=1+(levels.get(item.parentKey)??0);
    levels.set(item.key,level);
    return <li key={item.key} style={{marginInlineStart:(level-1)*16}}>
      <strong>{item.name}</strong><p>{item.description||item.definition}</p>
      {item.inclusion?<p>纳入　{item.inclusion}</p>:null}
      {item.exclusion?<p>排除　{item.exclusion}</p>:null}
      {item.example?<blockquote>{item.example}</blockquote>:null}
    </li>;
  })}</ol>;
}

function IntakeForm({busy,onSubmit}) {
  return <details className="chat-intake"><summary>从本机选择资料</summary>
    <form onSubmit={event=>{
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      void onSubmit(fields);
    }}>
      <label>研究资料<input type="file" name="file" required accept=".txt,.md,.markdown,.csv,.json,.docx,.pdf"/></label>
      <label>项目名称<input name="projectName" required maxLength={150}/></label>
      <label>研究问题<textarea name="question" required maxLength={10000}/></label>
      <label>分析单元<input name="analysisUnit" required maxLength={1000} defaultValue="意义段落"/></label>
      <label>码本总条数上限<input name="maxCodes" type="number" min="1" max="100" defaultValue="20" required/></label>
      <p>由 DSH 当前模型处理时，资料可能离开本机。</p>
      <button className="button" disabled={busy}>暂存文件</button>
    </form>
  </details>;
}

export function ChatResearchInbox({initialId,onClose,onOpenProjectResearch}) {
  const dialog = useRef(null);
  const [items,setItems] = useState([]);
  const [selected,setSelected] = useState(initialId);
  const [task,setTask] = useState(null);
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const [tick,setTick] = useState(0);
  const selectedId = selected || items.find(item=>['codebook-review','coding-review','report-review'].includes(item.phase))?.id || items[0]?.id;

  useEffect(()=>{
    const element = dialog.current;
    element.showModal();
    return ()=>element.close();
  },[]);

  useEffect(()=>{
    const controller = new AbortController();
    let timer;
    async function poll() {
      try {
        const [index, detail] = await Promise.all([
          request(endpoint,{signal:controller.signal}),
          selectedId ? post('/'+selectedId+'/status',{},controller.signal) : null,
        ]);
        if (controller.signal.aborted) return;
        setItems(index.result);
        setTask(detail);
      } catch (cause) {
        if (!controller.signal.aborted) setError(errorMessage(cause));
      } finally {
        if (!controller.signal.aborted) timer=setTimeout(poll,2200);
      }
    }
    void poll();
    return ()=>{controller.abort();clearTimeout(timer)};
  },[selectedId,tick]);

  async function perform(action,input) {
    setBusy(true);
    setError('');
    try {
      const result=await post('/'+task.id+'/'+action,{...input,expectedRevision:task.revision});
      setTask(current=>current?.id===result.id?{...current,...result}:current);
    } catch (cause) {setError(errorMessage(cause))}
    finally {setBusy(false);setTick(value=>value+1)}
  }

  async function intake(fields) {
    setBusy(true);
    setError('');
    try {
      const file=fields.get('file');
      if (file.size>20*1024*1024) throw new Error('单个文件不能超过 20 MiB。');
      const result=await post('/intake',{
        name:file.name,base64:await readFileBase64(file),projectName:fields.get('projectName'),
        question:fields.get('question'),analysisUnit:fields.get('analysisUnit'),maxCodes:Number(fields.get('maxCodes')),
      });
      setSelected(result.id);
    } catch (cause) {setError(errorMessage(cause))}
    finally {setBusy(false);setTick(value=>value+1)}
  }

  const current = task?.id===selectedId ? task : null;
  const codes = new Map(current?.codes?.map(code=>[code.id,code.name]));
  return <dialog className="modal analysis-modal chat-inbox" ref={dialog} aria-labelledby="chat-inbox-title"
    onCancel={event=>{event.preventDefault();if(!busy)onClose()}}>
    <header><h2 id="chat-inbox-title">研究</h2>
      <button className="button" autoFocus disabled={busy} onClick={onClose}>关闭</button>
    </header>
    <div className="analysis-body">
      {error?<p role="alert" className="analysis-error">{error}</p>:null}
      <div className="chat-inbox-layout">
        <nav aria-label="聊天研究任务" className="memo-list">
          {items.map(item=><button className={'memo-list-item'+(item.id===selectedId?' active':'')} key={item.id}
            aria-current={item.id===selectedId?'true':undefined} disabled={busy}
            onClick={()=>{setSelected(item.id);setError('')}}><strong>{item.configuration.projectName}</strong><span>{phases[item.phase]}</span></button>)}
          <IntakeForm busy={busy} onSubmit={intake}/>
          <button className="button" disabled={busy} onClick={onOpenProjectResearch}>打开当前项目的研究任务</button>
        </nav>
        <main className="chat-task" aria-busy={busy}>
          {!current?<p className="panel-empty">{selectedId?'正在读取任务…':'在 DSH 聊天中提交一份资料，或在此选择文件。'}</p>:<>
            <div className="research-subhead"><h3>{current.configuration.projectName}</h3><span role="status">{phases[current.phase]}</span></div>
            <p>{current.configuration.question}</p>
            <p className="muted">内容分析 · {current.source.name} · 正文 {current.source.length} UTF-16 单元 · 码本上限 {current.configuration.maxCodes} 条</p>
            {current.phase==='intake'?<p>把任务 ID <code>{current.id}</code> 发给 DSH 聊天，继续起草码本。</p>:null}
            {current.phase==='codebook-review'?<>
              <h4>待批准码本 · {current.draft.items.length} 条</h4>
              <CodebookPreview items={current.draft.items}/>
              <div className="research-actions">
                <button className="button" disabled={busy} onClick={()=>perform('reject',{generation:current.generation})}>退回码本</button>
                <button className="button primary" disabled={busy} onClick={()=>perform('approve-codebook',{generation:current.generation})}>批准码本</button>
              </div>
            </>:null}
            {current.phase==='coding-review'?<>
              <h4>待采纳编码 · {current.suggestions.length} 条</h4>
              {current.suggestions.length?<ol className="chat-evidence">{current.suggestions.map(item=><li key={item.id}>
                <strong>{codes.get(item.codeId)}</strong><blockquote>{item.text}<small>正文位置 {item.start}–{item.end}</small></blockquote><p>{item.rationale}</p>
              </li>)}</ol>:<p>本次无需添加编码。确认后可继续撰写报告。</p>}
              <button className="button primary" disabled={busy} onClick={()=>perform('adopt',{approvalId:current.approvalId})}>采纳本任务全部建议</button>
            </>:null}
            {current.phase==='report-review'?<>
              <ReportPreview report={current.report}/>
              <p>确认后将报告、研究项目和引文索引写入桌面。</p>
              <button className="button primary" disabled={busy} onClick={()=>perform('confirm',{})}>确认报告</button>
            </>:null}
            {current.phase==='delivery-pending'?<button className="button" disabled={busy} onClick={()=>perform('deliver',{})}>重试桌面交付</button>:null}
            {current.receipt?<section>
              <h4>交付文件夹</h4><p><code>{current.receipt.path}</code></p>
              <p>码本 {current.receipt.codebookCount} 条 · 编码段落 {current.receipt.codingCount} 条 · 报告引文 {current.receipt.citationCount} 条</p>
              <ul>{current.receipt.files.map(file=><li key={file.name}>{file.name}</li>)}</ul>
            </section>:null}
          </>}
        </main>
      </div>
    </div>
  </dialog>;
}
