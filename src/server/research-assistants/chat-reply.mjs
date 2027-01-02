import {cite,verifyClaim,wholeSource} from './chat-evidence.mjs';

// Keep finding IDs local to the material actually sent. Oversized anchors
// split on UTF-16 boundaries without changing the original document offsets.
function* reportParts(samples){
  for(const item of samples){
    if(item.text.length<=8000){yield item;continue;}
    let at=0;
    while(at<item.text.length){
      let end=Math.min(at+8000,item.text.length);
      if(/[\uD800-\uDBFF]/u.test(item.text[end-1]))end--;
      yield {...item,id:item.id+'.'+at,start:item.start+at,end:item.start+end,text:item.text.slice(at,end)};
      at=end;
    }
  }
}

function batches(corpus){
  if(!corpus.findings)return [corpus.samples];
  const groups=[[]];
  let bytes=0;
  for(const item of reportParts(corpus.samples)){
    const size=Buffer.byteLength(JSON.stringify(item))+32;
    if(bytes+size>64*1024){groups.push([]);bytes=0;}
    groups.at(-1).push(item);
    bytes+=size;
  }
  return groups;
}

function batchPayload(payload,corpus,samples,index,total){
  const currentTask={...payload.currentTask};
  if(corpus.findings){
    currentTask.findings=corpus.findings.map(f=>({...f,
      ids:samples.filter(s=>f.ids.includes(s.id.split('.')[0])).map(s=>s.id),
    })).filter(f=>total===1||f.ids.length);
    currentTask.reportFindings=currentTask.findings.map(f=>f.title);
  }
  const sources=samples.map(item=>{
    const {id,name,start,end,text,kind,codeId}=item;
    return {id,name,start,end,text,kind,codeId,whole:wholeSource(item,payload.selection)};
  });
  const notes=corpus.materialNotes?.map(note=>({...note,name:samples.find(s=>note.sampleIds.includes(s.id))?.name}))??[];
  const batch=total>1?{number:index+1,total}:undefined;
  return {...payload,currentTask,materials:{scope:corpus.scope,sources,notes,batch}};
}

async function checked(explain,input,samples){
  let result;
  try{result=await explain(input);}
  catch(error){
    if(error.code!=='INVALID_RESEARCH_ASSISTANT_RESPONSE')throw error;
    return {claims:[],error:'请按约定输出完整的 JSON 对象'};
  }
  const claims=result?.claims??[{text:result?.message,citations:result?.citations}];
  if(!Array.isArray(claims)||!claims.length)return {claims:[],error:'请给出带有证据的判断'};
  const verified=[];
  let remaining=12,error;
  for(const claim of claims){
    const checked=verifyClaim(claim,samples,input.selection,input.message);
    if(checked.error){error??=checked.error;continue;}
    if(checked.citations.length>remaining){error??='引文总数超过 12 条';continue;}
    remaining-=checked.citations.length;
    verified.push(checked);
  }
  return {claims:verified,error};
}

async function reviewBatch(explain,input,samples,onProgress){
  const first=await checked(explain,input,samples);
  if(!first.error)return first;
  onProgress?.({label:'正在重新核对引文'});
  const retry=await checked(explain,{...input,citationRepair:first.error,selectionCitationRepair:Boolean(input.selection)},samples);
  if(!retry.error)return retry;
  return retry.claims.length>=first.claims.length?retry:first;
}

// When no model claim survives, describe only facts the application can
// establish from the registered anchors. Do not invent an interpretation.
function evidenceOnly(input,samples,citations){
  const findings=input.currentTask.findings;
  if(!findings?.length){
    citations.push(...samples.slice(0,12).map(item=>cite(item)));
    return '本批不作判断，可先核对下方 '+Math.min(samples.length,12)+' 处原文。';
  }
  const details=[];
  for(const finding of findings){
    const refs=samples.filter(item=>finding.ids.includes(item.id));
    if(!refs.length)continue;
    const counts=['support','counter'].map(kind=>{
      const group=refs.filter(item=>item.kind===kind);
      const label=kind==='counter'?'反例':'支持';
      if(!group.length)return label+'在本批无可核对片段';
      return label+'见〔'+group.map(item=>citations.push(cite(item))).join('、')+'〕';
    });
    details.push('第'+finding.number+'项 · '+finding.title+'\n'+counts.join('，'));
  }
  return ['可直接核对的是下列登记片段。标题来自报告，属于待检验的解释。',...details,
    '仅凭这些登记情况无法排除其他解释。还需核对说话人、上下文和未被选入报告的相反材料。'].join('\n');
}

export async function answerWithEvidence(payload,corpus,explain,onProgress){
  const groups=batches(corpus);
  const coverage=corpus.scope+(groups.length>1?' · 分 '+groups.length+' 批核对':'');
  const messages=[],citations=[];
  let answered=false;
  for(const [index,samples] of groups.entries()){
    const heading=groups.length>1?'第 '+(index+1)+'/'+groups.length+' 批':'';
    onProgress?.({label:heading+'正在综合证据'});
    const input=batchPayload(payload,corpus,samples,index,groups.length);
    const {claims,error}=await reviewBatch(explain,input,samples,onProgress);
    if(heading)messages.push(heading);
    for(const claim of claims){
      answered=true;
      const refs=claim.citations.map(c=>citations.push(c));
      messages.push(claim.text+(claims.length>1||groups.length>1?'〔'+refs.join('、')+'〕':''));
    }
    if(error){
      const reason='重试后仍有引文未能核实（'+error+'）。';
      if(claims.length)messages.push(reason+'已略去对应判断。');
      else if(payload.selection){
        messages.push('已找到你选中的原文，但助手'+reason+'这次没有生成编码建议。');
        citations.push(cite(payload.selection));
      }else if(corpus.hits)messages.push(reason+'以下仅展示原词命中。');
      else messages.push(reason+evidenceOnly(input,samples,citations));
    }
  }
  const hits=corpus.hits;
  return {answered,message:messages.join('\n\n'),coverage,citations:citations.length?citations:hits,hits:citations.length?hits:undefined};
}
