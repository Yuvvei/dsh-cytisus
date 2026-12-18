import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import {lstat,readFile,writeFile,rename,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';

const LIMIT=200;
const identifier=value=>typeof value==='string'&&/^[a-f0-9-]{36}$/.test(value)?value:undefined;
const label=value=>typeof value==='string'&&/^[\w./:+-]{1,100}$/.test(value)?value:undefined;
const status=(value,min=400)=>Number.isInteger(value)&&value>=min&&value<=599?value:undefined;
const errorCode=value=>typeof value==='string'&&/^[A-Z][A-Z0-9_]{1,95}$/.test(value)?value:undefined;
const number=value=>Number.isSafeInteger(value)&&value>=0?value:undefined;
const timing=value=>Number.isSafeInteger(value)&&value>=0&&value<=86_400_000?value:undefined;
const usageDetails=value=>{
  if(!value||typeof value!=='object'||Array.isArray(value))return undefined;
  const result=Object.fromEntries(['inputTokens','outputTokens','totalTokens','promptTokens','completionTokens',
    'reasoningTokens','cacheReadTokens','cacheWriteTokens'].flatMap(key=>number(value[key])===undefined?[]:[[key,value[key]]]));
  return Object.keys(result).length?result:undefined;
};

function errorDetails(error) {
  const code=errorCode(error?.code)??(error?.name==='AbortError'?'AI_CANCELLED':
    error?.name==='TimeoutError'?'AI_TIMEOUT':'AI_EXECUTION_ERROR');
  const field=typeof error?.field==='string'&&/^(?:codebook|gaps(?:\.\d+)?|items(?:\.\d+(?:\.(?:key|parentKey|name|definition|inclusion|exclusion|examples(?:\.\d+(?:\.(?:sampleId|quote|start|kind))?)?))?)?|(?:overview|findings|unresolved)(?:\.\d+)?(?:\.(?:title|interpretation|limitations|strength|supportIds|counterIds)(?:\.\d+)?)?)$/.test(error.field)?error.field:undefined;
  return {code,field,actualCount:number(error?.actualCount),limit:number(error?.limit),
    causeCode:errorCode(error?.cause?.code),httpStatus:status(error?.status),
    bridgeStatus:status(error?.bridgeStatus,300),upstreamStatus:status(error?.upstreamStatus),provider:label(error?.provider),model:label(error?.model),
    check:label(error?.diagnostic),...transportDetails(error)};
}

function transportDetails(value) {
  return {attempts:number(value?.attempts),effectiveMaxTokens:number(value?.effectiveMaxTokens),
    reasoningEffort:['off','none','minimal','low','medium','high','xhigh','max','ultra'].includes(value?.reasoningEffort)?value.reasoningEffort:undefined,
    finishReason:['stop','length','max_tokens','max-tokens','content-filter','content_filter','error','cancelled','aborted','abort','other','unknown'].includes(value?.finishReason)?value.finishReason:undefined,
    firstTextMs:timing(value?.firstTextMs),firstParagraphMs:timing(value?.firstParagraphMs),usage:usageDetails(value?.usage)};
}

export async function createAIMonitor(dataDir,{version}={}) {
  const path=join(dataDir,'ai-receipts.json');
  const trace=new AsyncLocalStorage();
  const running=new Map();
  let completed=[],storageCode,queue=Promise.resolve();
  try {
    const file=await lstat(path);
    if(!file.isFile()||(file.mode&0o077)||file.size>1024*1024)throw Error('Invalid receipt file');
    const rows=JSON.parse(await readFile(path,'utf8'));
    if(!Array.isArray(rows)||rows.length>LIMIT)throw Error('Invalid receipt list');
    // A new runtime owns the log once the old process has stopped.
    completed=rows.map(row=>row.outcome==='running'?{...row,outcome:'interrupted',code:'AI_RUNTIME_INTERRUPTED'}:row);
  } catch(error) {
    if(error.code!=='ENOENT')storageCode='AI_RECEIPT_READ_FAILED';
  }
  function persist() {
    // Read and write errors must never block generation or erase an unreadable log.
    if(storageCode==='AI_RECEIPT_READ_FAILED')return Promise.resolve();
    queue=queue.then(async()=>{
      const temp=path+'.'+randomUUID()+'.tmp';
      try {
        const rows=[...running.values(),...completed].slice(0,LIMIT);
        await writeFile(temp,JSON.stringify(rows,null,2)+'\n',{flag:'wx',mode:0o600});
        await rename(temp,path);
        storageCode=undefined;
      } catch {
        storageCode='AI_RECEIPT_WRITE_FAILED';
        await unlink(temp).catch(()=>{});
      }
    });
    return queue;
  }
  async function measure(phase,{runId,assistant,inputBytes,maxTokens,repair,mode}={},work) {
    const parent=trace.getStore();
    const id=randomUUID(),start=performance.now();
    const receipt={id,traceId:parent?.traceId??id,parentId:parent?.id,phase,startedAt:new Date().toISOString(),
      runId:parent?.runId??identifier(runId),assistant:['qualitative','literature'].includes(assistant)?assistant:undefined,
      mode:label(mode),inputBytes:number(inputBytes),maxTokens:number(maxTokens),repair:repair===true||undefined,
      pluginVersion:label(version),outcome:'running'};
    running.set(id,receipt);
    void persist();
    const annotate=({provider,model,outputBytes,code,check,invalidWindows,invalidCandidates,rejectionCounts,
      usage,firstTextMs,firstParagraphMs,...transport}={})=>{
      if(provider!==undefined)receipt.provider=label(provider);
      if(model!==undefined)receipt.model=label(model);
      if(outputBytes!==undefined)receipt.outputBytes=number(outputBytes);
      if(check!==undefined)receipt.check=label(check);
      if(code!==undefined){receipt.outcome=code==='AI_CANCELLED'?'cancelled':'warning';receipt.code=errorCode(code);}
      if(invalidWindows!==undefined)receipt.invalidWindows=number(invalidWindows);
      if(invalidCandidates!==undefined)receipt.invalidCandidates=number(invalidCandidates);
      if(usage!==undefined){const detail=usageDetails(usage);if(detail)receipt.usage=detail;}
      if(timing(firstTextMs)!==undefined)receipt.firstTextMs=timing(firstTextMs);
      if(timing(firstParagraphMs)!==undefined)receipt.firstParagraphMs=timing(firstParagraphMs);
      if(rejectionCounts){
        receipt.rejectionCounts=Object.fromEntries(['anchor','question','boundary','code','evidence','unknown'].flatMap(key=>{
          const count=rejectionCounts.reduce((sum,item)=>sum+(number(item?.[key])??0),0);
          return count?[[key,count]]:[];
        }));
      }
      Object.assign(receipt,Object.fromEntries(Object.entries(transportDetails(transport)).filter(([,value])=>value!==undefined)));
    };
    try {
      const result=await trace.run(receipt,()=>work(annotate));
      if(receipt.outcome==='running')receipt.outcome='success';
      return result;
    } catch(error) {
      const details=errorDetails(error);
      Object.assign(receipt,Object.fromEntries(Object.entries(details).filter(([,value])=>value!==undefined)));
      receipt.outcome=receipt.code==='AI_CANCELLED'?'cancelled':'failed';
      throw error;
    } finally {
      receipt.finishedAt=new Date().toISOString();
      receipt.durationMs=Math.round(performance.now()-start);
      running.delete(id);
      completed=[receipt,...completed].slice(0,LIMIT);
      void persist();
    }
  }
  return {measure,snapshot:()=>({pluginVersion:label(version),items:[...running.values()].reverse().concat(completed).slice(0,LIMIT),storageCode}),flush:()=>queue};
}
