import {parseResearchRunBody} from './research-schema.mjs';

export function existingResearchCodebook(state,runId) {
  const review=state.codebookReview;
  const ownerId=review?.researchBasis?.runId;
  if (ownerId!==runId&&['approved','pending'].includes(review?.status)) {
    const owner=state.memos.find(memo=>memo.id===ownerId);
    return {scopeOwner:owner?.title.replace(/^研究任务 · /u,'')??null,
      scopeReviewStatus:review.status,scopeCodeCount:review.items.length};
  }
  const previous=state.memos.find(memo=>{
    if (memo.id===runId) return false;
    const run=parseResearchRunBody(memo.body);
    return run?.autoCodingTaskId&&!run.isolatedCodebook;
  });
  return previous?{scopeOwner:previous.title.replace(/^研究任务 · /u,'')}:null;
}
