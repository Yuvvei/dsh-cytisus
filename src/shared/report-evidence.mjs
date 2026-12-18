export const citationKey = citation => JSON.stringify([citation.documentId, citation.sha256, citation.start, citation.end]);
export const FRAMEWORK_STATUS_LABELS = {yes:'有证据支持',no:'明确否定',unasked:'未问',unmentioned:'已问但未提及',insufficient:'资料不足'};

export function reportEvidenceIndex(report, sourceIds, comparisons = []) {
  const sources = new Map([...sourceIds].sort().map((id, index) => [id, 'D' + String(index + 1).padStart(2, '0')]));
  const index = new Map();
  const add = (items, title, role) => {
    for (const citation of items) {
      const key = citationKey(citation);
      if (!index.has(key)) index.set(key, { citation, id: 'E' + String(index.size + 1).padStart(3, '0'), sourceLabel: sources.get(citation.documentId), uses: [] });
      index.get(key).uses.push({ title, role });
    }
  };
  for (const item of report.findings) {
    add(item.evidence, item.title, '支撑证据');
    add(item.counterEvidence, item.title, '反例与差异证据');
  }
  for (const item of report.unresolved) add(item.evidence, item.question, '未决问题原文');
  for (const cell of report.frameworkCells??[]) {
    add(cell.evidence,cell.dimension,'框架判断原文');
    if (cell.question) add([cell.question],cell.dimension,'框架提问原文');
  }
  for (const item of comparisons) for (const side of [item.left,item.right]) {
    if (side?.citation) add([side.citation], item.question, side.label);
  }
  return index;
}

// Locations use line breaks in the extracted text, including empty lines.
export function paragraphStarts(text) {
  const starts = [0];
  for (const match of text.matchAll(/\r\n|[\r\n\u2028\u2029]/g)) starts.push(match.index + match[0].length);
  return starts;
}

export function paragraphLocation(starts, start, end) {
  const paragraph = offset => {
    let low = 0, high = starts.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (starts[middle] <= offset) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  const first = paragraph(start), last = paragraph(end - 1);
  return first === last ? `正文第 ${first} 段` : `正文第 ${first}–${last} 段`;
}
