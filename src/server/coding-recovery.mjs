import {setTimeout as delay} from 'node:timers/promises';
import {generateAutoCodingBatch} from './auto-coding-batches.mjs';
import {planAutoCodingWindows,MATERIAL_CODING,checkWindowCapacity} from './auto-coding-scope.mjs';

const malformed=new Set(['AUTO_CODING_BATCH_RESPONSE','AI_INVALID_READING']);
const temporary=new Set(['AI_TIMEOUT','AI_MODEL_TEMPORARY','AI_UPSTREAM_FAILED','AI_EMPTY_RESPONSE']);
function recoverable(error){
  if(error.code==='AI_CONTEXT_LIMIT'||error.code==='AI_OUTPUT_LIMIT'||malformed.has(error.code))return true;
  if(error.upstreamStatus>=400&&error.upstreamStatus<500&&error.upstreamStatus!==408)return false;
  return temporary.has(error.code);
}

// Validate each smaller reply against its own text. Commit only the original
// window, with absolute UTF-16 offsets, once all its pieces have succeeded.
async function smallerBatch(batch,invoke,check,attempt,cache,depth=1){
  const entry=batch.entries[0],source=batch.payload.windows[0];
  const parts=planAutoCodingWindows(entry.text,{...MATERIAL_CODING,size:Math.ceil(entry.text.length*.6),overlap:500});
  const candidates=new Map(),discussion=new Map(),rejectionCounts={};
  let validationIssues=0,empty;
  for(const [index,{start,end}] of parts.entries()){
    check();
    const text=entry.text.slice(start,end);
    const piece={...entry,text,start:entry.start+start,end:entry.start+end,
      before:start?entry.text.slice(Math.max(0,start-24),start):entry.before,
      after:end<entry.text.length?entry.text.slice(end,end+24):entry.after};
    const payload={...batch.payload,windows:[{...source,text,wholeMaterial:false}]};
    const key=piece.start+':'+piece.end;
    let result=cache.get(key);
    if(!result){
      const work={...batch,entries:[piece],payload};
      try{
        [result]=await invoke(work,`缩小分段重试 ${attempt}/2 · 第 ${index+1}/${parts.length} 段`);
      }catch(error){
        check();
        if(depth>=2||text.length<2000||error.diagnostic==='window-capacity'||
           !['AI_OUTPUT_LIMIT','AI_CONTEXT_LIMIT'].includes(error.code))throw error;
        [result]=await smallerBatch(work,invoke,check,attempt,cache,depth+1);
      }
      cache.set(key,result);
    }
    for(const item of result.candidates)candidates.set([item.codeId,item.start,item.end].join('/'),item);
    for(const item of result.discussion??[])discussion.set(item.start+':'+item.end,item);
    validationIssues+=result.validationIssues??0;
    for(const [key,value] of Object.entries(result.rejectionCounts??{}))rejectionCounts[key]=(rejectionCounts[key]??0)+value;
    if(!empty||result.validationIssues||(!empty.validationIssues&&result.noCandidateType==='codebook-gap'))empty=result;
  }
  checkWindowCapacity(candidates.size,validationIssues);
  return [{windowId:entry.id,status:'review',candidates:[...candidates.values()],
    ...(discussion.size?{discussion:[...discussion.values()].slice(0,3)}:{}),
    ...(validationIssues?{validationIssues,rejectionCounts}:{}),
    ...(!candidates.size?{noCandidateReason:empty.noCandidateReason,noCandidateType:empty.noCandidateType}:{})}];
}

export async function codeWithRecovery(batch,generate,control){
  if(!control||batch.payload.scope!=='material'||batch.entries.length!==1||!batch.payload.windows.length)
    return generateAutoCodingBatch(batch,generate);
  const {notify,signal}=control;
  const check=()=>signal.throwIfAborted();
  const cache=new Map();
  let repairUsed=false;
  const invoke=async(work,label)=>{
    const rows=await generateAutoCodingBatch(work,async payload=>{
      check();
      notify(label);
      const rows=await generate(payload);
      check();
      notify('正在核对引文');
      return rows;
    },{signal,repair:repairUsed?undefined:async payload=>{
      check();
      repairUsed=true;
      notify('仅修复未通过的建议');
      const rows=await generate(payload);
      check();
      return rows;
    }});
    if(rows.some(item=>item.status!=='review')){
      throw Object.assign(Error('模型未返回可核验的编码窗口。'),{code:'AUTO_CODING_BATCH_RESPONSE'});
    }
    return rows;
  };
  let contextOnly=false,shrink=false;
  for(let attempt=0;attempt<=2;attempt++){
    check();
    const label=attempt?`重试 ${attempt}/2`:'正在编码';
    if(attempt){
      notify(label+' · 准备重发');
      try{await delay(attempt*1000,undefined,{signal});}catch(error){check();throw error;}
    }
    try{
      return (attempt===2||shrink)&&batch.entries[0].text.length>=(shrink?2000:4000)
        ?await smallerBatch(batch,invoke,check,attempt,cache):await invoke(batch,label);
    }catch(error){
      check();
      if(error.diagnostic==='window-capacity'||!recoverable(error))throw error;
      if(attempt===2||attempt>0&&malformed.has(error.code)){
        const reason=malformed.has(error.code)?'模型返回格式无效':error.code==='AI_TIMEOUT'?'模型响应超时':error.code==='AI_CONTEXT_LIMIT'?'超过模型上下文限制':'模型未能完成请求';
        return [{windowId:batch.entries[0].id,status:'review',candidates:[],noCandidateType:'model-failure',
          noCandidateReason:`${reason}（${error.code}），${contextOnly?'缩小分段后':attempt===1?'重试后':'两轮重试后'}仍未完成。已跳过本资料剩余部分，可在研究复核中补跑。`}];
      }
      if(error.code==='AI_TIMEOUT'||error.code==='AI_OUTPUT_LIMIT')shrink=true;
      if(error.code==='AI_CONTEXT_LIMIT'){
        if(batch.entries[0].text.length<4000)throw error;
        contextOnly=attempt===0;
        attempt=1;
      }
    }
  }
}
