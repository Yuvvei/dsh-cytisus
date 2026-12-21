import {codingFramework} from './coding-framework.mjs';
import {createHash} from 'node:crypto';
import {locateEvidence} from './evidence-locator.mjs';
import {cutsQualifier} from './auto-coding-scope.mjs';

// Independent first pass: no prior code names, examples, or accepted findings.
// Only unique verbatim excerpts can become leads, never formal evidence.
export async function generateResearchBatch(adapter,run,payload,context){
  const {assistant,studyMode,approach,question,analysisUnit}=run.protocol;
  const {onStage,readingCache,...rest}=context;
  const options={...rest,assistant};
  if(approach==='deductive')payload={...payload,...codingFramework(run.protocol)};
  onStage?.('等待模型回复');
  if(payload.repair||!assistant||!studyMode||typeof adapter.inspectMaterial!=='function')return adapter.generateBatch(payload,options);
  const independent=studyMode==='incremental'||Boolean(run.sourceBatches);
  const notes=new Map();
  if(independent){
    for(const {windowId,text} of payload.windows){
      const key=createHash('sha256').update(JSON.stringify(['blind-v1',assistant,studyMode,approach,question,analysisUnit,windowId,text])).digest('hex');
      const saved=await readingCache?.load(key);
      if(saved&&saved.ranges.every(([a,b])=>a<b&&b<=text.length)){
        options.signal?.throwIfAborted();
        notes.set(windowId,{summary:saved.summary,ranges:saved.ranges});
        continue;
      }
      let reading;
      try {
        onStage?.('独立阅读');
        reading=await adapter.inspectMaterial({mode:'read',purpose:'独立辨认与问题有关的新意义、条件和反例。保留完整原话。',question,analysisUnit,text},options);
      }catch(error){
        if(error.code==='INVALID_AUTO_CODEBOOK_DRAFT')throw Object.assign(new Error('独立阅读结果格式有误，请继续编码以重试。'),{code:'AI_INVALID_READING'});
        throw error;
      }
      const ranges=[];
      for(const quote of [...(reading.counterQuotes??[]),...(reading.quotes??[])]){
        const hit=locateEvidence(text,quote);
        if(!hit||hit.quote.length>500)continue;
        const start=hit.start,end=start+hit.quote.length;
        if(cutsQualifier(text.slice(Math.max(0,start-24),start),text.slice(end,end+24)))continue;
        if(!ranges.some(([a,b])=>a===start&&b===end))ranges.push([start,end]);
        if(ranges.length===6)break;
      }
      await readingCache?.save({key,summary:reading.summary,ranges});
      notes.set(windowId,{summary:reading.summary,ranges});
    }
  }
  options.signal?.throwIfAborted();
  if(independent)onStage?.('等待编码建议');
  const responseRules=[...payload.responseRules,'按定义核对并检查遗漏、反例。未覆盖的相关原话及原因放入 discussion。'];
  if(approach==='deductive')responseRules.push('保留框架外发现。');
  if(approach==='hybrid')responseRules.push('区分预设与新发现。');
  if(independent)responseRules.push('独立笔记仅提示线索，ranges 为正文 UTF-16 起止位置（不含末位）。以完整原文为准。');
  const result=await adapter.generateBatch({...payload,approach,studyMode,responseRules,
    windows:payload.windows.map(w=>notes.has(w.windowId)?{...w,independentReading:notes.get(w.windowId)}:w)},options);
  if(!Array.isArray(result)||!notes.size)return result;
  return result.map(row=>{
    const note=notes.get(row?.windowId);
    if(!note||!Array.isArray(row.candidates))return row;
    const discussion=Array.isArray(row.discussion)?row.discussion.slice(0,3):[];
    const {text}=payload.windows.find(w=>w.windowId===row.windowId);
    for(const [start,end] of note.ranges){
      const quote=text.slice(start,end);
      if(discussion.length>=3)break;
      if(![...row.candidates,...discussion].some(item=>typeof item?.quote==='string'&&item.quote.trim()&&
        (item.quote.includes(quote)||quote.includes(item.quote))))discussion.push({quote,reason:'独立阅读提及，当前编码未覆盖。请核对是否需要补充概念或保留反例。'});
    }
    return {...row,discussion};
  });
}
