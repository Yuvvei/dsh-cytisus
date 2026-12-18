import {z} from 'zod';

// Aliases exist only inside a single message. E ids remain stable across the report.
export function compactReport(payload){
  if(!payload.evidence?.length)return payload;
  const sources={},codes={},names=new Map(),spans=new Map();
  const evidence=payload.evidence.map(({sourceTitle,code,source,text,...row})=>{
    if(sourceTitle)sources[source]=sourceTitle;
    if(!names.has(code))names.set(code,'C'+(names.size+1));
    const alias=names.get(code);
    codes[alias]=code;
    const span=row.span;
    delete row.span;
    const textRef=span&&spans.get(span);
    if(span&&!textRef)spans.set(span,row.id);
    return {...row,source,code:alias,...(textRef?{textRef}:{text})};
  });
  return {...payload,sources,codes,evidence};
}

export const findingReviewSchema=z.strictObject({mode:z.literal('finding'),id:z.uuid(),index:z.int().nonnegative()});
const invalid=()=>Object.assign(new Error('无法核实本次建议，原内容已保留。'),{code:'INVALID_AI_REPORT_RESULT',status:422});
const text=n=>z.string().trim().min(1).max(n);
const finding=z.object({title:text(160),interpretation:text(2000),limitations:text(900)});
export function prepareFindingReview({id,index,mode},record,input,protocol){
  const shared={mode,question:protocol.question,method:protocol.method};
  const item=record.report?.report.findings[index];
  if(!item||record.report.id!==id||record.report.basis!==input.basis||record.resume)throw invalid();
  const quotes=items=>items.map(e=>({source:protocol.sourceIds.indexOf(e.documentId)+1,text:e.quote}));
  const payload={...shared,title:item.title,interpretation:item.interpretation,limitations:item.limitations,
    support:quotes(item.evidence),counter:quotes(item.counterEvidence)};
  return {payload,validate(raw){
    const checked=finding.safeParse(raw);
    if(!checked.success)throw invalid();
    return checked.data;
  }};
}
