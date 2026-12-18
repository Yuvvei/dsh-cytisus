import {createHash} from 'node:crypto';
import {IMPORT_LIMITS,validateDocumentText} from './imports.mjs';

const fail = (code,message,status=422) => {throw Object.assign(new Error(message),{code,status});};

// Splices refer to the original UTF-16 text. Preserve unrelated spans exactly.
export function prepareDocumentEdit(original, edits) {
  if (!Array.isArray(edits) || !edits.length || edits.length > 20000) {
    fail('INVALID_DOCUMENT_EDIT','单次保存需要 1 至 20,000 处修改。请分次保存。');
  }
  const changes = [], output = [];
  let offset = 0, shift = 0;
  for (const {start,end,text} of edits.map(edit => edit ?? {})) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < offset ||
        end < start || end > original.length || typeof text !== 'string' || (start === end && !text) ||
        [start,end].some(pos => /[\uD800-\uDBFF]/u.test(original.charAt(pos-1)) && /[\uDC00-\uDFFF]/u.test(original.charAt(pos)))) {
      fail('INVALID_DOCUMENT_EDIT','修改范围无效，或拆开了一个 Unicode 字符。');
    }
    if (original.slice(start,end) === text) continue;
    output.push(original.slice(offset,start),text);
    offset = end;
    shift += text.length-(end-start);
    changes.push({start,end,shift});
  }
  if (original.length+shift > IMPORT_LIMITS.textLength) fail('TEXT_TOO_LARGE','正文超过 5,000,000 个 UTF-16 单元。',413);
  const text = output.join('')+original.slice(offset);
  if (!text.trim()) fail('EMPTY_DOCUMENT','正文至少需要保留一个非空白字符。');
  validateDocumentText(text);
  const sha256 = createHash('sha256').update(text).digest('hex');
  const first = (position, boundary) => {
    let left = 0, right = changes.length;
    while (left < right) {
      const middle = (left+right) >>> 1;
      if (boundary(changes[middle],position)) left = middle+1;
      else right = middle;
    }
    return left;
  };
  const remap = (item, allowChange=false) => {
    const before = first(item.start,(change,pos)=>change.end<=pos);
    const after = Math.max(before,first(item.end,(change,pos)=>change.start<pos));
    const touched = before < after;
    if (touched && (!allowChange || changes[before].start<item.start || changes[after-1].end>item.end)) return null;
    const start = item.start+(changes[before-1]?.shift??0);
    const end = item.end+(changes[after-1]?.shift??0);
    return start < end ? {start,end,touched} : null;
  };
  return {text,sha256,remap};
}
