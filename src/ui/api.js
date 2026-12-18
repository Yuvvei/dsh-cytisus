const hash=new URLSearchParams(location.hash.slice(1));
const token=window.CYTISUS_UI_TOKEN||hash.get('token')||'';
if(hash.has('token'))history.replaceState(null,'',location.pathname+location.search);
let dshSessionId;
if (new URLSearchParams(location.search).get('dsh') === '1' && window.parent !== window) {
  window.addEventListener('message',event=>{
    if (event.source !== window.parent || event.data?.type !== 'cytisus:dsh-session') return;
    const id=event.data.sessionId;
    dshSessionId=typeof id==='string'&&/^[a-zA-Z0-9_-]{1,200}$/.test(id)?id:undefined;
  });
}
export async function request(path,{onProgress,...options}={}){
  if(!token)throw new Error('请从 DSH 的 Cytisus 插件打开此界面，以连接本地项目服务。');
  const response=await fetch(path,{...options,headers:{Authorization:`Bearer ${token}`,...(options.body?{'Content-Type':'application/json'}:{}),...(dshSessionId?{'x-cytisus-dsh-session':dshSessionId}:{}),...(onProgress?{Accept:'application/x-ndjson'}:{}),...options.headers}});
  let body;
  if(response.headers.get('content-type')?.startsWith('application/x-ndjson')){
    let pending='';
    for await(const chunk of response.body.pipeThrough(new TextDecoderStream())){
      const lines=(pending+chunk).split('\n');
      pending=lines.pop();
      for(const line of lines){
        const entry=JSON.parse(line);
        if(entry.progress)onProgress?.(entry.progress);
        else body=entry;
      }
    }
  }else body=await response.json();
  if(!body)throw new Error('研究助手连接中断，请重试。');
  if(!response.ok||!body.ok){const e=new Error(body.error?.message||'操作未能完成，请重试。');e.code=body.error?.code;throw e;}
  return body;
}
export function errorMessage(error){return error.code?`${error.message}（${error.code}）`:error.message;}
export function readFileBase64(file){return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(',')[1]);reader.onerror=()=>reject(new Error('文件读取失败。'));reader.readAsDataURL(file);})}
export function downloadProject(project){
  const name=(project.project.name||'研究项目').replace(/[\\/:*?"<>|]/g,'_')+'.cytis';
  // Keep the portable file within the same byte budget used for imports.
  const text=JSON.stringify(project);
  if(window.webkit?.messageHandlers?.saveProject){window.webkit.messageHandlers.saveProject.postMessage({name,text,projectId:project.project.id,revision:project.project.revision});return;}
  const url=URL.createObjectURL(new Blob([text],{type:'application/json;charset=utf-8'}));
  const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
export function downloadText(text,name,type='text/plain;charset=utf-8'){
  if(window.webkit?.messageHandlers?.saveFile){
    const bytes=new TextEncoder().encode(text);let binary='';for(let i=0;i<bytes.length;i+=32768)binary+=String.fromCharCode(...bytes.subarray(i,i+32768));
    window.webkit.messageHandlers.saveFile.postMessage({name,base64:btoa(binary),mimeType:type});return;
  }
  const url=URL.createObjectURL(new Blob([text],{type}));const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
export async function downloadBlob(blob,name){
  if(window.webkit?.messageHandlers?.saveFile){const base64=await readFileBase64(blob);window.webkit.messageHandlers.saveFile.postMessage({name,base64,mimeType:blob.type});return;}
  const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
export async function saveResearchZip(runId,expectedRevision,names){
  if(!token)throw new Error('请从 Cytisus 打开本地项目。');
  const response=await fetch('/api/toolkits/zip',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    body:JSON.stringify({runId,expectedRevision,packageScope:'reader',names})});
  if(!response.ok){
    const body=await response.json().catch(()=>null);
    throw new Error(body?.error?.message||'ZIP 生成失败。');
  }
  const blob=await response.blob();
  return saveReportBlob(blob,'Cytisus-读者复核包.zip');
}
export async function saveAIDraft(runId,draftId,expectedRevision,format){
  if(!token)throw new Error('请从 Cytisus 打开本地项目。');
  const response=await fetch('/api/research-runs/'+encodeURIComponent(runId)+'/ai-report/export',{
    method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    body:JSON.stringify({draftId,expectedRevision,format}),
  });
  if(!response.ok){
    const body=await response.json().catch(()=>null);
    throw new Error(body?.error?.message||'AI 报告导出失败。');
  }
  return saveReportBlob(await response.blob(),'Cytisus-AI研究报告草稿.'+format);
}
async function saveReportBlob(blob,name){
  const handler=window.webkit?.messageHandlers?.saveFile;
  if(!handler){await downloadBlob(blob,name);return {reason:'download-started'};}
  const base64=await readFileBase64(blob);
  const requestId=crypto.randomUUID();
  return new Promise((resolve,reject)=>{
    const remove=()=>{clearTimeout(timer);window.removeEventListener('cytisus:file-saved',receive);};
    const receive=event=>{
      if(event.detail?.requestId!==requestId)return;
      remove();
      resolve(event.detail);
    };
    const timer=setTimeout(()=>{remove();reject(new Error('未收到原生保存回执，请检查保存结果。'));},600000);
    window.addEventListener('cytisus:file-saved',receive);
    try {handler.postMessage({name,base64,requestId,mimeType:blob.type});}
    catch(error){remove();reject(error);}
  });
}
export async function downloadSvgPng(svg,name){
  // The app's CSP allows data: images, not blob: image sources. Encode UTF-8
  // explicitly so CJK labels render correctly without weakening that policy.
  const bytes=new TextEncoder().encode(svg);let binary='';for(let i=0;i<bytes.length;i+=32768)binary+=String.fromCharCode(...bytes.subarray(i,i+32768));
  const img=new Image();await new Promise((resolve,reject)=>{img.onload=resolve;img.onerror=()=>reject(new Error('图示无法转换为 PNG。'));img.src='data:image/svg+xml;base64,'+btoa(binary)});
  const canvas=document.createElement('canvas');canvas.width=img.naturalWidth*2;canvas.height=img.naturalHeight*2;
  const context=canvas.getContext('2d');if(!context||!canvas.width||!canvas.height)throw new Error('图示尺寸无效，无法导出 PNG。');
  context.drawImage(img,0,0,canvas.width,canvas.height);
  const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));if(!blob)throw new Error('PNG 生成失败，请重试。');
  await downloadBlob(blob,name);
}
export async function downloadOriginal(documentId,name){
  if(!token)throw new Error('请从 Cytisus 打开本地项目。');
  const response=await fetch(`/api/originals/${encodeURIComponent(documentId)}`,{headers:{Authorization:`Bearer ${token}`}});
  if(!response.ok){let body;try{body=await response.json()}catch{}const error=new Error(body?.error?.message||'原件下载失败。');error.code=body?.error?.code;throw error;}
  const blob=await response.blob();
  if(window.webkit?.messageHandlers?.saveFile){const base64=await readFileBase64(blob);window.webkit.messageHandlers.saveFile.postMessage({name,base64,mimeType:blob.type});return;}
  const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
export async function copyText(text){
  if(window.webkit?.messageHandlers?.copyText){window.webkit.messageHandlers.copyText.postMessage(text);return;}
  await navigator.clipboard.writeText(text);
}
export function revealExport(path){
  if(window.webkit?.messageHandlers?.revealExport){window.webkit.messageHandlers.revealExport.postMessage({path});return true;}
  return false;
}
export function readyForNativeProject(completedId){
  window.webkit?.messageHandlers?.projectOpenReady?.postMessage(completedId?{completedId}:{});
}
