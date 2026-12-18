import React,{useEffect,useState} from 'react';
import {request,copyText,errorMessage} from './api.js';

export function StorageFolder({notify}){
  const [path,setPath]=useState(''),[error,setError]=useState('');
  useEffect(()=>{
    request('/api/workbench-files').then(({result})=>setPath(result.directory)).catch(e=>setError(errorMessage(e)));
  },[]);
  const open=async()=>{
    try{
      const {result}=await request('/api/workbench-files',{method:'POST',body:'{}'});
      if(!result.opened)setError('请复制下方路径，在文件管理器中打开。');
    }catch{setError('无法打开文件夹，请复制路径后手动打开。');}
  };
  return <div className="storage-folder">
    <p>本机的研究项目、助手会话、分析草稿、编码进度、AI 回执和导出记录集中存放在这里。</p>
    <code>{path||'正在读取路径…'}</code>
    <p className="muted small">删除整个目录会清除全部本机项目。请先备份并完全退出 DSH。原始资料、另存文件及交付到桌面的副本需单独管理。</p>
    {error?<p role="alert">{error}</p>:null}
    <div className="research-actions">
      <button className="button" disabled={!path} onClick={()=>copyText(path).then(()=>notify('路径已复制')).catch(()=>setError('请选中路径手动复制。'))}>复制路径</button>
      <button className="button primary" disabled={!path} onClick={open}>打开文件夹</button>
    </div>
  </div>;
}
