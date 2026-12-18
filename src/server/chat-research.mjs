import {createHash, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {copyFile, lstat, mkdir, readFile, realpath, rename, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from 'zod';
import {createDomain} from './domain.mjs';
import {createWorkflow} from './workflow.mjs';
import {createResearchManager} from './research.mjs';
import {parseDocument} from './imports.mjs';
import {draftCodebookReview} from './codebook-review.mjs';
import {researchProtocolSchema, updateResearchRunSchema} from './research-schema.mjs';
import {reportEvidenceIndex} from '../shared/report-evidence.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const fail = (code, message, status = 409) => Object.assign(new Error(message), {code, status});
const revision = z.int().nonnegative();
const options = z.strictObject({
  projectName: z.string().trim().min(1).max(150),
  question: researchProtocolSchema.shape.question,
  analysisUnit: researchProtocolSchema.shape.analysisUnit,
  maxCodes: z.int().min(1).max(100),
});
const relativeLink = id => '/?panel=approvals&chatId='+id;
const approvalTitle = '采纳本任务全部编码建议';
const deliveredNames = ['研究分析报告.docx', '研究项目.cytis', '报告引文索引.csv'];

async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

async function saveJson(path, value) {
  const temporary = path+'.'+randomUUID()+'.tmp';
  await writeFile(temporary, JSON.stringify(value), {mode:0o600, flag:'wx'});
  try { await rename(temporary, path); }
  finally { await rm(temporary, {force:true}); }
}

async function privateDirectory(path) {
  await mkdir(path, {mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error;});
  if (!(await lstat(path)).isDirectory()) throw fail('UNSAFE_CHAT_DIRECTORY', '聊天任务目录必须是普通目录。');
}

function parse(schema, value) {
  const result = schema.safeParse(value);
  if (!result.success) throw fail('INVALID_CHAT_INPUT', '请检查聊天研究参数。'+result.error.issues.map(issue=>issue.path.join('.')).join('、'), 422);
  return result.data;
}

export async function deliverResearchDesktop({directory, captured, projectName, desktopDir}) {
  const receiptFile = join(directory,'delivery.json');
  const existing = await readJson(receiptFile);
  if (existing) return existing;
  if (!desktopDir) throw fail('DESKTOP_UNAVAILABLE','桌面目录尚未配置。');
  const desktop = await realpath(desktopDir).catch(()=>null);
  if (!desktop || !(await lstat(desktopDir)).isDirectory()) throw fail('DESKTOP_UNAVAILABLE','找不到可用的桌面目录。');
  const {exportResearchToolkit} = await import('./toolkit.mjs');
  const toolkit = await exportResearchToolkit({dataDir:directory,...captured,reportStyle:'full'});
  const timestamp = new Intl.DateTimeFormat('sv-SE', {year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date());
  const date = timestamp.replace(/-/g,'').replace(' ','-').replace(':','');
  const name = [...projectName.replace(/[\\/:*?"<>|\p{C}]/gu,'_')].slice(0,32).join('');
  const stem = 'Cytisus_'+name+'_'+date;
  const planFile = join(directory,'delivery-plan.json');
  let plan = await readJson(planFile);
  if (!plan) {
    for (let suffix=1; suffix<=1000; suffix++) {
      const path = join(desktop,suffix===1?stem:stem+'-'+suffix);
      try { await mkdir(path,{mode:0o700}); }
      catch (error) {
        if(error.code==='EEXIST')continue;
        throw fail('DESKTOP_WRITE_FAILED','无法在桌面创建交付文件夹。');
      }
      const {dev,ino} = await lstat(path);
      plan = {path,dev,ino};
      await saveJson(planFile,plan);
      break;
    }
  }
  if (!plan) throw fail('DESKTOP_NAME_EXHAUSTED','桌面同名文件夹过多，无法分配新目录。');
  const info = await lstat(plan.path).catch(()=>null);
  if (!info?.isDirectory() || info.dev!==plan.dev || info.ino!==plan.ino || await realpath(plan.path)!==plan.path) {
    throw fail('DESKTOP_FOLDER_CHANGED','桌面目标文件夹已移动或被替换。请恢复该文件夹后重试。');
  }
  const files = [];
  for (const filename of deliveredNames) {
    const item = toolkit.files.find(file=>file.name===filename);
    if (!item) throw fail('CHAT_EXPORT_INCOMPLETE','工具包缺少 '+filename+'。');
    const destination = join(plan.path,filename);
    try { await copyFile(item.path,destination,constants.COPYFILE_EXCL); }
    catch (error) {
      if (error.code!=='EEXIST') throw fail('DESKTOP_WRITE_FAILED','桌面复制未完成。应用内工具包已保留，可重试交付。');
    }
    if (!(await lstat(destination)).isFile() || hash(await readFile(destination))!==item.sha256) {
      throw fail('CHAT_EXPORT_INTEGRITY','桌面已有同名文件且内容不同，请移走该文件后重试。');
    }
    files.push({name:filename,path:destination,sha256:item.sha256,bytes:item.bytes});
  }
  const receipt = {path:plan.path,files,revision:toolkit.revision,snapshotSha256:toolkit.snapshotSha256,
    codebookCount:(captured.portable.researchLayers?.find(layer=>layer.runId===captured.run.id)??captured.portable).codes.length,
    codingCount:captured.snapshot.references.filter(item=>captured.run.protocol.sourceIds.includes(item.sourceId)).length,
    citationCount:reportEvidenceIndex(captured.run.report,captured.run.protocol.sourceIds).size};
  await saveJson(receiptFile,receipt);
  return receipt;
}


export function createChatResearch({dataDir, desktopDir}) {
  const root = join(dataDir, 'chat-research');
  const queues = new Map();
  let closing = false;
  const serial = (id, operation) => {
    if (closing) throw fail('CHAT_CLOSING', '聊天研究服务正在关闭。', 503);
    const next = (queues.get(id) ?? Promise.resolve()).catch(()=>{}).then(operation);
    queues.set(id, next);
    const release = () => { if (queues.get(id) === next) queues.delete(id); };
    next.then(release, release);
    return next;
  };

  async function withJob(directory, operation) {
    const domain = createDomain({dataDir:directory});
    let workflow;
    try {
      workflow = await createWorkflow({dataDir:directory, domain});
      return await operation(domain, workflow, createResearchManager({domain, workflow}));
    } finally {
      try { await workflow?.close(); } finally { domain.close(); }
    }
  }

  async function stage({name, base64, ...raw}) {
    const configuration = parse(options, raw);
    const source = {name, base64};
    const parsed = await parseDocument(source, {dataDir});
    const id = hash(JSON.stringify([parsed.name, parsed.originalSha256, configuration]));
    return serial(id, async()=>{
      await privateDirectory(root);
      const directory = join(root,id);
      await privateDirectory(directory);
      const file = join(directory,'intake.json');
      if (!(await readJson(file))) {
        const {text,originalBytes,...metadata} = parsed;
        await saveJson(join(directory,'source.json'),source);
        await saveJson(file, {configuration,metadata});
      }
      return {id,approvalPath:relativeLink(id),name:parsed.name,length:parsed.length,sha256:parsed.sha256,originalSha256:parsed.originalSha256,revision:0};
    });
  }


  async function handle(id, action, input, {ui, listing=false}={}) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw fail('CHAT_NOT_FOUND','找不到聊天研究任务。',404);
    if (['approve-codebook','adopt','confirm','reject'].includes(action) && !ui) {
      throw fail('HUMAN_CONFIRMATION_REQUIRED','此操作须由研究者在 Cytisus 审批页确认。',403);
    }
    return serial(id, async()=>{
      const directory = join(root,id);
      const intake = await readJson(join(directory,'intake.json'));
      if (!intake) throw fail('CHAT_NOT_FOUND','找不到聊天研究任务。',404);
      const draftFile = join(directory,'draft.json');
      const draft = await readJson(draftFile);
      const {configuration,metadata} = intake;
      const getSource = () => readJson(join(directory,'source.json'));
      const approvalPath = relativeLink(id);
      if (action==='read') {
        const {start=0,length=12000} = parse(z.strictObject({start:revision.optional(),length:z.int().min(1).max(30000).optional()}),input);
        const {text} = await parseDocument(await getSource(),{dataDir});
        if (start>text.length) throw fail('INVALID_RANGE','读取起点超出正文。',422);
        let end = Math.min(start+length,text.length);
        const split = offset => offset>0 && offset<text.length && /[\uD800-\uDBFF]/.test(text[offset-1]) && /[\uDC00-\uDFFF]/.test(text[offset]);
        if (split(start)) throw fail('INVALID_RANGE','读取起点切开了一个字符。',422);
        if (split(end)) end += 1;
        return {id,start,end,text:text.slice(start,end),hasMore:end<text.length,...metadata,revision:0};
      }
      if (!draft && action==='status') return {id,approvalPath,configuration,source:metadata,phase:'intake',revision:0};
      return withJob(directory, async(domain,workflow,research)=>{
        const state = domain.getState();
        const rev = state.project.revision;
        const doc = state.documents[0];
        const memoId = (doc && research.list().items[0]?.id) || null;
        const run = memoId ? research.read(memoId) : null;
        const receipt = await readJson(join(directory,'delivery.json'));
        const approval = workflow.list().find(item=>item.title===approvalTitle && (
          ['pending','approved','executed'].includes(item.status) || domain.getRequestResult('agent-approved','approval:'+item.id)
        ));
        const delivered = Boolean(receipt);
        const confirmed = run?.stage==='ready' && run.memoStatus==='approved';
        const adopted = approval && (approval.status==='executed' || Boolean(domain.getRequestResult('agent-approved','approval:'+approval.id)));
        const phase = delivered?'delivered':confirmed?'delivery-pending':run?.stage==='synthesizing'||run?.stage==='ready'?'report-review':
          adopted?'report-writing':approval?'coding-review':run?'coding':draft?.rejected?'rejected':draft?'codebook-review':'intake';
        if (action==='status') {
          const {codingOffset=0} = parse(z.strictObject({codingOffset:revision.optional()}),input);
          return {id,revision:rev,approvalPath,phase,configuration,source:metadata,
            ...(doc?{documentId:doc.id}:{}),...(run?{runId:run.id}:{}),...(receipt?{receipt}:{}),
            ...(ui && phase==='codebook-review'?{draft:draft.input,generation:draft.generation}:{}),
            ...(run&&!listing?{codes:state.codes,...(!ui?{
              codings:state.codings.slice(codingOffset,codingOffset+100),codingCount:state.codings.length,
              nextCodingOffset:codingOffset+100<state.codings.length?codingOffset+100:null,
            }:{})}:{}),
            ...(ui && approval && phase==='coding-review'?{approvalId:approval.id,suggestions:state.suggestions.filter(item=>item.status==='pending')}:{}),
            ...(ui && run && phase==='report-review'?{report:run.report}:{}),
          };
        }
        if (action==='submit-codebook') {
          if (input.expectedRevision!==rev) throw fail('REVISION_CONFLICT','聊天项目版本已变化。');
          if (doc) throw fail('CHAT_CODEBOOK_FIXED','聊天任务码本已批准。');
          const {expectedRevision,requestId,...candidate} = input;
          const checked = draftCodebookReview(null,[],candidate,'DSH Agent');
          if (checked.items.length>configuration.maxCodes) throw fail('CHAT_CODE_LIMIT','码本共有 '+checked.items.length+' 条，超过上限 '+configuration.maxCodes+'。',422);
          const levels = new Map();
          const siblings = new Set();
          for (const item of checked.items) {
            const level = 1+(levels.get(item.parentKey)??0);
            if (level>3) throw fail('CHAT_CODE_DEPTH','内容分析首版最多支持三级码本。',422);
            const sibling = JSON.stringify([item.parentKey??null,item.name.normalize('NFKC').toLowerCase()]);
            if (siblings.has(sibling)) throw fail('CHAT_CODE_DUPLICATE','同一层级下存在重复的编码名称。',422);
            siblings.add(sibling);
            levels.set(item.key,level);
          }
          const {text} = await parseDocument(await getSource(),{dataDir});
          for (const item of checked.items) {
            if (item.example && !text.includes(item.example)) throw fail('INVALID_CHAT_EXAMPLE','码本示例须逐字来自本任务资料。',422);
            if (item.examples?.length) throw fail('INVALID_CHAT_EXAMPLE','首次码本审核请使用 example 提供逐字示例。',422);
          }
          const normalized = {title:checked.title,items:checked.items};
          if (draft && !draft.rejected && JSON.stringify(draft.input)!==JSON.stringify(normalized)) {
            throw fail('CHAT_REVIEW_PENDING','已提交的草案须由研究者退回后才能替换。');
          }
          if (!draft || draft.rejected) await saveJson(draftFile,{input:normalized,generation:randomUUID()});
          return {id,status:'pending',itemCount:checked.items.length,revision:rev,approvalPath};
        }
        if (action==='approve-codebook' || action==='reject') {
          if (!draft || draft.generation!==input.generation || draft.rejected || (phase!=='codebook-review' && (action==='reject'||phase!=='coding'))) {
            throw fail('CHAT_REVIEW_CHANGED','待审草案已变化，请重新核对。');
          }
          if (action==='reject') {
            await saveJson(draftFile,{...draft,rejected:true});
            return {id,phase:'rejected',revision:rev};
          }
          if (input.expectedRevision!==rev) throw fail('REVISION_CONFLICT','聊天项目版本已变化。');
          const result = doc ?? (await workflow.runMutation('approve_chat_codebook',{name:configuration.projectName,source:await getSource(),draft:draft.input},
            {channel:'ui',actor:'本机用户',expectedRevision:rev,requestId:'chat-codebook:'+id,chatResearchWrite:true})).result;
          const task = run ?? await research.create({title:configuration.projectName,protocol:{method:'content-analysis',approach:'inductive',
            sourceIds:[result.id],question:configuration.question,analysisUnit:configuration.analysisUnit},requestId:'chat-run:'+id},{channel:'ui',actor:'本机用户'});
          return {id,phase:'coding',runId:task.id,revision:task.revision};
        }
        if (!run) throw fail('CHAT_CODEBOOK_REQUIRED','请先由研究者批准码本。');
        if (action==='propose' || action==='propose-batch') {
          if (phase!=='coding') throw fail('CHAT_CODING_CLOSED','编码申请已提交，不能再加建议。');
          if (state.codes.length>configuration.maxCodes) throw fail('CHAT_CODE_LIMIT','当前码本超过上限。');
          const {requestId,expectedRevision,...body} = input;
          const proposals = action==='propose' ? [body] : body.proposals;
          if (!Array.isArray(proposals) || !proposals.length || proposals.length>100 || proposals.some(payload=>
            payload?.documentId!==doc.id || typeof payload.quote!=='string' || typeof payload.rationale!=='string' ||
            !payload.rationale.trim() || payload.sceneBasis!==undefined)) {
            throw fail('INVALID_CHAT_CODING','每批须包含 1 至 100 条本任务的逐字引文及理由。',422);
          }
          const operations = proposals.map(payload=>({action:'propose_coding',payload}));
          const context = {channel:'agent',actor:'DSH Agent',expectedRevision,requestId,chatResearchWrite:true};
          // A proposal-only transaction is scoped here so it cannot submit any formal writes.
          const result = action==='propose' ? await workflow.runMutation('propose_coding',body,context) :
            await workflow.runMutation('chat_propose_batch',{actions:operations},context);
          return {...(action==='propose'?{suggestion:result.result}:{suggestions:result.result}),revision:result.state.project.revision};
        }
        if (action==='submit-codings') {
          if (phase==='coding-review') return {id,phase,revision:rev,approvalId:approval.id,approvalPath};
          if (phase!=='coding') throw fail('CHAT_CODING_CLOSED','当前阶段不能提交编码。');
          if (input.expectedRevision!==rev) throw fail('REVISION_CONFLICT','建议列表已变化，请重新读取版本。');
          const pending = state.suggestions.filter(item=>item.status==='pending');
          const operations = [];
          for (let i=0;i<pending.length;i+=500) operations.push({action:'accept_suggestions',payload:{ids:pending.slice(i,i+500).map(item=>item.id)}});
          // A valid no-match analysis still has a human decision before the report.
          if (!operations.length) operations.push({action:'rename_project',payload:{name:state.project.name}});
          const result = await workflow.request({title:approvalTitle,operations,expectedRevision:rev,requestId:randomUUID()});
          return {id,phase:'coding-review',revision:rev,approvalId:result.approval.id,codingCount:pending.length,approvalPath};
        }
        if (action==='adopt') {
          if (phase!=='coding-review' || input.approvalId!==approval.id || input.expectedRevision!==rev) throw fail('CHAT_REVIEW_CHANGED','编码审批版本已变化。');
          if (approval.status==='pending') await workflow.approve(approval.id,rev);
          const result = await workflow.execute(approval.id);
          return {id,phase:'report-writing',revision:result.revision};
        }
        if (action==='report') {
          if (!adopted || confirmed || delivered || !['report-writing','report-review'].includes(phase) || input.stage!=='synthesizing' || input.id!==run.id || !input.report) {
            throw fail('HUMAN_CONFIRMATION_REQUIRED','仅可在采纳编码后提交报告草稿；正式确认须通过审批页。',403);
          }
          if (input.expectedRevision!==rev) throw fail('REVISION_CONFLICT','报告版本已变化，请回读后重试。');
          if (input.report.methodReview || input.report.sceneComparisonIds?.length) throw fail('CHAT_METHOD_UNSUPPORTED','聊天首版仅支持内容分析。',422);
          const edited = await research.update(parse(updateResearchRunSchema,input),{channel:'agent',actor:'DSH Agent'});
          return {id,phase:'report-review',revision:edited.revision,approvalPath};
        }
        if (action==='confirm' || action==='deliver') {
          if (receipt) return {id,phase:'delivered',revision:rev,receipt};
          if (input.expectedRevision!==rev) throw fail('REVISION_CONFLICT','报告版本已变化，请重新核对。');
          if (action==='confirm' && phase==='report-review' && adopted) {
            if (state.codes.length>configuration.maxCodes) throw fail('CHAT_CODE_LIMIT','当前码本超过上限。');
            await research.update({id:run.id,stage:'ready',expectedRevision:rev},{channel:'ui',actor:'本机用户'},{confirmChatReport:true});
          } else if (!confirmed) throw fail('HUMAN_CONFIRMATION_REQUIRED','请先由研究者在审批页确认报告。',403);
          const captured = research.capture(run.id,domain.getState().project.revision);
          if (captured.portable.codes.length>configuration.maxCodes) throw fail('CHAT_CODE_LIMIT','当前码本超过上限。');
          const result = await deliverResearchDesktop({directory,captured,projectName:configuration.projectName,desktopDir});
          return {id,phase:'delivered',revision:result.revision,receipt:result};
        }
        throw fail('CHAT_ACTION_NOT_FOUND','不支持的聊天研究操作。',404);
      });
    });
  }

  async function list() {
    const {readdir} = await import('node:fs/promises');
    const ids = await readdir(root).catch(error=>{if(error.code==='ENOENT')return [];throw error;});
    const items = [];
    for (const id of ids.filter(value=>/^[a-f0-9]{64}$/.test(value))) {
      const item = await handle(id,'status',{}, {listing:true}).catch(error=>{if(error.code!=='CHAT_NOT_FOUND')throw error;});
      if (item) items.push(item);
    }
    return items;
  }

  return {stage, handle, list, close: async()=>{closing=true; await Promise.allSettled(queues.values());}};
}
