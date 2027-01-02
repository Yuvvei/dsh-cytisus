import {verifiedSample} from './chat-evidence.mjs';

const maxReview=6;
const ordinal=/第\s*([零〇一二两三四五六七八九十百\d]+)\s*(?:项|条|点|个|则|(?=(?:研究)?发现))/gu;

function numberOf(value){
  if(/^\d+$/u.test(value))return Number(value);
  const digits='零一二三四五六七八九';
  const parts=/^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/u.exec(value);
  if(parts)return digits.indexOf(parts[1]||'一')*10+digits.indexOf(parts[2]||'零');
  return value.length===1?digits.indexOf(value.replace('两','二')):-1;
}

// Resolve explicit requests against the complete saved report before applying the review budget.
function selectFindings(all,{instruction,names,titles:bookTitles,explicitTitles}){
  const error='请核对报告中的发现序号或提供唯一的完整标题。';
  const text=instruction.normalize('NFKC');
  const numbers=[...new Set(Array.from(text.matchAll(ordinal),m=>numberOf(m[1])))];
  if(/第\s*[零〇一二两三四五六七八九十百\d]+\s*(?:至|到|[-~、,])/u.test(text))return {error:'请逐项指定序号，例如第7项和第12项。'};
  if(numbers.some(n=>n<1||n>all.length))return {error};
  // A quote in the question may be a concept under discussion, not a second selector.
  let titles=numbers.length?explicitTitles:[...names,...bookTitles];
  if(!titles.length&&!numbers.length){
    const target=instruction.match(/(?:报告|研究发现|综述结论)(?:中|里)?的?\s*(.*?)的(?:证据|反例|论证|依据|局限)/u)?.[1]?.trim();
    if(target&&!/^(?:全部|所有|各项|每项|各)?(?:研究)?发现$/u.test(target))titles=[target];
    else{
      // An unquoted title must end at a boundary. “论点1” cannot stand in for “论点12”.
      const candidates=all.map(item=>item.title).filter(title=>title&&instruction.includes(title));
      const ordered=candidates.sort((a,b)=>b.length-a.length);
      if(ordered.length){
        const titlePattern=new RegExp('(?:'+ordered.map(RegExp.escape).join('|')+')(?=[\\s，。、！？,!?的和与]|$)','gu');
        titles=instruction.match(titlePattern);
        if(!titles)return {error};
      }
    }
  }
  const selected=new Set(numbers);
  for(const title of titles){
    if(!title)return {error};
    const exact=all.flatMap((item,i)=>item.title===title?[i+1]:[]);
    const matches=exact.length?exact:all.flatMap((item,i)=>item.title.includes(title)?[i+1]:[]);
    const candidates=numbers.length?matches.filter(n=>numbers.includes(n)):matches;
    if(candidates.length!==1)return {error};
    selected.add(candidates[0]);
  }
  if(selected.size>maxReview)return {error:'一次最多核对 6 项发现，请分批指定。'};
  return {numbers:[...selected]};
}

// A targeted audit checks every registered anchor. An overview samples both sides
// of each finding and tells the reader which part of the report it covered.
export function reportContext(run,read,{query,numbers,overview=false}){
  if(run.stale)return {error:'研究资料或码本已变化，请先复核报告依据。'};
  const all=run.report?.findings??[];
  if(query){
    const selected=selectFindings(all,query);
    if(selected.error)return selected;
    numbers=selected.numbers;
  }
  const detailed=Boolean(numbers?.length);
  const indices=detailed?numbers:all.slice(0,overview?12:maxReview).map((_,i)=>i+1);
  if(indices.some(n=>!all[n-1]))return {error:'报告已变化，请重新核对序号和标题。'};
  const samples=[],counts=[];
  const seen=new Set();
  const findings=indices.map(number=>{
    const {title,interpretation,limitations,evidence=[],counterEvidence=[]}=all[number-1];
    const ids=[];
    const totals={};
    for(const [kind,anchors] of [['support',evidence],['counter',counterEvidence]]){
      let included=0;
      // Prefer another document for each overview slot when possible.
      const candidates=detailed?anchors:anchors.toSorted((a,b)=>Number(seen.has(a.documentId))-Number(seen.has(b.documentId)));
      for(const anchor of candidates){
        if(!anchor.sha256)continue;
        const item=verifiedSample(read,anchor,'R'+(samples.length+1));
        if(!item)continue;
        seen.add(item.documentId);
        ids.push(item.id);
        samples.push({...item,kind});
        included++;
        if(!detailed)break;
      }
      totals[kind]={included,registered:anchors.length};
    }
    const {support,counter}=totals;
    if(detailed)counts.push('第'+number+'项 · 支持 '+support.included+'/'+support.registered+'，'+
      (counter.registered?'反例 '+counter.included+'/'+counter.registered:'未登记反例，仍可能存在反例'));
    return {number,title,interpretation:interpretation?.slice(0,1200),limitations:limitations?.slice(0,500),ids,totals};
  });
  const label=detailed?counts.join('；'):indices.length+'/'+all.length+' 项发现抽样，每项最多一条支持和一条反例，共 '+samples.length+' 条';
  const coverage=label+' · 涉及 '+seen.size+' 份资料';
  return {findings,scope:'已保存报告 · '+coverage,samples,target:{type:'report',numbers,overview}};
}

export function taskEvidence(run,layer,read){
  const report=reportContext(run,read,{overview:true});
  if(report.samples?.length)return report;
  const samples=[];
  const codes=new Set(layer?.codes.map(code=>code.id));
  const seen=new Set();
  for(const coding of layer?.codings??[]){
    if(!codes.has(coding.codeId)||seen.has(coding.documentId))continue;
    const item=verifiedSample(read,coding,'C'+(samples.length+1));
    if(!item)continue;
    samples.push(item);
    seen.add(coding.documentId);
    if(samples.length===12)break;
  }
  if(samples.length)return {samples,scope:'正式编码抽样 · '+samples.length+' 份资料，每份一条'};
}

export function chatIntent(message,passage){
  const draftOnly=!passage&&/(?:拟稿|草拟|改写|润色|重写|起草|写一段)/u.test(message)&&
    /聊天|在这里|草稿|仅供参考|只给我|不(?:要|用)?保存/u.test(message);
  const together=/同时(?:提到|提及|出现|包含|含有|涉及|找到|有)|共同出现|共现/u.test(message);
  const paragraph=/同一?段落?|哪些段落|哪一段|哪几段/u.test(message);
  const sameDocument=together||/同一(?:份|篇|资料)/u.test(message);
  const mode=paragraph?'paragraph':sameDocument?'document':undefined;
  const finding=message.match(ordinal)!==null;
  const reviewReport=!passage&&!draftOnly&&(finding||/报告|研究发现|综述结论/u.test(message))&&
    /核对|审查|批判|论证|反例|过度推断|证据|漏洞|评估|是否成立|依据|替代解释/u.test(message)&&
    !/查找|检索|搜索/u.test(message);
  const search=!passage&&!draftOnly&&!reviewReport&&(together||/查找|搜索|检索|找出|提到|提及|出现|包含|含有|哪里|哪儿|谁说|查一查|找一找|[查找]「/u.test(message));
  const lookupOnly=search&&!/分析|解释|比较|对比|如何|为什么|判断|概括|总结|说明|含义|评价|态度|原因|反例/u.test(message)&&
    (together||!message.includes('是否'));
  return {draftOnly,search,lookupOnly,reviewReport,mode,together};
}

// A project scene alone is not a task association. Only follow a confirmed coding's pinned basis.
export function selectionScenes(state,layer,selection,read){
  const scenes=new Map((state.scenes??[]).map(scene=>[scene.id,scene]));
  const result=new Map();
  for(const {documentId,start,end,sceneBasis} of layer?.codings??[]){
    if(!sceneBasis||documentId!==selection.documentId||start>=selection.end||end<=selection.start)continue;
    const scene=scenes.get(sceneBasis.sceneId);
    if(scene?.status!=='confirmed'||scene.version!==sceneBasis.sceneVersion||result.has(scene.id))continue;
    if(scene.anchor.documentId!==documentId||!verifiedSample(read,scene.anchor))continue;
    const notes=[];
    for(const note of scene.notes){
      if(note.stale||!sceneBasis.noteIds.includes(note.id))continue;
      if(note.anchor?.documentId===documentId&&verifiedSample(read,note.anchor))notes.push(note.anchor.quote.slice(0,400));
      if(note.memoId&&state.memos?.some(m=>m.id===note.memoId&&m.body===note.memoText))notes.push(note.memoText.slice(0,400));
      if(notes.length===3)break;
    }
    result.set(scene.id,{title:scene.title,description:scene.description?.slice(0,500),notes});
    if(result.size===8)break;
  }
  return [...result.values()];
}

export function taskContext(run,layer,ids,documents,guideOperation){
  return {
    theoryFramework:guideOperation?undefined:run.protocol.theoryFramework,
    title:run.title,phase:run.stage,method:run.protocol.method,question:run.protocol.question,topic:run.protocol.topic,
    analysisUnit:run.protocol.analysisUnit,approach:run.protocol.approach,studyMode:run.protocol.studyMode,batchCount:run.sourceBatches?.length??1,
    sources:guideOperation?undefined:ids.map(id=>({name:documents.get(id)?.name??'已移除资料',available:documents.has(id)})),
    codebookApproved:run.codebookApproved,hasBatch:Boolean(run.autoCodingTaskId),
    ...(layer?{codeNames:layer.codes.slice(0,40).map(item=>item.name),codeCount:layer.codes.length,
      acceptedCodings:layer.codings.length,pendingSuggestions:layer.suggestions.filter(item=>item.status==='pending').length}:{}),
    reportFindings:guideOperation||run.stale?undefined:run.report?.findings?.slice(0,12).map(item=>item.title),
  };
}

export function codeComparison(layer,namedCodes,guidance,ids){
  const codes=layer?.codes??[];
  const allowed=new Set(ids);
  const counts=new Map();
  for(const coding of layer?.codings??[]){
    if(!allowed.has(coding.documentId))continue;
    const entry=counts.get(coding.codeId)??{references:0,documents:new Set()};
    entry.references++;
    entry.documents.add(coding.documentId);
    counts.set(coding.codeId,entry);
  }
  const compared=namedCodes.length>1?namedCodes:[...namedCodes,...codes.filter(code=>!namedCodes.includes(code))];
  return compared.slice(0,40).map(({id,name,parentId,description})=>{
    const rules=guidance.get(id), usage=counts.get(id);
    return {id,name,parentId,definition:(rules?.definition||description||'').slice(0,140),
      inclusion:rules?.inclusion?.slice(0,100),exclusion:rules?.exclusion?.slice(0,100),
      references:usage?.references??0,documents:usage?.documents.size??0};
  });
}

export function codingSamples(codebook,requestedIds,layer,read){
  const allowedCodes=new Set(codebook.map(code=>code.id));
  const requested=[...new Set(requestedIds)].filter(id=>allowedCodes.has(id)).slice(0,4);
  const samples=[];
  for(const codeId of requested){
    let count=0;
    for(const coding of layer?.codings??[]){
      if(coding.codeId!==codeId)continue;
      const item=verifiedSample(read,coding,'C'+(samples.length+1));
      if(!item)continue;
      samples.push({...item,codeId});
      if(++count===2)break;
    }
  }
  return samples;
}
