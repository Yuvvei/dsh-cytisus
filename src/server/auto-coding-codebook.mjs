import {approvedCodebookBindings} from './codebook-review.mjs';

export function planAutoCodingCodebook(state, confirmedReviewId) {
  const review = state.codebookReview;
  if (!review && !confirmedReviewId) return {mode:'draft'};
  if (review?.status !== 'approved' || review.id !== confirmedReviewId) {
    throw Object.assign(new Error('请先处理当前码本，并确认使用的批准版本。'), {code:'AUTO_CODING_CODEBOOK_CONFIRMATION',status:409});
  }
  const bindings = approvedCodebookBindings(review,state.codes);
  if (!bindings.size || bindings.size !== review.items.length) {
    throw Object.assign(new Error('已批准的码本定义或层级有变化，请重新确认。'), {code:'AUTO_CODING_CODEBOOK_CHANGED',status:409});
  }
  return {mode:'reuse',reviewId:review.id,bindings};
}
