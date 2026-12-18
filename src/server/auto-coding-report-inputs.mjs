import {approvedCodebookBindings} from './codebook-review.mjs';
import {fingerprint} from './fingerprint.mjs';

export function acceptedAutoCodingEvidence(state,{sourceIds,suggestionIds}) {
  const codings = new Map(state.codings.map(item=>[item.id,item]));
  const suggestions = new Map(state.suggestions.map(item=>[item.id,item]));
  const scope = new Set(sourceIds);
  const accepted = new Map();
  for (const id of [...new Set(suggestionIds)].sort()) {
    const item = suggestions.get(id);
    const coding = codings.get(item?.codingId);
    if (item?.status==='accepted' && coding?.documentId===item.documentId && scope.has(item.documentId)) accepted.set(id,coding);
  }
  return accepted;
}

export function fingerprintApprovedCodebook(state) {
  const review = state.codebookReview;
  const bindings = approvedCodebookBindings(review,state.codes);
  return fingerprint([review?.id??null,review?.status??null,[...bindings.entries()].sort(([a],[b])=>a.localeCompare(b))]);
}

export function fingerprintAutoCodingReportInputs(state, {sourceIds,suggestionIds}, report) {
  const documents = new Map(state.documents.map(item=>[item.id,item.sha256]));
  return {
    sources:fingerprint([...new Set(sourceIds)].sort().map(id=>[id,documents.get(id)??null])),
    codebook:fingerprintApprovedCodebook(state),
    accepted:fingerprint([...acceptedAutoCodingEvidence(state,{sourceIds,suggestionIds})]),
    report:fingerprint(report),
  };
}
