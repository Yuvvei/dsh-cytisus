import {codingFramework} from './coding-framework.mjs';
import {locateEvidence} from './evidence-locator.mjs';
import {cutsQualifier,planAutoCodingWindows,MATERIAL_CODING} from './auto-coding-scope.mjs';
import {turns} from '../shared/transcript-turns.mjs';

// First preserve the time sequence of each long case, then compare across cases.
// Checkpoint every reduction, since losing the last comparison must not reread sources.
export async function compareReadings(documents,records,inspect,progress,signal,checkpoint) {
  const comparisons=records.comparisons??=[];
  let step=0;
  async function reduce(readings,scope){
    signal?.throwIfAborted();
    const sources=[...new Set(readings.flatMap(n=>n.sources??[n.material]))];
    if(!comparisons[step]){
      progress?.({label:scope==='case'?'正在梳理长篇资料':'正在比较不同资料的观点与反例'});
      const {summary,topics,minority}=await inspect({mode:'compare',scope,readings});
      signal?.throwIfAborted();
      comparisons.push({sources,summary,topics,minority});
      await checkpoint?.(records);
    }
    return comparisons[step++];
  }
  let notes=[];
  for(const [i,doc] of documents.entries()){
    let parts=records[doc.id].sections.map(({summary,topics,minority,evidence,start})=>({
      material:i+1,start,summary,topics,minority,counter:evidence.some(e=>e.kind==='boundary')
    }));
    while(parts.length>1){
      const next=[];
      for(let j=0;j<parts.length;j+=8){
        const group=parts.slice(j,j+8);
        next.push(group.length===1?group[0]:await reduce(group,'case'));
      }
      parts=next;
    }
    records[doc.id].profile=parts[0];
    notes.push(parts[0]);
  }
  if(notes.length<=8)return [];
  // Interleave similar topics rather than following the order of import.
  notes.sort((a,b)=>(a.topics?.[0]??a.summary).localeCompare(b.topics?.[0]??b.summary)||a.summary.localeCompare(b.summary));
  while(notes.length>8){
    const groups=Array.from({length:Math.ceil(notes.length/8)},()=>[]);
    notes.forEach((note,i)=>groups[i%groups.length].push(note));
    const next=[];
    for(const group of groups)next.push(await reduce(group,'cases'));
    notes=next;
  }
  return notes;
}

// Keep the units intact. Give priority to a counterexample and to material
// not used in the draft, then maximize the number of distinct topics.
export function pilotWindows(documents,corpus,draft){
  const used=new Set(draft.items.flatMap(item=>item.examples??[]).map(e=>e.documentId));
  const remaining=documents.map((doc,i)=>{
    const note=corpus.materialNotes[i];
    const counter=corpus.samples.find(s=>s.documentId===doc.id&&s.kind==='boundary');
    return {doc,material:i+1,topics:note?.topics??[],counter,minority:note?.minority};
  }).sort((a,b)=>a.doc.sha256.localeCompare(b.doc.sha256));
  const windows=[],seen=new Set();
  while(remaining.length&&windows.length<6){
    const score=item=>Number(!used.has(item.doc.id))*4+Number(Boolean(item.counter||item.minority))*(windows.length?1:20)+
      item.topics.filter(t=>!seen.has(t)).length;
    remaining.sort((a,b)=>score(b)-score(a));
    const {doc,topics,counter,material}=remaining.shift();
    topics.forEach(t=>seen.add(t));
    const spans=planAutoCodingWindows(doc.text,{...MATERIAL_CODING,size:4000,overlap:600});
    const span=(counter&&spans.find(s=>s.start<=counter.start&&s.end>=counter.end))??
      spans.find(s=>!draft.items.some(item=>item.examples?.some(e=>e.documentId===doc.id&&s.start<e.end&&e.start<s.end)))??spans[0];
    windows.push({windowId:'P'+(windows.length+1),material,text:doc.text.slice(span.start,span.end)});
  }
  return windows;
}

function located(text,item){
  const q=item?.quote;
  if(typeof q!=='string'||!q.trim()||q.length>1000)return false;
  const hit=locateEvidence(text,q,item.start);
  if(!hit||hit.quote.length>1000)return false;
  const i=hit.start;
  return !cutsQualifier(text.slice(Math.max(0,i-24),i),text.slice(i+hit.quote.length,i+hit.quote.length+24))&&
    ![...turns(text)].some(t=>t.label==='采访者'&&t.start<i+hit.quote.length&&t.end>i);
}

// The host JSON-encodes the prompt a second time. Split by complete definitions,
// never truncate a criterion or cut a window just to fit the request.
export function pilotRequests(shared,codes){
  const fits=payload=>Buffer.byteLength(JSON.stringify(JSON.stringify(payload)))<=192*1024;
  const requests=[];
  let current=[];
  for(const code of codes){
    if(!fits({...shared,codes:[...current,code]})){
      if(!current.length||!fits({...shared,codes:[code]}))throw Error('试编码请求过大');
      requests.push({...shared,codes:current});
      current=[];
    }
    current.push(code);
  }
  if(current.length)requests.push({...shared,codes:current});
  return requests;
}

export async function pilotCodebook(documents,corpus,draft,protocol,generate){
  const windows=pilotWindows(documents,corpus,draft);
  const {question,analysisUnit,approach,method}=protocol;
  const codes=draft.items.map(({key,parentKey,name,definition,inclusion,exclusion})=>({key,parentKey,name,definition,inclusion,exclusion}));
  const results=[];
  async function tryWindows(request){
    try{return await generate(request);}
    catch(error){
      if(error.code!=='AI_OUTPUT_LIMIT'||request.windows.length<2)throw error;
      const mid=Math.ceil(request.windows.length/2);
      const left=await tryWindows({...request,windows:request.windows.slice(0,mid)});
      const right=await tryWindows({...request,windows:request.windows.slice(mid)});
      return [...left,...right];
    }
  }
  for(const request of pilotRequests({...codingFramework(protocol),mode:'pilot',question,analysisUnit,approach,method,windows},codes)){
    const rows=await tryWindows(request);
    results.push({rows,keys:new Set(request.codes.map(c=>c.key))});
  }
  const issues=new Set(),tested=new Set();
  let count=0;
  const missing=corpus.materialNotes.filter(note=>!note.sampleIds.length).length;
  if(missing)issues.add(missing+' 份资料没有进入综合的可核验引文，请检查原文覆盖。');
  for(const {windowId,material,text} of windows){
    const label='资料 '+material+'（'+documents[material-1].name+'） · ';
    const fragments=results.map(({rows,keys})=>{
      const matches=Array.isArray(rows)?rows.filter(r=>r?.windowId===windowId):[];
      const entry=matches.length===1?matches[0]:null;
      if(!Array.isArray(entry?.candidates))return null;
      if(!entry.candidates.length&&!entry.noCandidateReason?.trim?.())return null;
      return {...entry,candidates:entry.candidates.map(c=>keys.has(c?.codeKey)?c:null)};
    });
    if(fragments.some(part=>!part)){
      issues.add(label+'试编结果缺失或重复，请人工复核。');
      continue;
    }
    const row={candidates:fragments.flatMap(part=>part.candidates),
      discussion:fragments.flatMap(part=>Array.isArray(part.discussion)?part.discussion:[]),
      noCandidateReason:fragments.map(part=>part.noCandidateReason).join(' / ')};
    const assignments=new Map();
    for(const item of row.candidates){
      const code=codes.find(c=>c.key===item?.codeKey);
      if(!code||!located(text,item)||!item.basis?.trim?.()||!item.cue?.trim?.()||!item.quote.includes(item.cue)){
        issues.add(label+'存在无法核验的试编结果，请对照原文。');
        continue;
      }
      const previous=assignments.get(item.quote);
      if(previous&&previous!==code.name)issues.add(label+'「'+previous+'」和「'+code.name+'」指向同一引文，请判断是否允许多重编码。');
      assignments.set(item.quote,code.name);
      tested.add(code.key);
    }
    if(assignments.size)count++;
    if(!row.candidates.length){
      const reason=typeof row.noCandidateReason==='string'?row.noCandidateReason.trim().slice(0,180):'';
      if(reason)count++;
      issues.add(label+(reason||'没有有效编码或说明。'));
    }
    for(const d of Array.isArray(row.discussion)?row.discussion.slice(0,3):[]){
      if(located(text,d)&&typeof d.reason==='string')issues.add(label+'「'+d.quote+'」'+d.reason.slice(0,180));
    }
  }
  const untested=codes.filter(c=>!tested.has(c.key)&&!codes.some(child=>child.parentKey===c.key));
  if(untested.length)issues.add('试编未命中 '+untested.length+' 个末级编码，如「'+untested.slice(0,3).map(c=>c.name).join('」「')+'」。不能据此判定无效。');
  if(results.length>1)issues.add('码本较大，已分组试编。请结合完整码本复核分组边界和遗漏。');
  if(count<windows.length)issues.add('有效试编 '+count+' / '+windows.length+' 份。部分结果无效，请人工试编后再批准。');
  return {count,issues:[...issues],sources:windows.map(w=>documents[w.material-1].name)};
}
