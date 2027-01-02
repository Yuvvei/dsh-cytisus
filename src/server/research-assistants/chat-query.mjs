// Keep quoted data out of the scope grammar without shifting UTF-16 offsets.
export const quotedText=/「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’|"[^"]*"|(?<![a-zA-Z0-9])'[^']*'(?![a-zA-Z0-9])/gu;
const literal=new RegExp('《[^》]*》|'+quotedText.source,'gu');
const mask=text=>text.replace(literal,s=>s[0]+'·'.repeat(s.length-2)+s.at(-1));
// “在…里查找”, “只查…里的” and a stand-alone scope clause can occur
// before or after the question. More specific forms win at the same position.
const scopeForms=[
  /[仅只]?(?:在|从)\s*([^，,。！？；;\n]+?)[中里内]面?(?=\s*(?:查|找|搜|检索|看|分析|比较|核对|提取|是否|同时|[，,。！？；;\n]|$))/dgu,
  /[仅只](?:查找?|检索|搜索)\s*([^，,。！？；;\n]+?)(?:[中里内]面?的?|的)(?=\s*[「『“‘"'])/dgu,
  /(?:[仅只]限于?|(?<!不)限于|[仅只]在(?!聊天|这里)|(?:资料)?范围[：:])\s*([^，,。！？；;\n]*?)(?=\s*(?:[中里内]?(?:查找|搜索|检索|分析|核对)|[，,。！？；;\n]|$))/dgu,
];
const general=/^(?:(?:本|当前|这个)?(?:研究)?任务(?:的全部资料)?|(?:(?:全部|所有|本次|当前|本任务|这些)(?:已?纳入的?)?|已?纳入的?)(?:研究)?(?:资料|材料|访谈|文献|原文))$/u;

export function parseQuery(message){
  const targets=[];
  let taskScope=false;
  let body='',cursor=0;
  const masked=mask(message);
  const matches=scopeForms.flatMap(form=>Array.from(masked.matchAll(form))).sort((a,b)=>a.index-b.index);
  for(const match of matches){
    if(match.index<cursor)continue;
    const [start,end]=match.indices[1];
    let target=message.slice(start,end).trim();
    const wrapped=/[（(]/u.test(message[match.index-1])&&/[）)]$/u.test(target);
    if(wrapped)target=target.slice(0,-1).trim();
    if(/^[仅只]?在/u.test(match[0])&&/^(?:聊天|这里|[0-9一二三四五六七八九十百千两]+\s*个?字以)$/u.test(target))continue;
    if(/^同一?(?:段落?|[份篇]?资料|篇文献)$/u.test(target))continue;
    if(general.test(target))taskScope=true;
    else targets.push(target);
    body+=message.slice(cursor,match.index-Number(wrapped))+(/^[仅只](?:查|检索|搜索)/u.test(match[0])?'查找':'');
    cursor=match.index+match[0].length;
  }
  body=(body+message.slice(cursor)).replace(/^[，,\s]+|[，,\s]+$/gu,'');
  const titles=[],parts=[],explicitTitles=[];
  const instruction=body.replace(literal,(s,index)=>{
    if(/(?:标题|题目|名为|题为)(?:为|是|叫)?\s*[：:]?\s*$|第\s*[零〇一二两三四五六七八九十百\d]+\s*(?:项|条|点|个|则)(?:研究)?(?:发现)?\s*$/u.test(body.slice(0,index))){
      explicitTitles.push(s.slice(1,-1).trim());
    }
    if(s.startsWith('《')){titles.push(s.slice(1,-1));return '';}
    parts.push(s.slice(1,-1));
    return '「」';
  });
  const list=instruction.match(/^(?:查找|检索|搜索)[：:]\s*([^「]+)$/u);
  const terms=list?list[1].split(/[、，,]/u):parts;
  const names=[...new Set(terms.map(term=>term.trim()).filter(Boolean))];
  return {names,targets,titles,explicitTitles,taskScope,instruction:list?'检索':instruction};
}

function splitLabels(text){
  const labels=[];
  let cursor=0;
  for(const {index} of mask(text).matchAll(/[、和与及]/gu)){
    labels.push(text.slice(cursor,index).trim());
    cursor=index+1;
  }
  return [...labels,text.slice(cursor).trim()];
}

export function resolveScope(query,documents,selectedIds,reviewReport){
  if(!query)return {ids:selectedIds,named:false};
  const error='请核对资料是否已纳入当前任务，并指定唯一的资料名称。';
  const included=new Set(selectedIds);
  const docs=[...documents.values()];
  const byLabel=label=>docs.filter(doc=>doc.name===label||doc.name?.replace(/\.(?:txt|md|markdown|docx|pdf|csv|json)$/iu,'')===label);
  const groups=query.targets.map(target=>byLabel(target).length?[target]:splitLabels(target));
  const names=docs.filter(doc=>doc.name&&query.instruction.includes(doc.name)).map(doc=>doc.name);
  // A report review uses standalone book brackets for findings. Explicit document
  // clauses (e.g. 仅限《…》) are always resolved above, including during report review.
  if(reviewReport&&query.titles.some(title=>byLabel(title).length)){
    return {error:'请用“仅限《文件名》”限定资料，用「完整标题」指定报告中的研究发现。'};
  }
  const titles=reviewReport?[]:query.titles;
  if(titles.length||names.length)groups.push([...titles,...names]);
  let scope;
  for(const group of groups){
    const ids=new Set();
    for(const label of group){
      const quoted=label.match(literal)?.[0]===label;
      const found=byLabel(quoted?label.slice(1,-1).trim():label);
      if(!label||found.length!==1||!included.has(found[0].id))return {error};
      ids.add(found[0].id);
    }
    if(scope&&(scope.size!==ids.size||[...scope].some(id=>!ids.has(id))))return {error};
    scope=ids;
  }
  return {ids:scope?[...scope]:selectedIds,named:Boolean(scope)};
}
