import {locateEvidence} from './evidence-locator.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {compareReadings} from './research-pilot.mjs';
import {cutsQualifier,MATERIAL_CODING,planAutoCodingWindows} from './auto-coding-scope.mjs';
import {turns} from '../shared/transcript-turns.mjs';

const CORPUS_BYTES=96*1024;
export const READING_SECTIONS={...MATERIAL_CODING,size:28_000,overlap:1400};
const measure=value=>Buffer.byteLength(JSON.stringify(value));
const excerpt=(text,max)=>[...text].slice(0,max).join('');

function sourceSpan(doc,start,end,id,questions=[...turns(doc.text)].filter(turn=>turn.label==='采访者')) {
  return {id,documentId:doc.id,name:doc.name,sha256:doc.sha256,start,end,text:doc.text.slice(start,end),
    questions:questions.filter(turn=>turn.start<end&&turn.end>start)};
}

function surveyExcerpts(doc) {
  const {text}=doc;
  const length=2200;
  return [...new Set([0,Math.max(0,Math.floor(text.length/2)-length/2),Math.max(0,text.length-length)])]
    .map(start=>({start,text:text.slice(start,start+length).toWellFormed()}));
}

export async function surveyLongMaterial(doc,inspect,size=MATERIAL_CODING.size) {
  if (doc.text.length<=size) return null;
  const {summary}=await inspect({material:doc.name,mode:'overview',excerpts:surveyExcerpts(doc)});
  return summary;
}

// The quotation remains verbatim. These neighbors are interpretation aids and never anchors.
export function passageContext(text,start,end) {
  const before=text.slice(Math.max(0,start-120),start).replace(/^[\uDC00-\uDFFF]/u,'');
  const after=text.slice(end,end+120).replace(/[\uD800-\uDBFF]$/u,'');
  return {before,after};
}

function verifiedSection(doc,start,end,result) {
  const section=doc.text.slice(start,end);
  const evidence=[];
  const seen=new Set();
  for(const [kind,quotes] of [['boundary',result.counterQuotes??[]],['typical',result.quotes??[]]]){
    for(const quote of quotes){
      if(typeof quote!=='string'||!quote.trim()||quote.length>500||!quote.isWellFormed()||seen.has(quote))continue;
      const hit=locateEvidence(section,quote);
      if(!hit||hit.quote.length>500)continue;
      const at=hit.start;
      const context=passageContext(doc.text,start+at,start+at+hit.quote.length);
      if(cutsQualifier(context.before,context.after))continue;
      evidence.push({start:start+at,end:start+at+hit.quote.length,kind});
      seen.add(quote);
    }
  }
  return {start,end,summary:result.summary,topics:result.topics,minority:result.minority,evidence};
}

function synthesisCorpus(documents,records,structured) {
  const samples=[],materialNotes=[],contexts={};
  const noteLimit=Math.min(1400,Math.max(38,Math.floor(22000/documents.length)));
  const groups=documents.map((doc,index)=>{
    const {overview,sections,profile}=records[doc.id];
    const unique=new Map();
    for(const item of sections.flatMap(part=>part.evidence)){
      const key=item.start+':'+item.end;
      if(!unique.has(key)||item.kind==='boundary')unique.set(key,item);
    }
    const evidence=[...unique.values()].sort((a,b)=>Number(b.kind==='boundary')-Number(a.kind==='boundary'));
    const summaries=sections.map(part=>excerpt(part.summary,Math.max(30,Math.floor(noteLimit/sections.length))));
    if(overview)contexts[doc.id]=excerpt([overview,...summaries].join('\n'),2000);
    const note={material:index+1,sampleIds:[],summary:excerpt(summaries.join(' / '),noteLimit),
      verifiedQuotes:evidence.length};
    if(structured){
      const brief=profile.summary;
      const units=Array.from(brief);
      note.summary=units.length<=noteLimit?brief:
        units.slice(0,Math.floor(noteLimit/2)).join('')+'…'+units.slice(-Math.floor(noteLimit/2)).join('');
      const minority=[...new Set([...sections.map(part=>part.minority),profile.minority].filter(Boolean))];
      note.minority=excerpt(minority.reverse().join(' / '),Math.min(360,noteLimit));
      note.topics=[...new Set([...(profile.topics??[]),...sections.flatMap(part=>part.topics??[])])]
        .slice(0,Math.min(8,Math.ceil(noteLimit/40)));
      if(overview||doc.text.length>MATERIAL_CODING.size)contexts[doc.id]=excerpt([profile.summary,note.minority].join('\n'),2000);
    }
    materialNotes.push(note);
    return {doc,note,evidence,questions:[...turns(doc.text)].filter(turn=>turn.label==='采访者')};
  });
  // Each material has a turn before any material receives a second sample.
  // Bound the actual bytes instead of truncating a quotation to make it fit.
  let budget=96*1024;
  const ordered=[...groups].sort((a,b)=>a.doc.id.localeCompare(b.doc.id));
  const rounds=Math.max(...groups.map(group=>group.evidence.length));
  for(let i=0;i<rounds;i++){
    for(const {doc,note,evidence,questions} of ordered){
      const item=evidence[i];
      if(!item)continue;
      const {start,end,kind}=item;
      const sample=sourceSpan(doc,start,end,'S'+(samples.length+1),questions);
      sample.context=passageContext(doc.text,start,end);
      sample.kind=kind;
      const cost=measure({id:sample.id,text:sample.text,context:sample.context,kind});
      if(cost>budget)continue;
      budget-=cost;
      samples.push(sample);
      note.sampleIds.push(sample.id);
    }
  }
  return {samples,materialNotes,contexts};
}

const SPLIT=Symbol('split failed window');
function retryable(error){
  if(error.upstreamStatus>=400&&error.upstreamStatus<500&&error.upstreamStatus!==408)return false;
  return ['AI_TIMEOUT','AI_MODEL_TEMPORARY','AI_UPSTREAM_FAILED'].includes(error.code);
}

async function inspectReading(inspect,payload,progress,signal,report,{split=false,limit=2}={}){
  for(let attempt=0;attempt<=limit;attempt++){
    signal?.throwIfAborted();
    const label=progress.label+(attempt?` · 重试 ${attempt}/2`:'');
    if(attempt){
      report?.({...progress,label});
      await delay(1000*attempt,undefined,{signal:signal??undefined});
      if(split&&attempt===2)return SPLIT;
    }
    const started=Date.now();
    const pulse=report?setInterval(()=>{
      const seconds=Math.floor((Date.now()-started)/1000);
      report({...progress,label:label+` · 已等待 ${Math.floor(seconds/60)}分${seconds%60}秒`});
    },10_000):null;
    try{
      return await inspect(payload);
    }catch(error){
      signal?.throwIfAborted();
      if(split&&['AI_CONTEXT_LIMIT','AI_OUTPUT_LIMIT'].includes(error.code))return SPLIT;
      if(attempt===limit||!retryable(error))throw error;
    }finally{clearInterval(pulse);}
  }
}

export async function readResearchCorpus(documents,inspect,onProgress,signal,{records={},onCheckpoint,structured=false,resilient=false}={}) {
  signal?.throwIfAborted();
  if (!structured&&documents.every(doc=>doc.text.length<=READING_SECTIONS.size)&&measure(documents.map(({name,text})=>({name,text})))<=CORPUS_BYTES) {
    return {samples:documents.map((doc,index)=>sourceSpan(doc,0,doc.text.length,'S'+(index+1))),materialNotes:[],contexts:{}};
  }
  let progress;
  const report=value=>{progress=value;onProgress?.(value);};
  const read=resilient?(payload,options)=>inspectReading(inspect,payload,progress,signal,onProgress,options):inspect;
  for(const [index,doc] of documents.entries()){
    signal?.throwIfAborted();
    const status={label:resilient?`正在通读第 ${index+1} 份资料`:'正在通读资料',completed:index,total:documents.length};
    report(status);
    let record=records[doc.id];
    if(!record){
      const overview=await surveyLongMaterial(doc,read,READING_SECTIONS.size);
      signal?.throwIfAborted();
      record={overview,sections:[]};
      records[doc.id]=record;
      if(overview)await onCheckpoint?.(records);
    }
    const sections=record.plan??planAutoCodingWindows(doc.text,READING_SECTIONS);
    // Persist absolute offsets so a restart after a partial split never skips a window.
    const finalAttempt=new Set();
    while(record.sections.length<sections.length){
      signal?.throwIfAborted();
      const i=record.sections.length;
      const window=sections[i];
      const {start,end}=window;
      const reduced=finalAttempt.has(window);
      if(sections.length>1)report({...status,label:`正在通读第 ${index+1} 份资料的第 ${i+1} / ${sections.length} 段`+
        (reduced?' · 缩小分段重试 2/2':'')});
      const payload={material:doc.name,mode:'read',text:doc.text.slice(start,end),
        ...(record.overview||window.split?{overview:record.overview??undefined,sectionStart:start,totalLength:doc.text.length,
          context:passageContext(doc.text,start,end)}:{})};
      const result=resilient?await read(payload,{split:(window.depth??Number(Boolean(window.split)))<2&&end-start>=2000,limit:reduced?0:2}):await inspect(payload);
      signal?.throwIfAborted();
      if(result===SPLIT){
        const smaller=planAutoCodingWindows(payload.text,{...READING_SECTIONS,size:Math.ceil(payload.text.length*0.6),overlap:500})
          .map(part=>({start:start+part.start,end:start+part.end,split:true,depth:(window.depth??Number(Boolean(window.split)))+1}));
        sections.splice(i,1,...smaller);
        smaller.forEach(part=>finalAttempt.add(part));
        record.plan=sections;
        await onCheckpoint?.(records);
        continue;
      }
      record.sections.push(verifiedSection(doc,start,end,result));
      await onCheckpoint?.(records);
    }
  }
  const comparisons=structured?await compareReadings(documents,records,read,report,signal,onCheckpoint):null;
  const corpus=synthesisCorpus(documents,records,structured);
  if(structured)corpus.comparisons=comparisons;
  return corpus;
}
