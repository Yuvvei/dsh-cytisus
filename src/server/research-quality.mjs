import {materialMode} from './auto-coding-scope.mjs';
import {literatureBodyEnd} from './research-assistants/literature-body.mjs';

const normalize=text=>text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu,'');
const contrast=/(?:不应|反对|但[是却]|然而|并非|相反|例外|不同意|\b(?:but|however|except|disagree)\b)/iu;
function grams(text){
  const chars=Array.from(normalize(text.slice(0,300)));
  return new Set(chars.slice(1).map((c,i)=>chars[i]+c));
}
function similar(a,b){
  if(Math.min(a.size,b.size)<5)return false;
  let shared=0;
  for(const gram of a)if(b.has(gram))shared++;
  return 2*shared>=0.8*(a.size+b.size);
}

// These are review leads, never additional report evidence or scores of agreement.
export async function researchQuality({run,state,domain,autoCoding}){
  const scope=new Set(run.protocol.sourceIds);
  const docs=new Map(state.documents.filter(d=>scope.has(d.id)).map(d=>[d.id,d]));
  const codes=new Map(state.codes.map(code=>[code.id,code]));
  const byDocument=new Map([...scope].map(id=>[id,[]]));
  for(const item of state.codings)if(codes.has(item.codeId))byDocument.get(item.documentId)?.push(item);
  const failed=new Set(),missing=new Set(),unfinished=new Set(),coded=new Set();
  const groups=new Map();
  function flag(kind,title,detail,anchors=[]){
    const key=JSON.stringify([kind,title]);
    if(!groups.has(key))groups.set(key,{kind,title,detail,anchors:[],seen:new Set()});
    const group=groups.get(key);
    for(const anchor of anchors){
      const id=anchor.documentId+':'+anchor.start+':'+anchor.end;
      if(group.seen.has(id))continue;
      group.seen.add(id);
      if(group.anchors.length<4)group.anchors.push(anchor);
    }
  }
  const batches=run.sourceBatches??[{sourceIds:[...scope]}];
  const spans=new Map(),batchOf=new Map();
  let retryable=false;
  for(const [i,batch] of batches.entries()){
    const current=i===batches.length-1;
    const taskId=current?run.autoCodingTaskId:batch.id;
    const ids=batch.sourceIds.filter(id=>scope.has(id));
    for(const id of ids)batchOf.set(id,i);
    if(!taskId){
      for(const id of ids)unfinished.add(id);
      continue;
    }
    let progress;
    try {progress=await autoCoding.readProgress(taskId);}
    catch(error){
      if(!['INVALID_AUTO_CODING_CHECKPOINT','ENOENT'].includes(error.code)&&!['SyntaxError','ZodError'].includes(error.name))throw error;
    }
    const basis=progress?.basis;
    if(!basis||basis.researchRunId!==run.id||basis.reviewId!==state.codebookReview?.id){
      for(const id of ids)missing.add(id);
      continue;
    }
    const hashes=new Map(basis.sources.map(d=>[d.id,d.sha256]));
    const valid=new Set(ids.filter(id=>docs.has(id)&&hashes.get(id)===docs.get(id).sha256));
    for(const id of ids)if(!valid.has(id))missing.add(id);
    const windows=new Map(basis.windows.filter(w=>valid.has(w.documentId)).map(w=>[w.id,w]));
    const rejected=new Set(progress.reviewWindows.map(w=>w.id));
    for(const id of progress.skippedWindowIds){
      if(windows.has(id))failed.add(windows.get(id).documentId);
    }
    for(const id of [...progress.pendingWindowIds,...progress.unresolvedWindowIds]){
      if(windows.has(id))unfinished.add(windows.get(id).documentId);
    }
    for(const item of progress.emptyWindows){
      const window=windows.get(item.id);
      if(!window)continue;
      if(rejected.has(item.id)||item.noCandidateType==='model-failure'){
        failed.add(window.documentId);
        if(current&&materialMode(basis.splitMode))retryable=true;
      }else if(item.noCandidateType==='codebook-gap'){
        flag('码本缺口',docs.get(window.documentId).name,item.noCandidateReason);
      }
    }
    for(const item of progress.discussion){
      const w=windows.get(item.id);
      if(!w||item.start<w.start||item.end>w.end||item.start>=item.end||item.end-item.start>500)continue;
      if(!spans.has(w.documentId))spans.set(w.documentId,[]);
      spans.get(w.documentId).push(item);
    }
  }
  const byCode=new Map(),phrases=new Map(),noEvidence=[];
  const literature=run.protocol.assistant==='literature';
  for(const [documentId,items] of byDocument){
    const meta=docs.get(documentId);
    if(!meta){missing.add(documentId);continue;}
    const {text,sha256}=domain.getDocument(documentId);
    if(sha256!==meta.sha256)throw Object.assign(new Error('资料已变化，请刷新。'),{code:'REVISION_CONFLICT',status:409});
    const limit=literature?literatureBodyEnd(text):text.length;
    function anchor(start,end){
      if(start<0||end<=start||end>limit)return null;
      const quote=text.slice(start,end);
      return quote.isWellFormed()?{documentId,start,end,sha256,quote}:null;
    }
    for(const {start,end,reason} of spans.get(documentId)??[]){
      const ref=anchor(start,end);
      if(ref)flag('待讨论',reason,'请比较这些片段，判断是否需要修订码本。',[ref]);
    }
    for(const item of items){
      const ref=anchor(item.start,item.end);
      if(!ref||ref.quote!==item.text){
        flag('引文异常',meta.name,'有引文超出分析范围或与原文不一致，请复核。');
        continue;
      }
      coded.add(documentId);
      if(!byCode.has(item.codeId))byCode.set(item.codeId,{docs:new Set(),batches:new Set(),examples:[]});
      const group=byCode.get(item.codeId);
      group.docs.add(documentId);
      group.batches.add(batchOf.get(documentId));
      if(ref.quote.length>1500)continue;
      const name=codes.get(item.codeId).name;
      if(contrast.test(ref.quote))flag('反例线索',name,'引文含否定或转折。请核对它支持还是限制当前解释。',[ref]);
      if(group.examples.length<8)group.examples.push(ref);
      else if(!group.examples.some(a=>batchOf.get(a.documentId)===batchOf.get(documentId)))group.examples[7]=ref;
      const key=normalize(ref.quote);
      if(key.length<8)continue;
      const previous=phrases.get(key);
      if(previous&&previous.codeId!==item.codeId){
        flag('相似表述',codes.get(previous.codeId).name+' / '+name,'相同表述采用了不同编码，请核对语境是否允许多重编码。',[previous.ref,ref]);
      }else if(!previous)phrases.set(key,{codeId:item.codeId,ref});
    }
    if(!coded.has(documentId)&&!failed.has(documentId)&&!missing.has(documentId)&&!unfinished.has(documentId))noEvidence.push(meta.name);
  }
  function summarize(kind,ids,detail){
    if(ids.size)flag(kind,ids.size+' 份资料',detail+' '+[...ids].slice(0,8).map(id=>docs.get(id)?.name??'已移除资料').join('、')+(ids.size>8?'等':''));
  }
  summarize('校验失败',failed,'部分资料因模型调用或引文校验失败被跳过，请补跑或人工复核。');
  summarize('记录缺失',missing,'本机记录缺失或版本不符，无法确认处理情况。');
  summarize('尚未完成',unfinished,'请在编码进度中核对。');
  if(noEvidence.length)flag('未形成引文',noEvidence.length+' 份资料','请区分内容无关、尚未采纳与可能漏编。'+noEvidence.slice(0,8).join('、'));
  const rules=state.codebookReview?.items??[];
  const definitions=rules.map(item=>grams(item.definition??''));
  for(const [i,item] of rules.entries()){
    for(let j=0;j<i;j++)if(similar(definitions[i],definitions[j])){
      flag('定义相近',rules[j].name+' / '+item.name,'请核对纳入和排除条件，确认两个编码的适用边界。');
      break;
    }
  }
  for(const [id,{docs:covered,batches:used,examples}] of byCode){
    const name=codes.get(id).name;
    if(used.size===1&&batches.length>1&&covered.size>=2){
      flag('批次分布',name,'仅在第 '+([...used][0]+1)+' 批形成引文。请区分样本差异与判断尺度变化。',examples.slice(0,2));
    }
    const first=examples[0];
    if(!first)continue;
    const baseline=grams(first.quote);
    const other=examples.find(ref=>ref.documentId!==first.documentId&&ref.quote.length>=10&&baseline.size>=8&&
      ![...grams(ref.quote)].some(g=>baseline.has(g)));
    if(other)flag('同码对照',name,'不同资料的引文用词差异较大，请对照定义核查含义。',[first,other]);
  }
  // Bound response size even for hundreds of long interviews. Prioritize failures
  // and incomplete scope over heuristic comparisons. Keep quotes intact.
  const priority=['校验失败','记录缺失','尚未完成','引文异常','未形成引文','码本缺口','待讨论'];
  const rank=group=>priority.includes(group.kind)?priority.indexOf(group.kind):priority.length;
  const ordered=[...groups.values()].sort((a,b)=>rank(a)-rank(b));
  const issues=[];
  let remaining=768*1024;
  for(const {seen,...issue} of ordered){
    if(seen.size>4)issue.detail+=' 共 '+seen.size+' 处，展示前 4 处。';
    remaining-=Buffer.byteLength(JSON.stringify(issue));
    if(remaining<0||issues.length>=200){
      issues.push({kind:'查看范围',title:'另有 '+(ordered.length-issues.length)+' 项提示未展开',
        detail:'请分批核对待讨论片段和编码记录。',anchors:[]});
      break;
    }
    issues.push(issue);
  }
  return {total:scope.size,coded:coded.size,failed:failed.size,missing:missing.size,retryable,issues};
}
