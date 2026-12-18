import {parseResearchRunBody} from './research-schema.mjs';
import {approvedCodebookBindings} from './codebook-review.mjs';

export function researchLayer(value,runId,create=false) {
  const run=parseResearchRunBody(value.memos.find(memo=>memo.id===runId)?.body);
  if (!run?.isolatedCodebook) return null;
  const layer=value.researchLayers?.find(item=>item.runId===runId);
  if (layer||!create) return layer??{runId,codes:[],codings:[],suggestions:[]};
  const next={runId,codes:[],codings:[],suggestions:[]};
  (value.researchLayers??=[]).push(next);
  return next;
}
export function layersWithHistory(value) {
  return (value.researchLayers??[]).flatMap(layer=>[layer,...(layer.versions??[])]);
}
export function projectResearchLayer(value,layer) {
  if (!layer) return value;
  return {...value,codes:layer.codes,codings:layer.codings,suggestions:layer.suggestions,codebookReview:layer.codebookReview};
}

// Project and task code ids live in separate namespaces. Use the same projection
// for reads, change summaries and mutations, including tasks without a review.
export function codingScope(value, runId) {
  return runId ? projectResearchLayer(value, researchLayer(value,runId)) : value;
}

// Only the approval record grants model access. Extra categories created by the
// researcher (including those stored by 0.4.8) remain ordinary manual codes.
export function validateTaskBindings(layer,runId,bad) {
  const review=layer.codebookReview;
  if (review && review.researchBasis?.runId!==runId) bad('码本审批与研究任务不匹配。');
  const bindings=approvedCodebookBindings(review,layer.codes);
  if (review?.status==='approved' && bindings.size!==review.items.length) bad('任务批准的编码缺失或定义已改变。');
  for (const item of layer.suggestions) {
    if (item.origin!=='ai') continue;
    if (!bindings.has(item.codeId) || item.codebookReviewId!==review.id ||
        item.codebookFingerprint!==bindings.get(item.codeId)) bad('编码建议与任务批准的码本不匹配。');
  }
}
