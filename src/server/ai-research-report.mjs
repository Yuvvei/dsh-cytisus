import {estimateReport} from './research-estimate.mjs';
import {artifactFiles} from './artifact-files.mjs';
import {compactReport,findingReviewSchema,prepareFindingReview} from './report-assist.mjs';
import {MAX_UNRESOLVED,MAX_AI_QUESTION_LENGTH} from '../shared/report-limits.mjs';
import {collectIssues,needsReview,normalizeReport} from './report-issues.mjs';
import {researchQuality} from './research-quality.mjs';
import {randomUUID} from 'node:crypto';
import {mkdir,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from 'zod';
import {fingerprint} from './fingerprint.mjs';
import {acceptedAutoCodingEvidence} from './auto-coding-report-inputs.mjs';
import {AUTO_CODING_METHODS} from './auto-coding-methods.mjs';
import {MAX_RESEARCH_FINDINGS,researchReportSchema} from './research-schema.mjs';

const fail=(code,message,status=409)=>Object.assign(new Error(message),{code,status});
const inputSchema=z.strictObject({assist:findingReviewSchema.optional(),expectedRevision:z.int().nonnegative(),requestId:z.uuid(),
  resolution:z.strictObject({id:z.uuid(),items:z.array(z.strictObject({
    index:z.int().nonnegative(),text:z.string().trim().min(1).max(MAX_AI_QUESTION_LENGTH)
  })).max(MAX_UNRESOLVED)}).optional(),
  cloudConsent:z.literal('v110-hosted-batch').optional(),reference:z.string().max(10_000).default('')});
const candidateSchema=z.object({
  overview:z.string().trim().min(1).max(3000),
  findings:z.array(z.object({
    title:z.string().trim().min(1).max(160),interpretation:z.string().trim().min(1).max(2000),
    limitations:z.string().trim().max(900).default(''),strength:z.enum(['充分支撑','有限支撑','待核实']).optional(),
    supportIds:z.array(z.string()).min(1).max(12),counterIds:z.array(z.string()).max(12).default([]),
  })).max(MAX_RESEARCH_FINDINGS),
  unresolved:z.array(z.string().trim().min(1)).default([]),
});
const labels={'content-analysis':'内容分析',framework:'框架法','thematic-reflexive':'反思性主题分析'};
const methods={inductive:'归纳',deductive:'演绎',hybrid:'混合'};
const bytes=value=>Buffer.byteLength(JSON.stringify(value));
const settledErrors=new Set(['AUTO_CODING_SETTLED_INVALID_RESPONSE','AUTO_CODING_BATCH_TOO_LARGE',
  'IDENTITY_REQUIRED','INVALID_AI_REPORT_RESULT']);

export function createAIResearchReport({dataDir,domain,research,autoCoding,model,monitor}) {
  const hosted=typeof model?.withSession==='function';
  const available=hosted||typeof model?.generateAIReport==='function';
  const active=new Set(),jobs=new Map();
  let closing=false;
  const directory=join(dataDir,'ai-research-reports');

  function context(id) {
    const state=domain.getState(id),run=research.read(id,state);
    if (!AUTO_CODING_METHODS.includes(run.protocol.method)) throw fail('AI_REPORT_METHOD_UNAVAILABLE','该研究方法尚未开放 AI 报告。');
    const scope=new Set(run.protocol.sourceIds);
    const docs=new Map(state.documents.filter(doc=>scope.has(doc.id)).map(doc=>[doc.id,doc]));
    if (docs.size!==scope.size) throw fail('RESEARCH_SCOPE_CHANGED','请先恢复或修订报告的资料范围。');
    const key=fingerprint([state.project.id,id]);
    return {state,run,docs,key,path:join(directory,key+'.json')};
  }
  async function load(path) {
    try {return JSON.parse(await readFile(path,'utf8'));}
    catch(error) {if(error.code!=='ENOENT')throw error; return {};}
  }
  async function save(path,record) {
    await mkdir(directory,{recursive:true,mode:0o700});
    const temp=join(directory,randomUUID()+'.tmp');
    try {
      await writeFile(temp,JSON.stringify(record),{flag:'wx',mode:0o600});
      await rename(temp,path);
    } finally {await rm(temp,{force:true});}
  }

  async function inputs(value) {
    const {state,run,docs}=value;
    let codings;
    if (run.autoCodingTaskId&&!run.isolatedCodebook) {
      const progress=await autoCoding.readProgress(run.autoCodingTaskId);
      if (!progress||progress.basis?.researchRunId!==run.id) {
        throw fail('AI_REPORT_CODING_PROGRESS_UNAVAILABLE','原自动任务的本机证据记录不可用。');
      }
      codings=[...acceptedAutoCodingEvidence(state,{sourceIds:run.protocol.sourceIds,suggestionIds:progress.suggestionIds}).values()];
    } else {
      codings=state.codings.filter(coding=>docs.has(coding.documentId));
    }
    const codes=new Map(state.codes.map(code=>[code.id,code]));
    const texts=new Map();
    const evidence=[];
    const distinct=new Set();
    for (const {documentId,codeId,start,end,text} of codings) {
      if (!codes.has(codeId)||!docs.has(documentId)) continue;
      if (!texts.has(documentId)) texts.set(documentId,domain.getDocument(documentId).text);
      if (!text?.trim()||texts.get(documentId).slice(start,end)!==text) {
        throw fail('EVIDENCE_VERSION_MISMATCH','正式编码的引文已变化，请先复核。');
      }
      const key=fingerprint([documentId,codeId,start,end]);
      if (distinct.has(key)) continue;
      distinct.add(key);
      evidence.push({id:'E'+(evidence.length+1),codeId,documentId,start,end,quote:text,sha256:docs.get(documentId).sha256});
    }
    const usedCodes=[...new Set(evidence.map(e=>e.codeId))].map(id=>{
      const {name,description}=codes.get(id);
      return {id,name,description:description??''};
    });
    const basis=fingerprint([run.protocol,[...docs.values()].map(d=>[d.id,d.sha256]),evidence,usedCodes,run.reading]);
    return {basis,evidence,codes:usedCodes};
  }

  function checkResult(raw, allowed) {
    const parsed=candidateSchema.safeParse(normalizeReport(raw));
    if (!parsed.success) {
      const field=parsed.error.issues[0]?.path.join('.')||'报告';
      if (field==='findings') {
        if (Array.isArray(raw?.findings)) {
          throw Object.assign(fail('INVALID_AI_REPORT_RESULT',`模型返回了 ${raw.findings.length} 条研究发现，最多允许 ${MAX_RESEARCH_FINDINGS} 条。请合并重复发现，保留可核验的反例。`,422),{diagnostic:'findings-limit',field,actualCount:raw.findings.length,limit:MAX_RESEARCH_FINDINGS});
        }
        throw Object.assign(fail('INVALID_AI_REPORT_RESULT','模型需要把研究发现放在 findings 数组中。没有可支持的发现时请返回 findings: []。',422),{diagnostic:'findings-array',field});
      }
      const issue=parsed.error.issues[0];
      const detail=issue.code==='too_big'?'最多允许 '+issue.maximum+(issue.origin==='array'?' 项':' 个字符'):
        issue.code==='too_small'?'内容不能为空':field.startsWith('unresolved')?'应为非空问题文字数组，每条最多 600 字':
        issue.code==='invalid_type'?'应为 '+issue.expected:'请检查字段的类型和允许值';
      throw Object.assign(fail('INVALID_AI_REPORT_RESULT','报告字段「'+field+'」不合规，'+detail+'。',422),{diagnostic:'findings-schema',field});
    }
    const normalize=id=>{
      const text=id.trim();
      return (text.match(/^\[(e[1-9]\d*)\]$/i)?.[1]??text).toUpperCase();
    };
    for (const [index,item] of parsed.data.findings.entries()) {
      item.supportIds=item.supportIds.map(normalize);
      item.counterIds=item.counterIds.map(normalize);
      if ([...item.supportIds,...item.counterIds].some(id=>!allowed.has(id))) {
        throw Object.assign(fail('INVALID_AI_REPORT_RESULT','模型引用了本轮证据目录之外的编号。',422),{diagnostic:'evidence-unknown',field:'findings.'+index});
      }
      if (item.supportIds.some(id=>item.counterIds.includes(id))) {
        throw Object.assign(fail('INVALID_AI_REPORT_RESULT','模型将同一条引文同时作为同一发现的支撑证据与反例。',422),{diagnostic:'evidence-overlap',field:'findings.'+index});
      }
    }
    return parsed.data;
  }
  function makeReport(value,input,candidate,issues) {
    const {run,docs}=value;
    const evidence=new Map(input.evidence.map(e=>[e.id,e]));
    const exact=ids=>[...new Set(ids)].map(id=>{
      const {id:_id,codeId:_codeId,...item}=evidence.get(id);
      return item;
    });
    const method=run.protocol.assistant==='literature'?'已纳入文献的叙述性综合':labels[run.protocol.method];
    const literatureScope=run.protocol.assistant==='literature'?'综述范围为研究者已纳入的文献。系统检索、筛选和证据确定性评估未由助手执行。':'';
    const facts=`研究方法为${method}，采用${methods[run.protocol.approach]}路径。分析单位为「${run.protocol.analysisUnit}」。本草稿汇总 ${docs.size} 份所选资料中 ${new Set(input.evidence.map(e=>e.documentId)).size} 份资料的 ${input.evidence.length} 条已登记编码证据。已有完整处理记录 ${run.completion.reviewedDocuments}/${docs.size} 份。AI 据此综合候选解释，供研究者复核。${literatureScope}`;
    return researchReportSchema.parse({
      overview:candidate.overview,methodDescription:facts,
      findings:candidate.findings.map((item,i)=>({
        id:'F'+(i+1),title:item.title,interpretation:item.interpretation,
        limitations:[item.strength?'依据：'+item.strength+'。':'',item.limitations].filter(Boolean).join(' '),
        evidence:exact(item.supportIds),counterEvidence:exact(item.counterIds),
        codeIds:[...new Set([...item.supportIds,...item.counterIds].map(id=>evidence.get(id).codeId))],
      })),
      unresolved:issues.map(({text,counters,batch},i)=>({
        id:'Q'+(i+1),question:batch?'证据批次 '+batch+' 的补充复核':'待复核事项 '+(i+1),
        reason:text,nextAction:counters?'核对附带的候选反例，判断是否应补入发现。':'核对所涉原文与案例后决定是否采用。',
        evidence:exact(counters??[]),
      })),
    });
  }

  function synthesisGroups(value,input,shared,parts) {
    const limit=52*1024;
    const evidence=new Map(input.evidence.map(item=>[item.id,item]));
    const sourceIndex=new Map(value.run.protocol.sourceIds.map((id,i)=>[id,i+1]));
    const payloadFor=summaries=>{
      const allowed=new Set(summaries.flatMap(part=>part.findings.flatMap(f=>[...f.supportIds,...f.counterIds])));
      const catalogue=[...allowed].map(id=>({id,source:sourceIndex.get(evidence.get(id).documentId)}));
      return {...shared,phase:'final',summaries,catalogue};
    };
    const groups=[];
    let group=[];
    for (const part of parts) {
      const summary={
        overview:part.overview.slice(0,250),
        findings:part.findings.map(({title,interpretation,limitations,supportIds,counterIds})=>({
          title,interpretation:interpretation.slice(0,220),limitations:limitations.slice(0,100),supportIds,counterIds,
        })),
        unresolved:part.unresolved.map(item=>item.slice(0,180)),
      };
      if (group.length&&bytes(payloadFor([...group,summary]))>limit) {
        groups.push(payloadFor(group));
        group=[];
      }
      group.push(summary);
    }
    if (group.length) groups.push(payloadFor(group));
    if ((parts.length>1&&groups.length===parts.length)||groups.some(payload=>bytes(payload)>limit)) {
      throw fail('AI_REPORT_TOO_LARGE','跨批汇总超过单次请求容量，请缩短报告参考文字后重试。',422);
    }
    return groups;
  }

  // Bound excerpt size and leave room for the fixed prompt and the final evidence catalogue.
  function plan(value,input,reference,quality,compact) {
    // Only attach local hints to already accepted, exact spans. Never send
    // discussion text, rejected suggestions or uncoded excerpts to report AI.
    const review=new Map();
    const batchOf=new Map();
    if(quality){
      value.run.sourceBatches?.forEach((b,i)=>b.sourceIds.forEach(id=>batchOf.set(id,i+1)));
      for(const {kind,anchors} of quality.issues){
        if(!['同码对照','相似表述','反例线索','批次分布'].includes(kind))continue;
        for(const a of anchors){
          const key=[a.documentId,a.start,a.end].join(':');
          if(!review.has(key))review.set(key,new Set());
          review.get(key).add(kind);
        }
      }
    }
    const {sourceIds,...protocol}=value.run.protocol;
    const shared={protocol,reference,sourceCount:sourceIds.length,maxFindings:MAX_RESEARCH_FINDINGS};
    const definitions=new Map(input.codes.map(code=>[code.id,code]));
    const excerpts=input.evidence.map(({id,codeId,documentId,quote,start,end})=>({
      id,...(compact?{span:JSON.stringify([documentId,start,end])}:{}),code:definitions.get(codeId).name,source:sourceIds.indexOf(documentId)+1,text:quote,
      ...(batchOf.has(documentId)?{batch:batchOf.get(documentId)}:{}),
      ...(review.has([documentId,start,end].join(':'))?{check:[...review.get([documentId,start,end].join(':'))]}:{}),
      ...(protocol.assistant==='literature'?{sourceTitle:value.docs.get(documentId).name}:{}),
    }));
    const pack=(evidence,phase='part')=>compact?compactReport({...shared,phase,evidence}):{...shared,phase,evidence};
    const single=pack(excerpts,'final');
    if((compact?bytes(single):bytes({...shared,evidence:excerpts}))<32*1024)return [single];
    const size=items=>compact?bytes(pack(items)):bytes({...shared,evidence:items});
    if (excerpts.some(excerpt=>size([excerpt])>30*1024)) {
      throw fail('AI_REPORT_TOO_LARGE','单条引文超过 AI 分析请求容量，请缩短该引文后再试。',422);
    }
    const batches=[];
    let evidence=[];
    for (const excerpt of excerpts) {
      if (evidence.length&&size([...evidence,excerpt])>30*1024) {
        batches.push(pack(evidence));
        evidence=[];
      }
      evidence.push(excerpt);
    }
    batches.push(pack(evidence));
    if (hosted&&batches.length>20) throw fail('AI_REPORT_TOO_LARGE','报告证据超过单任务的 AI 分析容量，请缩小研究范围。',422);
    return batches;
  }

  async function get(id) {
    const value=context(id),record=await load(value.path);
    const running=active.has(value.key);
    const pendingReceipt=hosted&&Boolean(record.pending);
    let paused=false,resumeStale=false;
    if (!running&&record.resume&&!pendingReceipt) {
      try {
        resumeStale=record.workKey!==fingerprint([(await inputs(value)).basis,record.resume.reference]) ||
          record.resume.reportVersion!==fingerprint(value.run.report??null);
      } catch(error) {
        if (!['EVIDENCE_VERSION_MISMATCH','AI_REPORT_CODING_PROGRESS_UNAVAILABLE'].includes(error.code)) throw error;
        resumeStale=true;
      }
      paused=!resumeStale;
    }
    const progress=running?jobs.get(value.key)?.progress:paused?record.resume?.progress:null;
    const status={available,running,...(progress?{progress}:{}),pausing:running&&Boolean(jobs.get(value.key)?.controller.signal.aborted),
      pendingReceipt,paused,resumeStale};
    if(paused&&record.review){
      const {id,rows,final}=record.review;
      status.review={id,final,rows:rows.map(({text,counters,batch})=>({text,batch,counterCount:counters?.length??0}))};
    }
    if (!record.report) return status;
    let stale=true;
    try {stale=record.report.basis!==(await inputs(value)).basis;} catch(error) {
      if (!['EVIDENCE_VERSION_MISMATCH','AI_REPORT_CODING_PROGRESS_UNAVAILABLE'].includes(error.code)) throw error;
    }
    return {...status,stale,draft:record.report};
  }

  function divide(planned,index,divided=new Set()){
    const payload=planned[index];
    const mid=Math.ceil(payload.evidence.length/2);
    const originals=new Map(payload.evidence.filter(row=>!row.textRef).map(row=>[row.id,row.text]));
    const split=rows=>{
      // textRef may point to the opposite half. Reattach the exact registered span.
      const local=new Map();
      const evidence=rows.map(({textRef,...row})=>{
        if(!textRef){local.set(row.id,row.id);return row;}
        if(local.has(textRef))return {...row,textRef:local.get(textRef)};
        local.set(textRef,row.id);
        return {...row,text:originals.get(textRef)};
      });
      const part={...payload,phase:'part',evidence};
      divided.add(part);
      return part;
    };
    planned.splice(index,1,split(payload.evidence.slice(0,mid)),split(payload.evidence.slice(mid)));
  }

  async function estimate(id,reference,resume){
    const value=context(id);
    const input=await inputs(value);
    if(!input.evidence.length)return estimateReport([]);
    const record=await load(value.path);
    const saved=resume&&record.resume;
    const quality=value.run.protocol.studyMode&&value.run.isolatedCodebook?
      await researchQuality({...value,domain,autoCoding}):null;
    const planned=plan(value,input,saved?saved.reference:reference,quality,!saved||Boolean(saved.compact));
    if(saved)for(const index of record.splits??[])divide(planned,index);
    return estimateReport(planned,saved?record.parts?.length??0:0);
  }

  async function generateInner(id,raw,signal,resume) {
    signal?.throwIfAborted();
    const parsed=inputSchema.safeParse(raw);
    if(!parsed.success&&raw?.assist)throw fail('INVALID_AI_REPORT_INPUT','请重新打开草稿并选择一条研究发现。',422);
    if(!parsed.success&&raw?.resolution)throw fail('INVALID_AI_REPORT_INPUT','请保留至多 20 条未决问题，每条 1 至 600 字。',422);
    if (!parsed.success) throw fail('INVALID_AI_REPORT_INPUT','参考内容最多 10,000 字，请缩短后重试。',422);
    const args=parsed.data;
    if (!available||closing) throw fail('AI_REPORT_UNAVAILABLE','当前构建尚未启用 AI 分析。',503);
    const value=context(id);
    if ((hosted||value.run.protocol.assistant)&&args.cloudConsent!=='v110-hosted-batch') {
      throw fail('AUTO_CODING_CONSENT_REQUIRED','请先确认发送范围。',403);
    }
    if (value.run.archived) throw fail('RESEARCH_SCOPE_INVALID','已归档任务仅供查阅。',409);
    if (args.expectedRevision!==value.state.project.revision) throw fail('REVISION_CONFLICT','任务版本已变化，请刷新后重试。');
    if (active.has(value.key)) throw fail('AI_REPORT_RUNNING','AI 正在生成草稿。');
    active.add(value.key);
    try {
      const input=await inputs(value);
      let record=await load(value.path);
      if (record.pending && hosted) {
        throw fail('AI_REPORT_RECONCILE','上次模型请求尚未核对，暂不能重发。');
      }
      const reportVersion=fingerprint(value.run.report??null);
      if(args.assist){
        if(hosted||resume||args.resolution||record.resume)throw fail('AI_REPORT_INPUT_CHANGED','分析内容已变动，请刷新。');
        const {payload,validate}=prepareFindingReview(args.assist,record,input,value.run.protocol);
        if(bytes(payload)>52*1024)throw fail('AI_REPORT_TOO_LARGE','本次复核内容过长，请手动整理。',422);
        signal?.throwIfAborted();
        const reply=await model.generateAIReport(payload,{taskId:runTaskId(value.run),requestId:args.requestId,assistant:value.run.protocol.assistant,signal});
        signal?.throwIfAborted();
        const latest=context(id);
        if(latest.key!==value.key||latest.state.project.revision!==args.expectedRevision||(await inputs(latest)).basis!==input.basis)
          throw fail('AI_REPORT_INPUT_CHANGED','分析期间证据有变化，请刷新。');
        return {suggestion:validate(reply)};
      }
      if(resume){
        if(!record.resume)throw fail('AI_REPORT_NO_CHECKPOINT','目前没有可以继续的分析。');
        if(record.resume.reportVersion!==reportVersion ||
            (raw.reference!==undefined&&raw.reference!==record.resume.reference) ||
            record.workKey!==fingerprint([input.basis,record.resume.reference])){
          throw fail('AI_REPORT_INPUT_CHANGED','资料、编码或参考文字已变化，请发起新分析。');
        }
        args.reference=record.resume.reference;
      }
      const workKey=fingerprint([input.basis,args.reference]);
      const pendingReview=resume?record.review:null;
      if(args.resolution&&args.resolution.id!==pendingReview?.id)throw fail('AI_REPORT_REVIEW_CHANGED','待整理内容已变更，请重新打开报告。');
      if(pendingReview&&!args.resolution)throw fail('AI_REPORT_REVIEW_REQUIRED','请先在「我的报告」整理未决问题。');
      if(!resume&&record.review&&record.workKey===workKey&&record.resume?.reportVersion===reportVersion)
        throw fail('AI_REPORT_REVIEW_REQUIRED','请先整理未决问题或放弃本次分析。');
      let resolved;
      if(pendingReview){
        const selected=new Map(args.resolution.items.map(item=>[item.index,item.text]));
        if(selected.size!==args.resolution.items.length||[...selected.keys()].some(i=>!pendingReview.rows[i])||
          pendingReview.rows.some((r,i)=>r.counters&&!selected.has(i)))throw fail('AI_REPORT_REVIEW_CHANGED','请保留关联反例的复核事项，并检查是否存在重复编号。');
        resolved=args.resolution.items.map(({index,text})=>({...pendingReview.rows[index],text}));
      }
      if (record.lastRequestId===args.requestId) {
        if (record.report?.workKey!==workKey) throw fail('REQUEST_ID_CONFLICT','生成请求和当前输入不一致。');
        return get(id);
      }
      const quality=value.run.protocol.studyMode&&value.run.isolatedCodebook
        ?await researchQuality({...value,domain,autoCoding}):null;
      signal?.throwIfAborted();
      const compact=!resume||Boolean(record.resume.compact);
      const planned=plan(value,input,args.reference,quality,compact);
      const sameInput=resume||!record.resume&&record.workKey===workKey;
      const parts=sameInput?record.parts??[]:[];
      // Replay only split positions, never save model text from a truncated reply.
      const splits=sameInput?record.splits??[]:[];
      const divided=new Set();
      for(const index of splits)divide(planned,index,divided);
      record={report:record.report,lastRequestId:record.lastRequestId,workKey,parts,splits,...(pendingReview?{review:pendingReview}:{}),
        reductions:sameInput?record.reductions:{},resume:{reference:args.reference,reportVersion,compact}};
      // Preparation, validated parts, synthesis and saving. Intermediate
      // comparisons have no fixed count, so don't advance on a timer.
      const groupsToRead=planned.length===1&&planned[0].phase==='final'?0:planned.length;
      let total=groupsToRead+3;
      const update=(label,done=1+parts.length)=>{
        const progress={label,done,total,startedAt:Date.now()};
        const job=jobs.get(value.key);
        if(job)job.progress=progress;
        record.resume.progress=progress;
      };
      update('正在整理编码证据');
      await save(value.path,record);
      const current=async()=>{
        const next=context(id);
        if (next.key!==value.key||(await inputs(next)).basis!==input.basis) {
          throw fail('AI_REPORT_INPUT_CHANGED','资料或编码已变化，本轮结果未覆盖现有草稿。');
        }
      };
      const reviewRequired=Symbol();
      const work=async adapter=>{
        if (input.evidence.length&&hosted&&(await adapter.capabilities(id))?.aiReport!==true) {
          throw fail('AI_REPORT_GATEWAY_NOT_UPGRADED','网关尚未启用新版 AI 报告，本次未发送报告材料。',503);
        }
        let finalIssues;
        async function requestCandidate(payload,allowed,original) {
          signal?.throwIfAborted();
          await current();
          signal?.throwIfAborted();
          update(payload.repairFormat==='lines'?'正在用分行格式重试当前报告段落':payload.repair?'正在重新核对引文':payload.catalogue?
            (payload.phase==='part'?'正在比较各组发现':'正在综合研究发现'):
            payload.phase==='final'?'正在分析证据并撰写草稿':'正在分析编码证据');
          const requestId=fingerprint(['ai-report',value.key,workKey,randomUUID()]);
          record={...record,pending:{requestId}};
          await save(value.path,record);
          try {
            const check=async()=>{
              const raw=await adapter.generateAIReport(payload,
                {taskId:runTaskId(value.run),requestId,assistant:value.run.protocol.assistant,signal});
              if(original&&!Object.hasOwn(raw??{},payload.repairField))throw fail('INVALID_AI_REPORT_RESULT','模型未返回待修复字段，请继续分析。',422);
              let data=raw;
              if(original){
                const field=payload.repairField;
                const replacement=raw[field];
                if(field==='unresolved'&&(!Array.isArray(replacement)||replacement.length!==(Array.isArray(original[field])?original[field].length:1))){
                  throw fail('INVALID_AI_REPORT_RESULT','修复结果改变了未决问题数量，请核对后继续。',422);
                }
                if(payload.repairIndex!==undefined){
                  if(!Array.isArray(replacement)||replacement.length!==1)throw fail('INVALID_AI_REPORT_RESULT','应仅返回待修正的一条研究发现。',422);
                  data={...original,findings:original.findings.map((row,i)=>i===payload.repairIndex?replacement[0]:row)};
                }else data={...original,[field]:replacement};
              }
              try{return checkResult(data,allowed);}
              catch(error){
                if(error.field&&data&&typeof data==='object')Object.defineProperty(error,'partial',{value:data});
                throw error;
              }
            };
            const result=await (monitor?monitor.measure('report.check',{runId:id,assistant:value.run.protocol.assistant,
              mode:payload.phase,repair:Boolean(payload.repair)},check):check());
            signal?.throwIfAborted();
            record={...record,pending:null};
            return result;
          } catch(error) {
            if (!hosted||settledErrors.has(error.code)) {
              record={...record,pending:null};
              await save(value.path,record);
            }
            throw error;
          }
        }
        async function checked(payload,allowed){
          try{return await requestCandidate(payload,allowed);}
          catch(error){
            const truncated=error.diagnostic==='report-truncated'||error.code==='AI_OUTPUT_LIMIT';
            if(!hosted&&truncated&&payload.evidence?.length>1&&!divided.has(payload)){
              const index=planned.indexOf(payload);
              if(index>=0){
                splits.push(index);
                divide(planned,index,divided);
                total=planned.length+3;
                update('输出被截断，正在拆分当前证据段');
                await save(value.path,record);
                return null;
              }
            }
            if(hosted||(!truncated&&error.code!=='INVALID_AI_REPORT_RESULT'))throw error;
            if(truncated||error.diagnostic==='invalid-json'){
              return requestCandidate({...payload,repairFormat:'lines',repair:'按分行格式重新分析本段，保留证据和反例，完整写到报告结束。'},allowed);
            }
            const field=error.field?.split('.')[0];
            const repair='上次校验未通过。'+error.message;
            if(error.partial&&field==='findings'){
              const index=Number(error.field.split('.')[1]);
              const single=Number.isInteger(index)&&Array.isArray(error.partial.findings);
              const fix=single?{repairIndex:index,value:error.partial.findings[index]}:{};
              return requestCandidate({...payload,repair,repairField:field,...fix},allowed,error.partial);
            }
            if(error.partial&&['unresolved','overview'].includes(field)){
              const value=error.partial[field];
              if(value!=null&&bytes(value)<24000&&(field!=='overview'||typeof value==='string'&&value.trim())){
                return requestCandidate({phase:payload.phase,repair,repairField:field,value},allowed,error.partial);
              }
            }
            return requestCandidate({...payload,repair},allowed);
          }
        }
        async function dispatch(payload,allowed){
          const key=fingerprint(payload);
          const final=payload.phase==='final';
          if(record.review){
            if(record.review.key!==key||!resolved)throw fail('AI_REPORT_INPUT_CHANGED','待复核的分析内容已变化。');
            const candidate=checkResult(record.review.candidate,allowed);
            delete record.review;
            if(final)finalIssues=resolved;
            return {...candidate,unresolved:resolved.map(row=>row.text)};
          }
          const candidate=await checked(payload,allowed);
          if(candidate===null)return null;
          const rows=collectIssues(candidate,final?parts:[]);
          if(needsReview(rows)){
            await current();
            signal?.throwIfAborted();
            record.review={id:randomUUID(),key,final,candidate,rows};
            update('请在「我的报告」整理未决问题');
            await save(value.path,record);
            throw reviewRequired;
          }
          if(final)finalIssues=rows;
          return candidate;
        }
        let candidate;
        if (!input.evidence.length) {
          candidate={overview:'目前没有可核验的已采纳编码或正式编码。此草稿记录研究范围及证据缺口。',
            findings:[],unresolved:['请补充或采纳与研究问题有关的编码，再生成有证据支持的发现。']};
        } else if (planned.length===1&&planned[0].phase==='final') {
          candidate=await dispatch(planned[0],new Set(planned[0].evidence.map(e=>e.id)));
        }
        if(!candidate){
          while(parts.length<planned.length){
            const payload=planned[parts.length];
            const result=await dispatch(payload,new Set(payload.evidence.map(e=>e.id)));
            if(result===null)continue;
            parts.push(result);
            update('正在整理研究发现');
            await save(value.path,record);
          }
          const {evidence:_evidence,sources:_sources,codes:_codes,...shared}=planned[0];
          let groups=synthesisGroups(value,input,shared,parts);
          while (groups.length>1) {
            const reduced=[];
            for (const group of groups) {
              const key=fingerprint(group);
              const saved=record.reductions?.[key];
              const result=saved??await dispatch({...group,phase:'part'},new Set(group.catalogue.map(item=>item.id)));
              reduced.push(result);
              if (!saved) {
                record={...record,reductions:{...record.reductions,[key]:result}};
                await save(value.path,record);
              }
            }
            groups=synthesisGroups(value,input,shared,reduced);
          }
          candidate=await dispatch(groups[0],new Set(groups[0].catalogue.map(item=>item.id)));
        }
        await current();
        signal?.throwIfAborted();
        update('正在核对并保存草稿',total-1);
        const report=makeReport(value,input,candidate,finalIssues??collectIssues(candidate,[]));
        if(quality){
          const {failed,missing,total,coded}=quality;
          const mode=value.run.protocol.studyMode==='incremental'?'增量研究':'全局研究';
          report.qualityNotes.push(mode+'，共纳入 '+total+' 份资料，其中 '+coded+' 份有正式编码。'+
            (failed?'有 '+failed+' 份存在校验失败或跳过的片段。':'')+
            (missing?'有 '+missing+' 份缺少可核对的本机处理记录。':'')+
            '未编码不能推断为没有相关观点。请复核遗漏和反例。');
          await current();
          signal?.throwIfAborted();
        }
        await save(value.path,{report:{id:randomUUID(),basis:input.basis,workKey,report,evidenceCount:input.evidence.length,
          ...(input.evidence.length&&adapter.modelLabel?{modelLabel:adapter.modelLabel}:{}),
          createdAt:new Date().toISOString()},lastRequestId:args.requestId});
        return get(id);
      };
      try{return await (input.evidence.length&&hosted?model.withSession(work):work(model));}
      catch(error){if(error!==reviewRequired)throw error;}
    } catch(error) {
      if(signal?.aborted)throw signal.reason;
      throw error;
    } finally {active.delete(value.key);}
  }
  const runTaskId=run=>run.autoCodingTaskId??run.id;
  function generate(id,raw,externalSignal,resume=false) {
    const {key}=context(id);
    if(active.has(key)||jobs.has(key))throw fail('AI_REPORT_RUNNING','AI 正在生成草稿。');
    const controller=new AbortController();
    const signal=externalSignal?AbortSignal.any([controller.signal,externalSignal]):controller.signal;
    const job=generateInner(id,raw,signal,resume).then(result=>raw?.assist?result:get(id)).finally(()=>jobs.delete(key));
    jobs.set(key,{controller,job});
    return job;
  }

  async function pause(id) {
    const entry=jobs.get(context(id).key);
    if(entry) {
      entry.controller.abort(fail('AI_CANCELLED','已暂停本次分析。',499));
      try {await entry.job;}
      catch(error){if(error.code!=='AI_CANCELLED')throw error;}
    }
    return get(id);
  }

  async function discard(id) {
    const {key,path}=context(id);
    if(active.has(key))throw fail('AI_REPORT_RUNNING','请先暂停分析。');
    active.add(key);
    try {
      const record=await load(path);
      if(hosted&&record.pending)throw fail('AI_REPORT_RECONCILE','请先核对上次模型请求。');
      if(record.resume)await save(path,{report:record.report,lastRequestId:record.lastRequestId});
    } finally {active.delete(key);}
    return get(id);
  }

  async function reconcile(id) {
    if (!hosted||closing) throw fail('AI_REPORT_UNAVAILABLE','当前无法查询云端回执。');
    const value=context(id);
    if (active.has(value.key)) throw fail('AI_REPORT_RUNNING','请等候当前分析完成。');
    active.add(value.key);
    try {
      const record=await load(value.path);
      if (!record.pending) return {status:'unrecorded'};
      const receipt=await model.withSession(adapter=>adapter.lookupReceipt({taskId:runTaskId(value.run),requestId:record.pending.requestId}));
      if (['settled','released','unrecorded'].includes(receipt.status)) await save(value.path,{...record,pending:null});
      return receipt;
    } finally {active.delete(value.key);}
  }

  async function capture(id,draftId,expectedRevision) {
    const value=context(id);
    if (value.state.project.revision!==expectedRevision) throw fail('REVISION_CONFLICT','项目版本已变化，请刷新后再导出。');
    const record=await load(value.path);
    const current=await inputs(value);
    if (!record.report||record.report.id!==draftId||record.report.basis!==current.basis||
        domain.getState().project.id!==value.state.project.id||domain.getState().project.revision!==expectedRevision) {
      throw fail('AI_REPORT_STALE','AI 草稿或证据版本已变化，请重新分析后再导出。');
    }
    return {portable:domain.exportProject(),snapshot:domain.getAnalysisSnapshot(id),
      run:{...value.run,stage:'ai-draft',reading:[],report:record.report.report},expectedRevision};
  }
  async function removeArtifacts(projectId,runId) {
    const name=fingerprint([projectId,runId])+'.json';
    if ((await artifactFiles(directory)).some(entry=>entry.name===name)) await rm(join(directory,name),{force:true});
  }
  return {removeArtifacts,get,estimate,generate,pause,discard,capture,reconcile,isActive:(projectId,runId)=>active.has(fingerprint([projectId,runId])),async close(){closing=true;for(const {controller} of jobs.values())controller.abort(fail('AI_CANCELLED','分析已停止。',499));await Promise.allSettled([...jobs.values()].map(entry=>entry.job));}};
}
