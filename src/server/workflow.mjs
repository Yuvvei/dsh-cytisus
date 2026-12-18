import {createHash,randomUUID} from 'node:crypto';
import * as fs from 'node:fs/promises';
import {resolve} from 'node:path';
import {fingerprint,APPROVAL_REQUIRED_ACTIONS} from './domain.mjs';
import {assertCodebookCoding,assertCodebookCodeMutation} from './codebook-review.mjs';

const fail=(code,message,status=409)=>Object.assign(new Error(message),{code,status});
const ACTIONS=new Set(['import_document','create_code','update_code','create_case','update_case','assign_case_sources','propose_coding','create_memo','update_memo','rename_project',...APPROVAL_REQUIRED_ACTIONS]);
const retiredMatrixActions = new Set(['create_framework_matrix','update_framework_cell','approve_framework_cell','delete_framework_matrix']);
const containsRetiredMatrix = record => record.operations?.some(item=>retiredMatrixActions.has(item.action));
// Analysis memos are edited by the researcher in the workbench only. DSH no
// longer exposes memo writes; old requests or approved records carrying them
// stay readable but cannot execute.
const agentMemoWriteActions = new Set(['create_memo','update_memo','delete_memo','approve_memo']);
const removedCodingActions = new Set(['update_coding','merge_codings']);
const containsRemovedCoding = record => record.operations?.some(item=>{
  const actions = item.action==='transaction' ? (item.payload?.actions??[]) : [item];
  return actions.some(sub=>removedCodingActions.has(sub?.action));
});
const containsAgentMemoWrite = record => record.operations?.some(item=>{
  const actions = item.action==='transaction' ? (item.payload?.actions??[]) : [item];
  return actions.some(sub=>agentMemoWriteActions.has(sub?.action));
});
const SPECIAL=new Set(['undo','new_project','import_project']);
const SELECTION=new Set(['select_document','select_range']);
const clone=value=>structuredClone(value);

export async function createWorkflow({dataDir,domain}) {
  const directory=resolve(dataDir,'workflow');
  await fs.mkdir(directory,{recursive:true,mode:0o700});
  const info=await fs.lstat(directory);
  if(info.isSymbolicLink()||!info.isDirectory()||!(await fs.realpath(directory)).startsWith((await fs.realpath(dataDir))+'/'))throw fail('UNSAFE_WORKFLOW_DIRECTORY','授权目录必须是工作区内的真实目录。',500);
  const path=resolve(directory,'approvals.json');
  let records=[];
  try {
    const stat=await fs.lstat(path);
    if(stat.isSymbolicLink()||!stat.isFile()||(stat.mode&0o077)!==0||stat.size>64*1024*1024)throw fail('UNSAFE_WORKFLOW_FILE','授权记录必须为权限600且不超过64MiB的普通文件。',500);
    records=JSON.parse(await fs.readFile(path,'utf8'));
    if(!Array.isArray(records)||records.length>2000)throw Error('授权记录数量或结构异常');
  }catch(e){if(e.code!=='ENOENT')throw e;}
  let queue=Promise.resolve();
  const serial=operation=>{const next=queue.then(operation);queue=next.catch(()=>{});return next;};
  // Session state is kept in memory: an unexpected process exit must leave the
  // existing database available for recovery on the next launch.
  let sessionClosing=null,sessionFinished=null;
  const cancelledSessions=new Set();
  const initial=domain.getState();
  const isEmpty=value=>value.project.name==='未命名项目'&&!value.codebookReview&&['documents','codes','codings','suggestions','cases','memos'].every(key=>!value[key]?.length);
  let saved=isEmpty(initial)&&!initial.activity.length?{projectId:initial.project.id,revision:initial.project.revision}:null;
  let projectSource=null;
  const writable=()=>{if(sessionClosing)throw fail('SESSION_CLOSING','工作台正在关闭，请等待或取消关闭后重试。');};
  const sessionInfo=()=>{const p=domain.getProject();return {projectId:p.id,revision:p.revision,dirty:!saved||saved.projectId!==p.id||saved.revision!==p.revision,name:p.name};};
  const persist=async next=>{
    const temp=path+'.'+randomUUID()+'.tmp';
    const serialized=JSON.stringify(next);
    if(Buffer.byteLength(serialized)>64*1024*1024)throw fail('APPROVAL_LIMIT','授权记录超过64MiB，请减少操作批次大小。',413);
    try {
      await fs.writeFile(temp,serialized,{mode:0o600,flag:'wx'});
      await fs.rename(temp,path);
    } catch (error) {
      if (error.code!=='EEXIST' && fs.rm) await fs.rm(temp,{force:true}).catch(()=>{});
      throw error;
    }
    // Readers can run while the queue awaits disk. Only publish durable records.
    records=next;
  };
  async function change(record,fields) {
    const next={...record,...fields};
    await persist(records.map(item=>item===record?next:item));
    return next;
  }
  async function markExecuted(record,execution) {
    await change(record,{status:'executed',executedAt:new Date().toISOString(),execution});
    return clone(execution);
  }
  const state=()=>domain.getState();
  const publicRecord=(record,project=domain.getProject())=>{
    const value=clone(record);
    value.approvalLocation='Cytisus AI 回执 → Agent 操作审批';
    if(['pending','approved'].includes(value.status)&&(containsRetiredMatrix(value)||containsAgentMemoWrite(value)||containsRemovedCoding(value)||value.operations?.some(item=>item.action==='restore_backup')))value.status='unavailable';
    else if(['pending','approved'].includes(value.status)){
      if(Date.parse(value.expiresAt)<=Date.now())value.status='expired';
      else if(project.id!==value.projectId||project.revision!==value.revision)value.status='stale';
    }
    return value;
  };
  const find=id=>{const r=records.find(item=>item.id===id);if(!r)throw fail('APPROVAL_NOT_FOUND','找不到此授权申请。',404);return r;};
  const asDispatch=ops=>ops.length===1?ops[0]:{action:'transaction',payload:{actions:ops}};
  async function mutate(action,payload,context) {
    return domain.dispatch(action,payload,context);
  }
  async function request({operations,title='Agent 操作申请',requestId,expectedRevision},renewedFrom) {
    if(!Array.isArray(operations)||!operations.length||operations.length>100)throw fail('INVALID_OPERATIONS','操作清单必须包含1至100项。',400);
    if(typeof title!=='string'||!title.trim()||title.length>200)throw fail('INVALID_TITLE','申请标题需1至200字符。',400);
    if(requestId!==undefined&&(typeof requestId!=='string'||!requestId.length||requestId.length>200))throw fail('INVALID_REQUEST_ID','请求ID需1至200字符。',400);
    if(Buffer.byteLength(JSON.stringify(operations))>4*1024*1024)throw fail('APPROVAL_TOO_LARGE','操作申请最多4MiB，请分批。',413);
    const ops=operations.map(item=>{
      if(!item||Object.keys(item).some(key=>!['action','payload'].includes(key))||!ACTIONS.has(item.action)||item.action==='transaction')throw fail('INVALID_ACTION','申请含不支持或嵌套的动作。',400);
      const payload=item.payload??{};
      if(!payload||typeof payload!=='object'||Array.isArray(payload))throw fail('INVALID_PAYLOAD','操作参数必须为对象。',400);
      return {action:item.action,payload:clone(payload)};
    });
    if(ops.some(item=>agentMemoWriteActions.has(item.action)))throw fail('MEMO_AGENT_WRITE_REMOVED','Agent 不能创建、修订、发布或删除分析备忘录；请由研究者在Cytisus工作台直接编辑。',403);
    if(ops.length>1&&ops.some(item=>SPECIAL.has(item.action)))throw fail('INVALID_OPERATIONS','项目替换或撤销必须单独申请。',400);
    const current=state();
    if(expectedRevision!==undefined&&expectedRevision!==current.project.revision)throw fail('REVISION_CONFLICT','项目已更新，请重新读取状态后申请。');
    const inputHash=fingerprint({operations:ops,title});
    const prior=requestId&&records.find(r=>r.requestId===requestId&&r.projectId===current.project.id);
    if(prior){if(prior.inputHash!==inputHash)throw fail('REQUEST_ID_CONFLICT','此申请ID已用于其他操作。');return {approvalRequired:true,approval:publicRecord(prior)};}
    for(const {action,payload} of ops){
      if(action==='apply_coding'||action==='propose_coding')assertCodebookCoding(current.codebookReview,current.codes,payload.codeId);
      if(action==='create_code'||action==='update_code')assertCodebookCodeMutation(current.codebookReview);
    }
    const actual=ops;
    const impact=await domain.previewActions(actual);
    const excerpts=[],entities=[],warnings=[];
    const addExcerpt=(reference,kind)=>{
      if(excerpts.length>=50)return;
      const doc=domain.getDocument(reference.documentId);
      const key=kind+':'+doc.id+':'+reference.start+':'+reference.end;
      if(excerpts.some(e=>e.key===key))return;
      excerpts.push({key,kind,documentId:doc.id,name:doc.name,start:reference.start,end:reference.end,quote:doc.text.slice(reference.start,reference.end).slice(0,400),sha256:doc.sha256});
    };
    for(const item of actual){
      const p=item.payload;
      if(p.documentId&&Number.isInteger(p.start)&&Number.isInteger(p.end))addExcerpt(p,'拟写入范围');
      const addSceneEvidence=(id)=>{
        const scene=current.scenes?.find(entry=>entry.id===id);
        if(!scene)return;
        entities.push({kind:'访谈场景',id:scene.id,title:scene.title,status:scene.status});
        if(scene.status!=='stale')addExcerpt(scene.anchor,'场景原文');
        for(const note of scene.notes){
          if(note.anchor&&!note.stale)addExcerpt(note.anchor,'关联现场记录');
          if(note.memoId)entities.push({kind:'已固定备忘录',id:note.memoId,title:note.memoTitle,body:note.memoText.slice(0,2000),revision:note.memoRevision});
        }
      };
      if(item.action==='save_scene'){
        entities.push({kind:'拟保存访谈场景',title:p.title,conditions:p.conditions??[],status:p.status??'confirmed'});
        addExcerpt(p.anchor,'拟保存场景');
        for(const note of p.notes??[]){
          if(note.anchor&&!note.stale)addExcerpt(note.anchor,'拟关联现场记录');
          if(note.memoId){
            const memo=current.memos.find(entry=>entry.id===note.memoId);
            if(memo)entities.push({kind:'拟关联备忘录',id:memo.id,title:memo.title,body:memo.body.slice(0,2000)});
          }
        }
      }
      if(item.action==='remove_scene')addSceneEvidence(p.id);
      if(item.action==='save_scene_comparison'||item.action==='remove_scene_comparison'){
        const comparison=item.action==='save_scene_comparison'?p:current.sceneComparisons?.find(entry=>entry.id===p.id);
        if(comparison){
          entities.push({kind:'场景对读',title:comparison.question,outcome:comparison.outcome,reason:comparison.reason});
          for(const id of comparison.sceneIds)addSceneEvidence(id);
          for(const side of [comparison.left,comparison.right])if(side?.documentId&&comparison.status!=='stale')addExcerpt(side,'对读证据');
        }
      }
      if(p.sceneBasis)addSceneEvidence(p.sceneBasis.sceneId);
      const ids=new Set([...(Array.isArray(p.ids)?p.ids:[]),...(p.id?[p.id]:[])]);
      const linked=current.codings.filter(c=>ids.has(c.id)||(['merge_codes','delete_code'].includes(item.action)&&c.codeId===p.id));
      for(const reference of linked)addExcerpt(reference,'现有正式引用');
      for(const suggestion of current.suggestions.filter(s=>ids.has(s.id)))addExcerpt(suggestion,'待审核建议');
      for(const code of current.codes.filter(c=>[p.id,p.intoId,p.codeId,p.targetId].includes(c.id)))entities.push({kind:'编码',id:code.id,name:code.name,description:code.description});
      const memo=(current.memos??[]).find(m=>m.id===p.id);
      if(memo){entities.push({kind:'备忘录',id:memo.id,title:memo.title,status:memo.status,body:memo.body.slice(0,2000),citationCount:memo.citations.length});for(const citation of memo.citations)addExcerpt(citation,'备忘录证据');}
      const caseItem=current.cases.find(c=>c.id===(p.caseId??p.id));
      if(caseItem&&!entities.some(entity=>entity.kind==='案例'&&entity.id===caseItem.id))entities.push({kind:'案例',id:caseItem.id,name:caseItem.name,sourceCount:caseItem.sourceIds.length});
      if(item.action==='undo')entities.push({kind:'待撤销操作',...domain.getUndoInfo()});
      if(item.action==='import_project')entities.push({kind:'恢复目标项目',name:p.project.project.name,documentCount:p.project.documents.length});
    }
    let kept=records;
    if(records.length>=2000){
      const retained=records.filter(r=>['pending','approved'].includes(publicRecord(r,current.project).status));
      kept=[...records.filter(r=>!retained.includes(r)).slice(-1500),...retained];
      if(kept.length>=2000)throw fail('APPROVAL_LIMIT','授权申请过多，请先完成或拒绝待处理申请。',413);
    }
    const record={id:randomUUID(),projectId:current.project.id,projectName:current.project.name,revision:current.project.revision,title:title.trim(),operations:ops,operationsSha256:fingerprint(actual),inputHash,requestId,status:'pending',requestedBy:'DSH Agent',createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+30*60*1000).toISOString(),impact:{...impact,warnings:[...(impact.warnings??[]),...warnings],excerpts,entities},...(renewedFrom?{renewedFrom}:{})};
    await persist([...kept,record]);
    return {approvalRequired:true,approval:publicRecord(record)};
  }
  function approvalForCurrent(id) {
    const record=find(id);
    if(record.projectId!==domain.getProject().id)throw fail('APPROVAL_NOT_FOUND','当前项目没有此授权申请。',404);
    return record;
  }
  async function renew(id,expectedRevision) {
    const record=approvalForCurrent(id),current=state();
    const next=records.find(item=>item.renewedFrom===id);
    if(next&&record.revision===expectedRevision)return publicRecord(next);
    if(current.project.revision!==expectedRevision||record.revision!==expectedRevision)throw fail('REVISION_CONFLICT','项目版本已变化。复核当前待审建议后重新申请。');
    if(publicRecord(record).status!=='expired')throw fail('APPROVAL_NOT_RENEWABLE','只有已过期的编码建议审批可以续期。');
    if(!record.operations.some(item=>item.action==='accept_suggestions')||record.operations.some(item=>!['accept_suggestions','rename_project'].includes(item.action)))throw fail('APPROVAL_NOT_RENEWABLE','请重新核对并申请其他类型的操作。');
    if(domain.getRequestResult('agent-approved','approval:'+id))throw fail('APPROVAL_NOT_RENEWABLE','原操作已有执行记录，请核对执行结果。');
    if(records.some(item=>item.projectId===current.project.id&&['pending','approved'].includes(publicRecord(item,current.project).status)))throw fail('APPROVAL_PENDING_FREEZE','当前项目已有未结束的审批。');
    const result=await request({operations:record.operations,title:record.title,expectedRevision},id);
    return result.approval;
  }
  async function execute(id) {
    const record=find(id);
    if(record.status==='executed')return clone(record.execution);
    if(record.operations?.some(item=>item.action==='restore_backup'))throw fail('BACKUP_FEATURE_REMOVED','备份恢复功能已移除，旧申请无法执行；可在授权面板拒绝该申请。',410);
    const key='approval:'+record.id;
    const cached=domain.getRequestResult('agent-approved',key);
    if(cached){
      return markExecuted(record,{result:cached.result,revision:domain.getProject().revision,replayed:true});
    }
    if(containsRetiredMatrix(record))throw fail('MATRIX_FEATURE_REMOVED','案例 × 主题矩阵已移除。请重新申请仍需要的其他操作。',410);
    if(containsRemovedCoding(record))throw fail('CODING_ACTION_REMOVED','引用修订与合并功能已移除；旧申请无法执行，可在授权面板拒绝该申请。',410);
    if(containsAgentMemoWrite(record))throw fail('MEMO_AGENT_WRITE_REMOVED','Agent 不能编辑分析备忘录；旧申请无法执行，可在授权面板拒绝该申请。',410);
    const actual=record.operations,dispatch=asDispatch(actual);
    if(fingerprint(actual)!==record.operationsSha256)throw fail('APPROVAL_CHANGED','获批操作发生变化，请重新申请。');
    if(publicRecord(record).status!=='approved')throw fail('APPROVAL_REQUIRED','操作尚未被用户批准，或版本已变化/授权已过期。请在Cytisus授权面板审核。',403);
    let result;
    try{
      result=await mutate(dispatch.action,dispatch.payload,{channel:'agent-approved',actor:'DSH Agent（本机用户已批准）',expectedRevision:record.revision,requestId:key,approval:{id:record.id,projectId:record.projectId,revision:record.revision,operationsSha256:record.operationsSha256}});
    } catch(error) {
      await change(record,{status:'failed',failure:{code:error.code??'EXECUTION_FAILED',message:error.message}});
      throw error;
    }
    // The SQLite commit has succeeded. A failed receipt write is recoverable
    // via the request id above and must not label the operation as failed.
    if(SPECIAL.has(dispatch.action))projectSource=null;
    return markExecuted(record,{result:result.result,revision:result.state.project.revision,replayed:result.replayed??false});
  }
  return {
    runMutation:(action,payload,context)=>serial(async()=>{
      writable();
      if(context.channel==='agent'&&!context.researchWrite&&(agentMemoWriteActions.has(action)||(action==='transaction'&&Array.isArray(payload?.actions)&&payload.actions.some(item=>agentMemoWriteActions.has(item?.action)))))throw fail('MEMO_AGENT_WRITE_REMOVED','Agent 不能创建、修订、发布或删除分析备忘录；请由研究者在Cytisus工作台直接编辑。',403);
      if(context.channel==='agent'&&APPROVAL_REQUIRED_ACTIONS.has(action))return {state:state(),result:await request({operations:[{action,payload}],title:'Agent：'+action,requestId:context.requestId,expectedRevision:context.expectedRevision})};
      const result=await mutate(action,payload,context);
      if(!result.replayed&&SPECIAL.has(action)){
        projectSource=action==='import_project'&&context.channel==='ui'&&context.sourceFileSha256
          ?{fileSha256:context.sourceFileSha256,sourceRevision:payload.project.project.revision,openedRevision:result.state.project.revision}
          :null;
      }
      if(!result.replayed&&((action==='new_project'&&isEmpty(result.state))||(action==='import_project'&&context.channel==='ui'))){const p=result.state.project;saved={projectId:p.id,revision:p.revision};}
      return result;
    }),
    request:input=>serial(()=>{writable();return request(input);}),
    list:()=>{
      const project=domain.getProject();
      return records.filter(item=>item.projectId===project.id).map(item=>publicRecord(item,project)).reverse();
    },
    getApproval:id=>publicRecord(approvalForCurrent(id)),
    renew:(id,expectedRevision)=>serial(()=>{writable();return renew(id,expectedRevision);}),
    projectIdentity:()=>{
      const current=state();
      const documents=current.documents.map(({id,sha256})=>[id,sha256]).sort(([a],[b])=>Buffer.compare(Buffer.from(a),Buffer.from(b)));
      return {project:current.project,source:projectSource,empty:isEmpty(current),documentCount:documents.length,documentsSha256:createHash('sha256').update(JSON.stringify(documents)).digest('hex')};
    },
    approve:(id,expectedRevision)=>serial(async()=>{
      writable();
      const record=find(id),current=state();
      if(expectedRevision!==current.project.revision||publicRecord(record).status!=='pending')throw fail('REVISION_CONFLICT','申请已失效或项目版本变化，请重新申请并审核。');
      return publicRecord(await change(record,{
        status:'approved',approvedBy:'本机用户',approvedAt:new Date().toISOString(),
        expiresAt:new Date(Date.now()+10*60*1000).toISOString(),
      }));
    }),
    reject:id=>serial(async()=>{
      writable();
      const record=find(id);
      if(record.projectId!==domain.getProject().id||!['pending','approved','stale','expired','unavailable'].includes(publicRecord(record).status))
        throw fail('INVALID_APPROVAL_STATE','该申请当前不能拒绝。');
      return publicRecord(await change(record,{status:'rejected',rejectedAt:new Date().toISOString()}));
    }),
    execute:id=>serial(()=>{writable();return execute(id);}),
    prepareSession:sessionId=>serial(()=>{
      if(cancelledSessions.has(sessionId))throw fail('SESSION_CANCELLED','该关闭请求已经取消。');
      if(sessionFinished){if(sessionFinished.id!==sessionId)throw fail('SESSION_FINISHED','工作台已结束。');return sessionFinished.result;}
      if(sessionClosing&&sessionClosing!==sessionId)throw fail('SESSION_CLOSING','另一关闭请求正在进行。');
      sessionClosing=sessionId;return sessionInfo();
    }),
    cancelSession:sessionId=>serial(()=>{
      if(sessionFinished)throw fail('SESSION_FINISHED','工作台已结束，无法取消关闭。');
      if(sessionClosing&&sessionClosing!==sessionId)throw fail('SESSION_CLOSING','不能取消其他关闭请求。');
      cancelledSessions.add(sessionId);sessionClosing=null;return sessionInfo();
    }),
    markSessionSaved:({projectId,revision})=>serial(()=>{
      if(sessionFinished)throw fail('SESSION_FINISHED','工作台已结束。');
      const p=domain.getProject();
      if(projectId!==p.id||revision!==p.revision)throw fail('REVISION_CONFLICT','工作区在保存期间已变化，请重新保存。');
      saved={projectId,revision};return sessionInfo();
    }),
    finishSession:(sessionId,{keepProject=false}={})=>serial(async()=>{
      if(sessionFinished){if(sessionFinished.id!==sessionId)throw fail('SESSION_FINISHED','工作台已结束。');return sessionFinished.result;}
      if(!sessionClosing||sessionClosing!==sessionId)throw fail('SESSION_NOT_CLOSING','请先准备关闭工作台。');
      if(!keepProject){
        const result=await domain.resetSession();
        projectSource=null;
        saved={projectId:result.project.id,revision:result.project.revision};
      }
      sessionFinished={id:sessionId,result:sessionInfo()};return sessionFinished.result;
    }),
    close:()=>queue,
  };
}
