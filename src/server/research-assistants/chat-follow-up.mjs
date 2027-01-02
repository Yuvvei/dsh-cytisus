import {randomUUID} from 'node:crypto';
import {fingerprint} from '../fingerprint.mjs';
import {sample} from './chat-evidence.mjs';

export const refersBack=/(?:刚才|上(?:一)?(?:次|轮|面|条)|这一点|这个解释|这些(?:引文|例子|证据)|换(?:一)?(?:个|种)解释|说简单(?:些|点)|^(?:请)?(?:继续|再说说|为什么|找反例|有(?:没有)?反例|展开讲讲)[。！？!?]*$)/u;

// Only the live view has the opaque handle. Retain a bounded set of selectors
// and offsets in memory, never a copy of the passage or the assistant's answer.
export function createFollowUps(){
  const threads=new Map();
  return ({threadId,followUp},project,run,documents)=>{
    const basis=()=>fingerprint([project.id,project.revision,run.id,run.protocol.assistant,
      run.updatedAt,run.stale,run.inputsSha256,run.codebookDraftSession,
      run.protocol.sourceIds.map(id=>[id,documents.get(id)?.sha256])]);
    return {
      previous(){
        const entry=threads.get(threadId);
        if(entry&&entry.handle===followUp&&entry.basis===basis())return entry;
      },
      remember(scope,target,citations){
        if(!threadId)return;
        const handle=randomUUID();
        target??={type:'spans',spans:citations.slice(0,12).map(({documentId,start,end})=>({documentId,start,end}))};
        threads.delete(threadId);
        threads.set(threadId,{handle,basis:basis(),scope,target});
        if(threads.size>32)threads.delete(threads.keys().next().value);
        return handle;
      },
    };
  };
}

export function previousSpans(spans,read){
  const samples=[];
  for(const {documentId,start,end} of spans){
    const doc=read(documentId);
    if(!doc||start<0||end>doc.text.length||start>=end)return {error:'原文已变化，请重新核对。'};
    samples.push(sample(doc,start,end,'P'+(samples.length+1)));
  }
  return {samples,scope:'上轮引文 · '+samples.length+' 处'};
}
