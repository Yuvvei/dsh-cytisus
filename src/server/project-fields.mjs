import {RESEARCH_BODY_LIMIT,parseResearchRunBody} from './research-schema.mjs';

export const fail = (code, message, status = 400) => { const error = new Error(message); Object.assign(error, { code, status }); throw error; };

const COLOR_DEFAULT = '#3b82f6';
export const MAX_SUGGESTION_RATIONALE = 10_000;
export function string(value, field, { max = 500, empty = false } = {}) {
  if (typeof value !== 'string' || (!empty && !value.trim()) || value.length > max || value.includes('\0')) fail('INVALID_FIELD', `${field} 必须是${empty ? '' : '非空'}文本，且最多 ${max} 个字符。`);
  return value.trim();
}
export function memoBody(value) {
  const ordinaryLimit = 100_000;
  const max = typeof value==='string' && value.length>ordinaryLimit && value.length<=RESEARCH_BODY_LIMIT &&
    parseResearchRunBody(value) ? RESEARCH_BODY_LIMIT : ordinaryLimit;
  return string(value,'备忘录正文',{max,empty:true});
}
export function color(value = COLOR_DEFAULT) {
  if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) fail('INVALID_COLOR', '颜色必须采用 #RRGGBB 格式。');
  return value.toLowerCase();
}
export function referenceKey(value) { return `${value.documentId}:${value.codeId}:${value.start}:${value.end}`; }

export function codeFor(value, id) {
  const code = value.codes.find((item) => item.id === id);
  if (!code) fail('CODE_NOT_FOUND', '找不到编码。', 404);
  return code;
}
