import {parseResearchRunBody} from './research-schema.mjs';

const fail=(code,message,status=409)=>Object.assign(new Error(message),{code,status});
const manualActions=new Set(['create_code','update_code','delete_code','apply_coding','remove_coding','claim_history']);

// Called only after the HTTP adapter has required the workbench channel.
export function createTaskCoding({domain,research,autoCoding,workflow}) {
  function taskState(id) {
    const state=domain.getState(id);
    if (!research.read(id,state).isolatedCodebook) throw fail('RESEARCH_SCOPE_INVALID','此任务使用项目历史编码。');
    return state;
  }

  function read(id) {
    const {project,codes,codings,suggestions,codebookReview}=taskState(id);
    const versions=domain.getResearchCodebookHistory(id);
    return {result:{codes,codings,suggestions,codebookReview,versions},revision:project.revision};
  }

  function write(id,{action,payload,expectedRevision,codebookVersionId}) {
    const {project,codebookReview}=taskState(id);
    if (!manualActions.has(action)||(codebookReview?.id??null)!==(codebookVersionId??null)||
        (action==='claim_history'&&codebookReview?.status!=='approved')||expectedRevision!==project.revision) {
      throw fail('RESEARCH_SCOPE_INVALID','编码操作需绑定当前研究项目和码本版本。');
    }
    return workflow.runMutation(action,payload,{channel:'ui',actor:'本机用户',expectedRevision,researchRunId:id});
  }

  async function history(id,documentId,offset) {
    const current=domain.getState(),run=research.read(id,current);
    if (!run.isolatedCodebook||!run.protocol.sourceIds.includes(documentId)) {
      throw fail('RESEARCH_SCOPE_INVALID','历史引文预览限于本任务选材。',409);
    }
    const matches=current.codings.filter(item=>item.documentId===documentId);
    const items=matches.slice(offset,offset+25).map(item=>({...item,usedBy:[]}));
    const byId=new Map(items.map(item=>[item.id,item]));
    const bySuggestion=new Map(current.suggestions.filter(item=>item.status==='accepted'&&byId.has(item.codingId))
      .map(item=>[item.id,item.codingId]));
    if (items.length) for (const memo of current.memos) {
      const former=parseResearchRunBody(memo.body);
      if (!former||former.isolatedCodebook) continue;
      const linked=new Set((former.report.methodReview?.cells??[]).flatMap(cell=>cell.codingIds));
      if (former.autoCodingTaskId&&bySuggestion.size) {
        const progress=await autoCoding.readProgress(former.autoCodingTaskId);
        if (progress?.basis?.researchRunId===memo.id) {
          for (const id of progress.suggestionIds) if (bySuggestion.has(id)) linked.add(bySuggestion.get(id));
        }
      }
      for (const id of linked) if (byId.has(id)) byId.get(id).usedBy.push(memo.title.replace(/^研究任务 · /u,''));
    }
    const latest=domain.getState().project;
    if (latest.revision!==current.project.revision||latest.id!==current.project.id) {
      throw fail('REVISION_CONFLICT','项目已变化，请重新打开历史预览。',409);
    }
    return {result:{items,total:matches.length,offset},revision:current.project.revision};
  }

  return {read,write,history};
}
