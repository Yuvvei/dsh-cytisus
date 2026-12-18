const fail = (code,message) => Object.assign(new Error(message),{code,status:409});

export function checkResearchMethodReview(protocol,report,state) {
  const review = report.methodReview;
  if (!review) return;
  if (review.method!==protocol.method) {
    throw fail('RESEARCH_METHOD_REVIEW_MISMATCH','报告复核资料与任务方法不一致。');
  }
  if (review.method==='thematic-reflexive') {
    if (report.findings.some(finding=>!finding.limitations.trim())) {
      throw fail('RESEARCH_THEME_BOUNDARY_REQUIRED','请检查每个候选主题的适用边界；无足够依据的解释应移入未决问题。');
    }
    return;
  }

  const dimensions = new Map(review.dimensions.map(dimension=>[dimension.id,dimension]));
  const sourceIds = new Set(protocol.sourceIds);
  const codes = new Set(state.codes.map(code=>code.id));
  const codings = new Map(state.codings.map(coding=>[coding.id,coding]));
  const invalid = message => fail('RESEARCH_FRAMEWORK_EVIDENCE_REQUIRED',message);
  if (dimensions.size!==review.dimensions.length || review.dimensions.some(({yesCodeId,noCodeId})=>
    yesCodeId===noCodeId || !codes.has(yesCodeId) || !codes.has(noCodeId))) {
    throw invalid('框架维度须唯一，并关联两个不同、仍有效的正反编码。');
  }
  const seen = new Map();
  for (const cell of review.cells) {
    const {documentId,dimensionId,status,codingIds,question} = cell;
    const dimension = dimensions.get(dimensionId);
    if (!dimension || !sourceIds.has(documentId)) throw invalid('框架格子须属于研究范围及已设定的维度。');
    const documentDimensions = seen.get(documentId)??new Set();
    if (documentDimensions.has(dimensionId)) throw invalid('同一资料和维度只能有一个框架格子。');
    documentDimensions.add(dimensionId);
    seen.set(documentId,documentDimensions);
    if ((question && question.documentId!==documentId) || (status==='unmentioned'&&!question) || (status==='unasked'&&question)) {
      throw invalid('已问但未提及须引用本资料的提问。未问不得附提问。');
    }
    const codeId = status==='yes'?dimension.yesCodeId:status==='no'?dimension.noCodeId:null;
    if (!codeId) {
      if (codingIds.length) throw invalid('空白或资料不足的框架格子不能声称已找到正反证据。');
      continue;
    }
    if (!codingIds.length || new Set(codingIds).size!==codingIds.length ||
        codingIds.some(id=>codings.get(id)?.documentId!==documentId || codings.get(id)?.codeId!==codeId)) {
      throw invalid('肯定或否定的格子须引用同一资料、同一维度且方向一致的正式编码。');
    }
  }
  if (review.cells.length!==sourceIds.size*dimensions.size) throw invalid('未填写的框架格子须标明缺失原因。');
}
