import {CODING_PAGE_SIZE,outputBudget} from '../shared/dsh-policy.mjs';
import {MATERIAL_CODING,planAutoCodingWindows} from './auto-coding-scope.mjs';
import {READING_SECTIONS} from './research-corpus.mjs';
import {literatureBodyEnd} from './research-assistants/literature-body.mjs';

// Planning assumptions only. No model metadata, prompts or prices are persisted.
const typical={reading:900,comparison:1000,synthesis:6000,pilot:1500,coding:2000,report:3000};
const bytes=value=>Buffer.byteLength(typeof value==='string'?value:JSON.stringify(value));
function workload(phase){
  const result={phase,calls:0,inputTokens:0,outputTokens:0,ceiling:0,steps:{}};
  function add(stage,size,count=1){
    if(count<=0)return;
    result.calls+=count;
    result.steps[stage]=(result.steps[stage]??0)+count;
    result.inputTokens+=count*(1000+Math.ceil(size/2.5));
    result.outputTokens+=count*typical[stage];
    result.ceiling+=count*outputBudget(stage);
  }
  return {result,add};
}

export function estimateCodebook(documents,reading,structured){
  const {result,add}=workload('codebook');
  const direct=!structured&&documents.every(doc=>doc.text.length<=READING_SECTIONS.size)&&
    bytes(documents.map(({name,text})=>({name,text})))<=96*1024;
  if(!reading?.corpus&&!direct){
    let comparisons=0;
    for(const doc of documents){
      const saved=reading?.records?.[doc.id];
      if(!saved&&doc.text.length>READING_SECTIONS.size)add('reading',bytes(doc.text.slice(0,6600)));
      const sections=saved?.plan??planAutoCodingWindows(doc.text,READING_SECTIONS);
      for(const {start,end} of sections.slice(saved?.sections?.length??0))add('reading',bytes(doc.text.slice(start,end)));
      for(let n=sections.length;n>1;n=Math.ceil(n/8))comparisons+=Math.floor(n/8)+Number(n%8>1);
    }
    for(let n=documents.length;n>8;){n=Math.ceil(n/8);comparisons+=n;}
    if(structured)add('comparison',12000,comparisons-(reading?.records?.comparisons?.length??0));
  }
  add('synthesis',direct?documents.reduce((n,d)=>n+bytes(d.text),0):Math.min(96000,documents.length*4000));
  if(structured)add('pilot',24000);
  return result;
}

export function estimateCoding(documents,run,{contexts={},items=[],status,action,beforeDraft=false}={}){
  const {result,add}=workload('coding');
  const independent=run.protocol.studyMode&&(run.protocol.studyMode==='incremental'||run.sourceBatches);
  // Before approval, reserve 10k bytes for the as-yet unknown definitions.
  const codeBytes=beforeDraft?10000:bytes(items.map(({name,description,definition,inclusion,exclusion})=>
    ({name,definition:definition??description,inclusion,exclusion})));
  const rejected=new Set(status?.reviewWindows.map(w=>w.id));
  const remaining=action==='retry-failed'?status?.emptyWindows.filter(w=>rejected.has(w.id)||w.noCandidateType==='model-failure')
    :status?.windows.filter(w=>w.state!=='done');
  let windows=0;
  for(const doc of documents){
    const endOfBody=run.protocol.assistant==='literature'?literatureBodyEnd(doc.text):doc.text.length;
    const spans=remaining?.filter(w=>w.documentId===doc.id)??planAutoCodingWindows(doc.text,MATERIAL_CODING);
    windows+=spans.length;
    const expectContext=beforeDraft&&(run.protocol.studyMode||doc.text.length>READING_SECTIONS.size);
    if(!status&&!expectContext&&!contexts[doc.id]&&doc.text.length>MATERIAL_CODING.size&&endOfBody===doc.text.length)
      add('reading',bytes(doc.text.slice(0,6600)));
    for(const {start,end} of spans){
      const text=doc.text.slice(start,Math.min(end,endOfBody));
      if(endOfBody<doc.text.length&&!text.trim())continue;
      if(independent)add('reading',bytes(text));
      const contextBytes=endOfBody<doc.text.length?0:expectContext&&doc.text.length>MATERIAL_CODING.size?2000:bytes(contexts[doc.id]??'');
      add('coding',bytes(text)+codeBytes+contextBytes);
    }
  }
  return {...result,windows,pages:Math.ceil((status?.windows.length??windows)/CODING_PAGE_SIZE)};
}

export function estimateReport(planned,completed=0){
  const {result,add}=workload('report');
  for(const payload of planned.slice(completed))add('report',bytes(payload));
  if(planned[0]?.phase==='part')add('report',32000);
  return result;
}
