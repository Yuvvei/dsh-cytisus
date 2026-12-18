const RETURN_KEY='cytisus.auto-codebook.return.v1';

export const AUTO_CODEBOOK_METHODS={
  'content-analysis':'内容分析',
  'framework':'框架法',
  'thematic-reflexive':'反思性主题分析',
};

export const AUTO_CODEBOOK_STAGE_LABELS={
  missing:'尚未生成码本',
  running:'正在生成草案',
  draft:'草案可编辑',
  pending:'等待人工批准',
  approved:'码本已批准',
  rejected:'草案已退回',
  stale:'草案已过期',
  reconcile:'上次请求待对账',
  'scope-blocked':'需使用独立项目',
  legacy:'当前构建未提供应用内起草',
};

export function methodLabel(method) {
  return AUTO_CODEBOOK_METHODS[method]||method||'研究方法';
}

export function codingNoun(method) {
  return method==='thematic-reflexive'?'暂定工作编码':'编码';
}

export function nextRequestId() {
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  } catch {}
  return `cb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2,10)}`;
}

export function unwrapBody(body) {
  return body&&typeof body==='object'&&Object.prototype.hasOwnProperty.call(body,'result')?body.result:body;
}

export function isLegacyError(error) {
  return error?.status===404||error?.code==='NOT_FOUND'||error?.code==='AUTO_CODEBOOK_UNAVAILABLE'||error?.code==='AUTO_CODEBOOK_ENDPOINT_MISSING';
}

export function createAutoCodebookClient({request,runId}) {
  if (typeof request!=='function') throw new TypeError('request 必须是函数');
  if (!runId) throw new TypeError('runId 不能为空');
  const base=`/api/research-runs/${encodeURIComponent(runId)}/auto-codebook`;
  const post=async(path,body,signal,onProgress)=>{
    const response=await request(path,{method:'POST',body:JSON.stringify(body),signal,onProgress});
    return unwrapBody(response);
  };
  return {
    async load(signal) {
      return unwrapBody(await request(base,{...(signal?{signal}:{})}));
    },
    async preview({expectedRevision,targetDepth,adaptiveDepth,signal}) {
      return post(base+'/preview',{expectedRevision,...(targetDepth?{targetDepth}:{}),...(adaptiveDepth?{adaptiveDepth:true}:{})},signal);
    },
    async generate({expectedRevision,previewId,targetDepth,adaptiveDepth,resumeReading,cloudConsent,requestId=nextRequestId(),signal,onProgress}) {
      return post(base,{expectedRevision,requestId,action:'generate',previewId,...(targetDepth?{targetDepth}:{}),...(adaptiveDepth?{adaptiveDepth:true}:{}),...(resumeReading?{resumeReading:true}:{}),cloudConsent},signal,onProgress);
    },
    async reconcile({expectedRevision,requestId=nextRequestId(),signal}) {
      return post(base,{expectedRevision,requestId,action:'reconcile'},signal);
    },
    async fromExisting({expectedRevision,sourceRunId,requestId=nextRequestId(),signal}) {
      return post(base,{expectedRevision,requestId,action:'from-existing',sourceRunId},signal);
    },
    async resolve({reviewId,keep,expectedRevision}) {
      return post(base,{action:'resolve',reviewId,keep,expectedRevision,requestId:nextRequestId()});
    },
    async saveDraft({expectedRevision,draftRevision,items,requestId=nextRequestId(),signal}) {
      return post(base,{expectedRevision,requestId,action:'save-draft',draftRevision,items},signal);
    },
    async submit({expectedRevision,draftRevision,requestId=nextRequestId(),signal}) {
      return post(base,{expectedRevision,requestId,action:'submit',draftRevision},signal);
    },
  };
}

export function normalizeItem(item) {
  return {
    key:String(item?.key??''),
    parentKey:item?.parentKey??null,
    name:String(item?.name??''),
    definition:String(item?.definition??item?.description??''),
    inclusion:String(item?.inclusion??''),
    exclusion:String(item?.exclusion??''),
    ...(item?.existingCodeId?{existingCodeId:item.existingCodeId}:{}),
    examples:Array.isArray(item?.examples)?item.examples.map(example=>({
      documentId:String(example?.documentId??''),
      start:Number(example?.start),
      end:Number(example?.end),
      sha256:String(example?.sha256??''),
      quote:String(example?.quote??''),
      kind:example?.kind==='boundary'?'boundary':'typical',
    })).filter(example=>example.documentId&&Number.isInteger(example.start)&&Number.isInteger(example.end)&&example.quote):[],
  };
}

export function normalizeItems(items) {
  return Array.isArray(items)?items.map(normalizeItem):[];
}

export function normalizeStatus(body) {
  const status=unwrapBody(body);
  if (!status||typeof status!=='object') throw new Error('服务端返回了无法识别的码本状态');
  return {
    stage:typeof status.stage==='string'?status.stage:'missing',
    source:status.source??null,
    draft:status.draft?{...status.draft,items:normalizeItems(status.draft.items)}:null,
    preview:status.preview??null,
    reviewId:status.reviewId??null,
    blockingReason:status.blockingReason??'',
    projectRevision:status.projectRevision,
    scopeOwner:status.scopeOwner??null,
    scopeReviewStatus:status.scopeReviewStatus??null,
    scopeCodeCount:status.scopeCodeCount??0,
    ...(status.pilot?{pilot:status.pilot}:{}),
    derivedFrom:status.derivedFrom??null,
    adaptiveDepth:status.adaptiveDepth===true,
    readingReady:status.readingReady===true,readingPartial:status.readingPartial===true,
    allowedActions:Array.isArray(status.allowedActions)?status.allowedActions:[],
  };
}

export function orderedItems(items) {
  const children=new Map();
  for (const item of items??[]) {
    const parent=item.parentKey??null;
    if (!children.has(parent)) children.set(parent,[]);
    children.get(parent).push(item);
  }
  const result=[];
  const append=parent=>{
    for (const item of children.get(parent)??[]) {
      result.push(item);
      append(item.key);
    }
  };
  append(null);
  return result;
}

export function descendantKeys(items,key) {
  const set=new Set();
  const walk=parent=>{
    for (const item of items??[]) {
      if (item.parentKey===parent&&!set.has(item.key)) {
        set.add(item.key);
        walk(item.key);
      }
    }
  };
  walk(key);
  return set;
}

export function itemDepth(items,key) {
  const byKey=new Map((items??[]).map(item=>[item.key,item]));
  let depth=0;
  let current=byKey.get(key);
  const seen=new Set();
  while (current&&!seen.has(current.key)) {
    seen.add(current.key);
    depth+=1;
    current=current.parentKey?byKey.get(current.parentKey):null;
  }
  return depth;
}

export function validateDraftItems(items,{targetDepth=2}={}) {
  const errors=[];
  const warnings=[];
  const list=Array.isArray(items)?items:[];
  if (!list.length) errors.push('至少保留一个编码。');
  const byKey=new Map();
  for (const item of list) {
    if (!item?.key) {errors.push('存在缺少标识的编码。');continue;}
    if (byKey.has(item.key)) errors.push(`编码标识重复：${item.key}`);
    byKey.set(item.key,item);
    if (!String(item.name??'').trim()) errors.push(`「${item.name||item.key}」缺少代码名。`);
    if (String(item.name??'').length>200) errors.push(`「${item.name}」的代码名超过 200 字。`);
    if (String(item.definition??'').length>5000) errors.push(`「${item.name}」的定义超过 5000 字。`);
    if (item.parentKey===item.key) errors.push(`「${item.name||item.key}」不能以自己为上级。`);
  }
  if (!list.some(item=>!item.parentKey)) errors.push('至少需要一个一级编码。');
  for (const item of list) {
    if (item.parentKey&&!byKey.has(item.parentKey)) errors.push(`「${item.name||item.key}」的上级不存在。`);
  }
  const checkCycle=item=>{
    const seen=new Set();
    let current=item;
    while (current?.parentKey) {
      if (seen.has(current.key)) return true;
      seen.add(current.key);
      current=byKey.get(current.parentKey);
    }
    return false;
  };
  for (const item of list) if (checkCycle(item)) errors.push(`「${item.name||item.key}」的上下级关系成环。`);
  const depthByKey=new Map();
  const depthOf=key=>{
    if (depthByKey.has(key)) return depthByKey.get(key);
    const seen=new Set();
    let depth=0;
    let current=key;
    while (current) {
      if (seen.has(current)) return Number.POSITIVE_INFINITY;
      seen.add(current);
      depth+=1;
      current=byKey.get(current)?.parentKey;
    }
    depthByKey.set(key,depth);
    return depth;
  };
  for (const item of list) {
    const depth=depthOf(item.key);
    if (Number.isInteger(targetDepth)&&targetDepth>0&&depth>targetDepth) errors.push(`「${item.name||item.key}」为第 ${depth} 级，超过本任务设定的 ${targetDepth} 级。`);
  }
  const siblings=new Map();
  for (const item of list) {
    if (!item.parentKey&&!item.name) continue;
    const key=`${item.parentKey??'__root__'}\u0000${String(item.name??'').trim().toLocaleLowerCase()}`;
    if (siblings.has(key)) errors.push(`同一上级下有重名编码「${item.name}」，请先改名或合并。`);
    siblings.set(key,item);
  }
  if (!errors.length) {
    const roots=list.filter(item=>!item.parentKey).length;
    if (roots>8) warnings.push(`一级编码有 ${roots} 个，建议控制在 8 个以内。`);
  }
  return {ok:errors.length===0,errors,warnings};
}

export function validatePreview(preview) {
  if (!preview?.id) return '服务端没有返回样本预览编号，请刷新后重试。';
  if (!Array.isArray(preview.sources)||!preview.sources.length) return '样本范围为空，请检查研究任务的资料。';
  return '';
}

export function reviewFromStatus(status) {
  const items=(status?.draft?.items??[]).map(item=>({
    key:item.key,
    name:item.name,
    parentKey:item.parentKey,
    description:item.definition,
    inclusion:item.inclusion,
    exclusion:item.exclusion,
    example:item.examples?.[0]?.quote,
    existingCodeId:item.existingCodeId,
  }));
  return {id:status?.reviewId,title:'自动编码码本草案',status:'pending',items,source:status?.source,
    researchBasis:status?.adaptiveDepth?{minimumRoots:1}:{targetDepth:status?.draft?.targetDepth}};
}

export function gapsOfDraft(draft) {
  const gaps=draft?.gaps;
  if (!Array.isArray(gaps)) return [];
  return gaps.map(gap=>typeof gap==='string'?gap:gap?.message||gap?.text||'').filter(Boolean);
}

export function sourceChars(source) {
  return Number.isInteger(source?.start)&&Number.isInteger(source?.end)?Math.max(0,source.end-source.start):0;
}

export function totalPreviewChars(preview) {
  return (preview?.sources??[]).reduce((sum,source)=>sum+sourceChars(source),0);
}

export function describeAutoCodebookError(error) {
  const code=error?.code||'';
  if (error?.name==='AbortError'||code==='REQUEST_TIMEOUT') {
    return {message:'请求超时。系统已提示刷新；请先查看最新状态，不要直接重发。',reconcile:true,retry:false};
  }
  if (isLegacyError(error)) {
    return {message:'当前构建还不能在研究工具包内起草码本。已批准的码本仍可使用旧入口启动自动编码。',legacy:true,retry:false};
  }
  if (code==='AUTO_CODING_RESERVATION_DENIED') {
    return {message:'云端额度不足，本次没有开始生成，也没有扣费。请刷新后联系协调者充值，再重新生成。',retry:true,reconcile:false};
  }
  if (code==='AUTO_CODING_CONSENT_REQUIRED') {
    return {message:'需要先确认样本范围与发送目的地，才能生成码本草案。',retry:true,reconcile:false};
  }
  if (code==='AUTO_CODING_SOURCE_COUNT'||code==='AUTO_CODING_SOURCE_SIZE') {
    return {message:'研究任务的资料超过自动编码限制（最多 10 份、20 万 UTF-16 字符单元），请拆分任务后再生成。',retry:false,reconcile:false};
  }
  if (code==='AUTO_CODING_PROVIDER_UNAVAILABLE') {
    return {message:'云端研究服务暂时不可用，本次没有生成草案。可以刷新后重试；如再次失败请联系协调者。',retry:true,reconcile:false};
  }
  if (code==='AUTO_CODING_CODEBOOK_CHANGED'||code==='STALE_AUTO_CODING_PLAN') {
    return {message:'项目或草案版本已经变化。请刷新后重新预览，不要用旧版本继续。',retry:true,reconcile:false};
  }
  if (code==='AUTO_CODING_REPORT_RECONCILIATION_REQUIRED'||code==='AUTO_CODING_RECEIPT_UNKNOWN'||code==='AUTO_CODING_RECONCILE_REQUIRED') {
    return {message:'上次请求结果待对账。请先刷新并核对任务状态，系统不会自动重发。',retry:false,reconcile:true};
  }
  if (code==='AUTO_CODING_TASK_RUNNING') {
    return {message:'已有自动编码任务在运行。请等待完成，或先查看现有任务；不要重复提交。',retry:false,reconcile:true};
  }
  if (code==='REVISION_CONFLICT') {
    return {message:'项目版本已变化，已停止本次操作。请刷新后再试。',retry:true,reconcile:false};
  }
  return {message:error?.message||'操作失败，请刷新后重试。',retry:true,reconcile:false};
}

export function rememberCodebookReturn(marker,storage=globalThis.sessionStorage) {
  try { storage?.setItem(RETURN_KEY,JSON.stringify(marker)); } catch {}
}

export function readCodebookReturnMarker(projectId,storage=globalThis.sessionStorage) {
  try {
    const parsed=JSON.parse(storage?.getItem(RETURN_KEY)||'null');
    if (!parsed||parsed.projectId!==projectId||!parsed.runId) return null;
    return parsed;
  } catch { return null; }
}

export function clearCodebookReturnMarker(storage=globalThis.sessionStorage) {
  try { storage?.removeItem(RETURN_KEY); } catch {}
}

export function previewSourceName(source,documents) {
  return source?.name||documents?.get?.(source?.documentId)?.name||source?.documentId||'未命名资料';
}

export function canUseExistingCodes(state) {
  return Array.isArray(state?.codes)&&state.codes.length>0;
}
