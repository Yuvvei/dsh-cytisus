// Only transform unambiguous representations. Never infer a quote, kind or parent.
const object=v=>v&&typeof v==='object'&&!Array.isArray(v);
const prose=v=>Array.isArray(v)&&v.length&&v.every(x=>typeof x==='string')?v.join('\n'):v;
export function normalizeDraft(raw){
  if(!object(raw))return raw;
  const items=Array.isArray(raw.items)?raw.items.map(row=>{
    if(!object(row))return row;
    const item={...row};
    for(const name of ['definition','inclusion','exclusion'])item[name]=prose(item[name]);
    if(item.parentKey==='')item.parentKey=null;
    if(object(item.examples))item.examples=[item.examples];
    if(Array.isArray(item.examples))item.examples=item.examples.map(e=>{
      if(!object(e))return e;
      const ref={...e};
      if(ref.start===null)delete ref.start;
      if(typeof ref.start==='string'&&/^\d{1,9}$/.test(ref.start))ref.start=Number(ref.start);
      return ref;
    });
    return item;
  }):raw.items;
  let gaps=raw.gaps??[];
  if(typeof gaps==='string')gaps=gaps.trim()?[gaps]:[];
  if(Array.isArray(gaps)&&gaps.every(g=>typeof g==='string'&&g.trim())){
    gaps=[...new Set(gaps.map(g=>g.trim()))];
    if(gaps.length>12){
      const combined=[];
      for(const gap of gaps){
        const i=combined.length-1;
        if(i>=0&&combined[i].length+gap.length+1<=500)combined[i]+='\n'+gap;
        else combined.push(gap);
      }
      gaps=combined;
    }
  }
  return {...raw,items,gaps};
}

export function draftError(data,issues){
  const issue=issues[0],field=issue.path.join('.')||'codebook';
  const value=issue.path.reduce((v,k)=>v?.[k],data);
  const limit=issue.maximum??issue.minimum;
  const reason=issue.code==='too_big'?'最多 '+limit:issue.code==='too_small'?'至少 '+limit:
    issue.expected?'需要 '+issue.expected:'请核对字段与允许值';
  const error=Object.assign(new Error('码本字段 '+field+' 不合规，'+reason+'。'),{
    code:'INVALID_AUTO_CODEBOOK_DRAFT',status:422,diagnostic:'codebook-schema',field,
    ...(limit!==undefined?{actualCount:value?.length,limit}:{})
  });
  // Keep original rows in memory only. No model data in serialized errors or receipts.
  if(Array.isArray(data?.items)&&data.items.every(r=>typeof r?.key==='string'&&r.key.trim())&&
     new Set(data.items.map(r=>r.key)).size===data.items.length&&
     issues.every(({path:[root,i,k]})=>root==='items'&&Number.isInteger(i)&&k&&k!=='key')){
    const edits=new Map();
    for(const {path:[,i,k]} of issues){
      if(!edits.has(i))edits.set(i,new Set());
      edits.get(i).add(k);
    }
    Object.defineProperty(error,'patch',{value:{data,edits}});
  }
  return error;
}

export function patchRequest(input,error){
  const {data,edits}=error.patch;
  const repairItems=[...edits].map(([i,fields])=>({item:data.items[i],fields:[...fields]}));
  const request={question:input.question,method:input.method,analysisUnit:input.analysisUnit,
    hierarchy:data.items.map(({key,parentKey,name})=>({key,parentKey,name})),
    repair:error.message,repairKeys:repairItems.map(x=>x.item.key),repairItems};
  if(repairItems.some(x=>x.fields.includes('examples')))request.samples=input.samples;
  return request;
}
export function applyPatch({data,edits},raw){
  const rows=normalizeDraft(raw)?.items;
  const items=data.items.slice();
  if(!Array.isArray(rows)||rows.length!==edits.size)throw draftError(data,[{path:['items']}]);
  let j=0;
  for(const [i,fields] of edits){
    const replacement=rows[j++];
    if(replacement?.key!==items[i].key)throw draftError(data,[{path:['items',i,'key']}]);
    items[i]={...items[i]};
    for(const k of fields)items[i][k]=replacement[k];
  }
  return {...data,items};
}
