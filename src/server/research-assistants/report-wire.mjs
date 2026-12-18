import {parseModelJSON,parseCleanJSON} from './model-json.mjs';

// A second independent attempt, within the report workflow's existing retry budget.
// No failed output or new evidence is included in the prompt.
export const lineReportPrompt=[
  '仅按以下中文标签分行作答。每个字段占一行，不要 JSON、表格、代码围栏或前后说明。第一行写「概述：」和概述内容，最多3000字。',
  '每条发现依次写以下五行，可重复整组。标题最多160字，解释最多2000字，局限最多900字。',
  '发现：标题\n解释：证据支持的解释\n局限：解释边界\n支撑：本条支撑编号\n反例：本条反例编号或无',
  '仅使用本轮 evidence 或 catalogue 中的 E 编号，用空格分开，每行至多12个。支撑至少一个，与反例不可重复。保留少数观点和反例，区分不同批次，textRef 只复用原文。',
  '优先归纳为12条以内，最多 maxFindings 条。没有证据支持任何发现时，五行替换为单独一行「无发现」。',
  '收到 summaries 时合并重复发现，保留分歧。只有影响结论且需研究者裁决的冲突才列为未决，其他限制写入局限。',
  '最后每个待研究者裁决的问题单独写一行「未决：问题文字」，最多20条，每条最多600字，没有则写「未决：无」。最后一行必须单独写「报告结束」。',
].join('\n');

function invalid(lines){
  return Object.assign(new Error(lines?
    '本段两次回复均无法核验。已保留通过校验的进度，请切换模型后点「继续分析」。':
    '无法完整解析模型返回的报告格式。'),{
    code:'INVALID_AI_REPORT_RESULT',status:422,diagnostic:lines?'report-lines-invalid':'invalid-json',
  });
}

function parseLines(text){
  const rows=text.split(/\r?\n/u).map(s=>s.trim()).filter(Boolean);
  let i=0;
  const take=label=>{
    const row=rows[i++];
    if(!row?.startsWith(label+'：')&&!row?.startsWith(label+':'))throw invalid(true);
    const value=row.slice(label.length+1).trim();
    if(!value)throw invalid(true);
    return value;
  };
  const ids=value=>{
    const list=value.split(/[,，、]/u).flatMap(item=>item.trim().split(/\s+/u));
    if(list.some(id=>!/^E[1-9]\d*$/iu.test(id)))throw invalid(true);
    return list;
  };
  const overview=take('概述'),findings=[],unresolved=[];
  if(rows[i]==='无发现')i++;
  else {
    do {
      const title=take('发现'),interpretation=take('解释'),limitations=take('局限');
      const supportIds=ids(take('支撑')),counter=take('反例');
      findings.push({title,interpretation,limitations,supportIds,counterIds:counter==='无'?[]:ids(counter)});
    }while(rows[i]?.startsWith('发现'));
  }
  do {
    const question=take('未决');
    if(question==='无'){
      if(unresolved.length)throw invalid(true);
      break;
    }
    unresolved.push(question);
  }while(rows[i]?.startsWith('未决'));
  if(rows[i]!=='报告结束'||i!==rows.length-1)throw invalid(true);
  return {overview,findings,unresolved};
}

// Only normalize a complete object. Never invent missing braces, fields or IDs.
// Paired literal quotes are recoverable inside narrative values, never in ID lists.
function normalizeSyntax(text){
  if(!text.startsWith('{')||!text.endsWith('}'))throw invalid(false);
  let out='',quoted=false,prose=false;
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(!quoted){
      if(c==='['&&/"(?:supportIds|counterIds)"\s*[:：]\s*$/u.test(text.slice(Math.max(0,i-64),i))){
        const list=/^\[\s*(E[1-9]\d*(?:\s*[,，]\s*E[1-9]\d*){0,11})\s*\]/iu.exec(text.slice(i,i+256));
        if(list){
          out+=JSON.stringify(list[1].split(/[,，]/u).map(id=>id.trim()));
          i+=list[0].length-1;
          continue;
        }
      }
      if(c==='"'){
        prose=/"(?:overview|title|interpretation|limitations)"\s*[:：]\s*$/u.test(text.slice(Math.max(0,i-64),i));
        quoted=true;
      }
      out+=c==='：'?':':c==='，'?',':c;
      continue;
    }
    if(c==='\\'){out+=text.slice(i,i+2);i++;continue;}
    if(c==='"'){
      if(prose){
        // Don't cross structural punctuation or a second field looking for the pair.
        const pair=/^"([^"\\{}\[\]\r\n]{1,2000})"/u.exec(text.slice(i,i+2003));
        if(pair&&!/^[\s,，:：]/u.test(pair[1])&&!/^\s*[:：]/u.test(text.slice(i+pair[0].length,i+pair[0].length+64))){
          out+='\\"'+pair[1]+'\\"';
          i+=pair[0].length-1;
          continue;
        }
      }
      quoted=false;
    }
    out+=c;
  }
  return parseCleanJSON(out);
}

export function parseReportReply(text,{lines=false,annotate}={}){
  if(typeof text!=='string'||!text.trim())throw invalid(lines);
  const body=text.trim().replace(/^```(?:json|plaintext|text)?([\s\S]*)```$/iu,'$1').trim();
  if(lines&&/^概述[:：]/u.test(body)){
    const result=parseLines(body);
    annotate?.({check:'report-lines'});
    return result;
  }
  // Accept a complete JSON reply even when the model ignored the fallback prompt.
  let result;
  try{
    result=parseModelJSON(body,'INVALID_AI_REPORT_RESULT');
    if(typeof result!=='string')return result;
    // Some adapters encode a JSON object as one JSON string.
    result=JSON.parse(result);
  }catch{
    try{result=normalizeSyntax(body);}
    catch{throw invalid(lines);}
  }
  annotate?.({check:'report-json-normalized'});
  return result;
}
