import {MAX_UNRESOLVED,MAX_AI_QUESTION_LENGTH} from '../shared/report-limits.mjs';

// Accept lossless variations only. Unknown keys must not disappear silently.
function questionText(item){
  if(!item||typeof item!=='object'||Array.isArray(item))return item;
  const labels={question:'',reason:'原因',nextAction:'后续动作'};
  const keys=Object.keys(item);
  if(!keys.length||keys.some(k=>!Object.hasOwn(labels,k)||typeof item[k]!=='string'))return item;
  return Object.entries(labels).flatMap(([k,label])=>item[k]?.trim()?
    [(label?label+'：':'')+item[k].trim()]:[]).join('\n');
}

export function normalizeReport(raw){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return raw;
  const {unresolved,findings}=raw;
  const items=unresolved==null||unresolved===''?[]:Array.isArray(unresolved)?unresolved:[unresolved];
  const ids=v=>typeof v==='string'&&/^(?:e\d+|\[e\d+\])$/i.test(v.trim())?[v]:v;
  const questions=items.map(questionText);
  // A large malformed list still belongs to the user. Expose nonstandard rows
  // as editable text rather than requesting a shorter list from the model.
  if(items.length>MAX_UNRESOLVED){
    for(const [index,item] of questions.entries()){
      if(typeof item!=='string'||!item.trim())questions[index]=JSON.stringify(items[index]);
    }
  }
  return {...raw,unresolved:questions,
    findings:Array.isArray(findings)?findings.map(f=>f&&typeof f==='object'?
      {...f,supportIds:ids(f.supportIds),counterIds:ids(f.counterIds??[])}:f):findings};
}

// Keep distinct questions individually editable, including minority issues that
// disappeared during synthesis. Attach omitted counterexamples to their batch.
export function collectIssues(candidate,parts){
  const rows=[...new Set(candidate.unresolved)].map(text=>({text}));
  const known=new Map(rows.map(r=>[r.text,r]));
  const included=new Set(candidate.findings.flatMap(f=>f.counterIds));
  for(const [i,part] of parts.entries()){
    let first;
    for(const text of part.unresolved){
      if(!known.has(text)){
        const row={text,batch:i+1};
        known.set(text,row);
        rows.push(row);
      }
      first??=known.get(text);
    }
    const ids=[...new Set(part.findings.flatMap(f=>f.counterIds))].filter(id=>!included.has(id));
    for(let j=0;j<ids.length;j+=100){
      const counters=ids.slice(j,j+100);
      if(!first||first.counters){
        first={text:'请复核分段分析中标出的候选反例。'};
        rows.push(first);
      }
      Object.assign(first,{counters,batch:i+1});
      counters.forEach(id=>included.add(id));
    }
  }
  // A report with many batches must not force the user to retain >20 rows.
  const protectedRows=rows.filter(row=>row.counters);
  if(protectedRows.length>MAX_UNRESOLVED){
    const ids=protectedRows.flatMap(row=>row.counters);
    if(ids.length>100*MAX_UNRESOLVED)throw Object.assign(
      new Error('候选反例超过报告容量，请先在工作台复核反例后重新分析。'),
      {code:'AI_REPORT_TOO_LARGE',status:422});
    for(const row of protectedRows)delete row.counters;
    for(let i=0;i<ids.length;i+=100){
      rows.push({text:'跨资料复核候选反例（第 '+(i/100+1)+' 组）。',counters:ids.slice(i,i+100)});
    }
  }
  return rows;
}
export function needsReview(rows){
  return rows.length>MAX_UNRESOLVED||rows.some(r=>r.text.length>MAX_AI_QUESTION_LENGTH);
}
