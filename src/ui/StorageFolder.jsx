import React,{useEffect,useState} from 'react';
import {request,copyText,errorMessage} from './api.js';
import './StorageFolder.css';

const endpoint='/api/workbench-files';
const categories=[['research','研究数据'],['exports','导出文件'],['temporary','临时文件']];
function size(bytes){
  let unit=0;
  while(bytes>=1000 && unit<4){bytes/=1000;unit++;}
  return Number(bytes.toFixed(1))+' '+['B','KB','MB','GB','TB'][unit];
}

export function StorageFolder({notify}){
  const [path,setPath]=useState(''),[usage,setUsage]=useState(null);
  const [error,setError]=useState(''),[busy,setBusy]=useState(false),[help,setHelp]=useState(false);
  useEffect(()=>{
    const controller=new AbortController();
    request(endpoint,{signal:controller.signal}).then(({result})=>{
      setPath(result.directory);
      if(!result.usage)setError('请重启当前宿主应用，再查看空间用量。');
      setUsage(result.usage);
    }).catch(e=>{if(!controller.signal.aborted)setError(errorMessage(e));});
    return ()=>controller.abort();
  },[]);
  async function act(action){
    setBusy(true);
    setError('');
    try{
      const {result}=await request(endpoint+action,{method:'POST',body:'{}'});
      if(action==='/clean'){
        setUsage(result);
        notify(result.removed?'已清理 '+size(result.removedBytes)+' 临时文件':'没有清理任何文件');
      }else if(!result.opened)throw new Error('打开失败');
    }catch(e){
      if(action==='/clean')setError(errorMessage(e));
      else{setHelp(true);setError('无法打开文件夹，请复制下方路径并在访达中打开。');}
    }finally{setBusy(false);}
  }
  const total=usage && usage.research+usage.exports+usage.temporary;
  return <div className="storage-folder">
    {usage?<section aria-label="插件数据用量">
      <div className="storage-total">已使用 <strong>{size(total)}</strong></div>
      <div className="storage-bar" aria-hidden="true">{categories.map(([key])=>
        <span key={key} className={key} style={{flex:usage[key]}}/>)}</div>
      {categories.map(([key,label])=><div key={key} className="storage-row">
        <i className={key} aria-hidden="true"/>{label}
        {key==='exports' && usage.exports>0?<button disabled={busy} onClick={()=>act('/exports')} aria-label="查看导出文件夹">查看 ↗</button>:null}
        <span>{size(usage[key])}</span>
      </div>)}
      {usage.partial?<p role="alert">部分文件无法检查或清理，统计可能不完整。</p>:null}
    </section>:!error?<p role="status">正在统计本地数据…</p>:null}
    <div className="storage-actions">
      <button className="button primary" disabled={!path||busy} onClick={()=>act('')}>打开数据文件夹</button>
      <button className="button" disabled={!usage?.cleanable||busy} onClick={()=>act('/clean')}>清理临时文件</button>
    </div>
    {usage?.temporary>0?<p className="muted small">只清理超过 24 小时的 PDF 导入临时副本。</p>:null}
    <div className="storage-help">
      <p>仅统计插件数据目录。卸载插件后，这些数据仍会保留。</p>
      <button aria-expanded={help} onClick={()=>setHelp(!help)}>如何彻底删除数据？ <span aria-hidden="true">{help?'⌃':'⌄'}</span></button>
      {help?<div>
        <ol>
          <li>备份并检查需要保留的项目，记下下方路径。</li>
          <li>卸载 Cytisus，然后完全退出当前宿主应用。</li>
          <li>在访达中按 ⌘⇧G，粘贴路径。确认文件夹只含 Cytisus 数据后，将该文件夹移入废纸篓。</li>
        </ol>
        {path?<div className="storage-path"><code>{path}</code>
          <button onClick={()=>copyText(path).then(()=>notify('路径已复制')).catch(()=>setError('请选中路径手动复制。'))}>复制路径</button>
        </div>:null}
        <p>请勿删除宿主应用的数据主目录。原始资料、桌面交付文件、另存副本以及宿主应用中的会话和附件需单独管理。</p>
      </div>:null}
    </div>
    {error?<p role="alert">{error}</p>:null}
  </div>;
}
