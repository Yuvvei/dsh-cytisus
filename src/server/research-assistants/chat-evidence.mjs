import {findMatches} from '../../analysis/index.mjs';
import {quotedText} from './chat-query.mjs';
import {literatureBodyEnd} from './literature-body.mjs';

const maxHits=1000;
const maxWindows=12;

export function taskReader(domain,documents,ids,assistant){
  const allowed=new Set(ids);
  const opened=new Map();
  return id=>{
    if(!allowed.has(id)||!documents.has(id))return null;
    if(!opened.has(id)){
      const doc=domain.getDocument(id);
      if(doc.sha256!==documents.get(id).sha256)return null;
      const end=assistant==='literature'?literatureBodyEnd(doc.text):doc.text.length;
      opened.set(id,end===doc.text.length?doc:{...doc,text:doc.text.slice(0,end)});
    }
    return opened.get(id);
  };
}

export function sample(doc,start,end,id){
  return {id,documentId:doc.id,sha256:doc.sha256,name:doc.name,start,end,text:doc.text.slice(start,end)};
}

export function verifiedSample(read,anchor,id){
  const doc=read(anchor.documentId);
  const {start,end,sha256}=anchor;
  const quote=anchor.quote??anchor.text;
  if(!doc||(sha256!==undefined&&sha256!==doc.sha256)||!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||
    start<0||start>=end||end>doc.text.length||doc.text.slice(start,end)!==quote||!quote.isWellFormed())return null;
  return sample(doc,start,end,id);
}

export function cite(item,quote=item.text,offset=0){
  return {documentId:item.documentId,sha256:item.sha256,name:item.name,quote,
    start:item.start+offset,end:item.start+offset+quote.length};
}

// A speaker's words must occur verbatim in a single citation. A named
// proposition in the question may be discussed, but is labelled as such.
function checkedProse(message,citations,question){
  const label=/(?:概括|转述|改写|概念|术语|码名|编码|主题|归入?|单列)(?:为|是)?\s*[：:]?\s*$/u;
  const proposition=/^\s*(?:这[个一]?|的)?(?:论断|结论|命题|假设|判断|概念|说法|主张|观点|提法|推断|解释|标签|表述)/u;
  let result='',cursor=0;
  for(const {0:raw,index} of message.matchAll(quotedText)){
    const text=raw.slice(1,-1);
    if(!text.trim())return;
    if(citations.some(item=>item.quote.includes(text)))continue;
    const before=message.slice(0,index).split(/[。！？\n]/u).at(-1);
    if(label.test(before))continue;
    const after=message.slice(index+raw.length);
    if(!question.includes(text)||!proposition.test(after)||/说|原[文话]|称|表示|指出|写道|提到|提及|声称|陈述|引述|引语|回答|[：:]\s*$/u.test(before))return;
    result+=message.slice(cursor,index)+'（问题用语）'+text;
    cursor=index+raw.length;
  }
  return result+message.slice(cursor);
}

export function wholeSource(item,selection){
  return item===selection||item.text.length<=1200||item.kind==='support'||item.kind==='counter';
}

// Treat legacy replies as a single claim. Never attach the citations from a
// successful claim to another one, even when they reference the same document.
export function verifyClaim(claim,sources,selection,question){
  if(typeof claim?.text!=='string'||!claim.text.trim())return {error:'缺少判断文字'};
  if(!Array.isArray(claim.citations)||!claim.citations.length||claim.citations.length>12)return {error:'每个判断需附 1 至 12 条引文'};
  const citations=[];
  for(const reference of claim.citations){
    const ref=typeof reference==='string'?{id:reference}:reference;
    const item=sources.find(source=>source.id===ref?.id);
    if(!item)return {error:'引用了本轮没有提供的编号'};
    const {quote,translation}=ref;
    let citation;
    if(quote===undefined&&wholeSource(item,selection)){
      citation=cite(item);
    }else{
      if(typeof quote!=='string'||!quote.trim()||quote.length>1200||!quote.isWellFormed())return {error:item.id+' 需要连续原文，最多 1200 字'};
      const offset=item.text.indexOf(quote);
      if(offset<0)return {error:item.id+' 的引文字词与原文不一致'};
      if(item.text.indexOf(quote,offset+1)!==-1)return {error:item.id+' 的引文有多处重复，请补足前后文'};
      citation=cite(item,quote,offset);
    }
    if(translation!==undefined){
      if(typeof translation!=='string'||!translation.trim()||translation.length>1200)return {error:'参考译文格式不正确'};
      citation.translation=translation.trim();
    }
    citations.push(citation);
  }
  const text=checkedProse(claim.text,citations,question);
  if(!text)return {error:'正文引号中的话未逐字出现在所引原文里，请改用不带引号的概括'};
  return {text:text.trim(),citations};
}

// Match within eligible units only. Paragraph boundaries follow the extracted text,
// including CRLF and Unicode line separators. Offsets always refer to the whole document.
function* searchUnits(doc,terms,mode){
  if(mode==='paragraph'){
    for(const {0:text,index} of doc.text.matchAll(/[^\r\n\u2028\u2029]+/gu)){
      if(terms.every(term=>text.includes(term)))yield {text,index};
    }
  }else if(mode!=='document'||terms.every(term=>doc.text.includes(term))){
    yield {text:doc.text,index:0};
  }
}

export function searchTask(scope,read,terms,withContext,mode){
  if(terms.length>12||terms.some(term=>term.length>200))return {error:'一次最多检索 12 个原词，每个不超过 200 字。'};
  const sources=scope.ids.map(read);
  if(!sources.length||sources.some(doc=>!doc?.text.trim()))return {error:'资料缺失或没有可读正文，请核对纳入范围。'};
  const groups=terms.map(term=>({term,hits:[]}));
  const windows=new Map(),matched=new Set();
  let budget=maxHits,units=0;
  for(const doc of sources){
    for(const unit of searchUnits(doc,terms,mode)){
      units++;
      const limit=unit.index+unit.text.length;
      for(const {term,hits} of groups){
        let matches;
        try{matches=findMatches(unit,term,true,budget);}
        catch(error){
          if(error.code==='ANALYSIS_LIMIT')return {error:'原词命中超过 1,000 处，请缩小资料范围或使用更具体的原词。'};
          throw error;
        }
        budget-=matches.length;
        for(const match of matches){
          const start=unit.index+match.start,end=unit.index+match.end;
          matched.add(doc);
          hits.push({documentId:doc.id,sha256:doc.sha256,name:doc.name,start,end,quote:term,
            preview:doc.text.slice(Math.max(unit.index,start-26),Math.min(limit,end+30)).toWellFormed()});
          if(!withContext)continue;
          if(!windows.has(doc))windows.set(doc,[]);
          windows.get(doc).push({start:Math.max(unit.index,start-240),end:Math.min(limit,end+320)});
        }
      }
    }
  }
  const hits=groups.flatMap(group=>group.hits);
  const counts=groups.map(({term,hits})=>'「'+term+'」'+hits.length+' 处');
  const rule=mode==='paragraph'?'同一段落':mode==='document'?'同一份资料':'';
  const coverage=[scope.named?'点名资料':'本任务',sources.length+' 份',rule,counts.join('，')].filter(Boolean).join(' · ');
  if(!hits.length){
    const reason=rule?'没有在'+rule+'中同时找到这些原词。':'没有找到这些原词。';
    return {error:reason+'不能据此排除相近表述。',coverage};
  }
  const names=[...matched].slice(0,6).map(doc=>doc.name).join('、')+(matched.size>6?'等':'');
  const summary=rule?matched.size+' 份资料'+(mode==='paragraph'?'的 '+units+' 个段落':'')+'同时包含全部原词（'+names+'）。':'';
  return {hits,coverage,summary,...(withContext?contextWindows(windows):{})};
}

function contextWindows(windows){
  // Keep individual hits for navigation. Only merge nearby context for the model.
  const samples=[];
  let total=0;
  for(const [doc,ranges] of windows){
    let last;
    for(const range of ranges.sort((a,b)=>a.start-b.start)){
      if(last&&range.start<=last.end&&range.end-last.start<=1600){
        last.end=Math.max(last.end,range.end);
        continue;
      }
      last=range;
      total++;
      if(total<=maxWindows)samples.push({doc,range});
    }
  }
  return {total,samples:samples.map(({doc,range},i)=>{
    const {start,end}=range;
    return sample(doc,start+Number(/[\uDC00-\uDFFF]/u.test(doc.text[start])),
      end-Number(/[\uD800-\uDBFF]/u.test(doc.text[end-1])),'S'+(i+1));
  })};
}
