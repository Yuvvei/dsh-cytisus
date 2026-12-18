import {turns} from '../shared/transcript-turns.mjs';

import {CODING_PAGE_SIZE} from '../shared/dsh-policy.mjs';
export const MAX_CODING_WINDOWS = CODING_PAGE_SIZE; // Legacy non-material plans.
export const MAX_WINDOW_SUGGESTIONS = 300;
export const MAX_WINDOW_REJECTIONS = 10_000;

// The checkpoint must accept the entire window before the first pending write.
export function checkWindowCapacity(suggestions,rejections) {
  if (suggestions > MAX_WINDOW_SUGGESTIONS || rejections > MAX_WINDOW_REJECTIONS) {
    throw Object.assign(new Error('本段编码建议过多，请缩小范围。'),{code:'AI_OUTPUT_LIMIT',status:422,diagnostic:'window-capacity'});
  }
}

export const MAX_AUTO_CODING_SOURCES = 10;
const MAX_SOURCE_UNITS = 200_000;
export const MEANING_SEGMENTATION = 'meaning-v1';
export const CONTEXT_WINDOWS = Object.freeze({size:2500,overlap:400,mode:'turns-v1'});
export const LEGACY_MATERIAL = Object.freeze({size:18000,overlap:1000,mode:'material-v1'});
export const MATERIAL_CODING = Object.freeze({size:10000,overlap:800,mode:'material-v2'});
export const materialMode=mode=>mode===MATERIAL_CODING.mode||mode===LEGACY_MATERIAL.mode;

// Conservative check for omitted negation or an immediately following qualification.
export function cutsQualifier(before,after) {
  return /(?:不|未|不应|没|没有|并非|不得|不能|不可|禁止|否认|反对|\bnot|\bnever)\s*$/iu.test(before)||
    /^[，,；;]?\s*(?:但是|但|除非|然而|不过|而是|but\b|unless\b)/iu.test(after);
}

export function validateAutoCodingScope(sources) {
  const dsh = Boolean(process.env.CYTISUS_DSH_AI_URL);
  const limit = dsh?500:MAX_AUTO_CODING_SOURCES;
  if (!Array.isArray(sources) || sources.length < 1 || sources.length > limit) {
    throw Object.assign(new Error('请选择 1 至 '+limit+' 份资料。'), {code:'AUTO_CODING_SOURCE_COUNT',status:422});
  }
  const ids = new Set();
  let units = 0;
  for (const source of sources) {
    if (!source || typeof source.id !== 'string' || !source.id || ids.has(source.id) ||
        typeof source.text !== 'string' || !source.text.trim() || !source.text.isWellFormed()) {
      throw Object.assign(new Error('所选资料须唯一，并含有效正文。'), {code:'AUTO_CODING_INVALID_SOURCE',status:422});
    }
    ids.add(source.id);
    units += source.text.length;
  }
  if (!dsh && units > MAX_SOURCE_UNITS) {
    throw Object.assign(new Error('所选资料正文合计超过 200,000 个 UTF-16 字符单元。'), {code:'AUTO_CODING_SOURCE_SIZE',status:422});
  }
  return units;
}

// Move a cut before a complete Unicode character so offsets match stored evidence.
function safeCut(text, offset) {
  const unit = text.charCodeAt(offset);
  return unit >= 0xdc00 && unit <= 0xdfff ? offset - 1 : offset;
}

export function planAutoCodingWindows(text, {size, overlap,mode}) {
  if (!Number.isSafeInteger(size) || size < 4 ||
      !Number.isSafeInteger(overlap) || overlap < 0 || overlap > size - 3) {
    throw new RangeError('窗口大小须至少为 4，且重叠至少比窗口小 3 个字符单元。');
  }
  const windows = [];
  const contextual=mode==='turns-v1'||mode===MEANING_SEGMENTATION||materialMode(mode);
  const boundaries=contextual?[...turns(text)].filter(turn=>!turn.labelOnly).map(turn=>turn.end):[];
  const continuation=/^[\s“‘]*(?:但(?:是)?|不过|可是|然而|而是|反而|后来|其实)/u;
  const sentences=contextual?[...text.matchAll(/[。！？!?；;]+/gu)]
    .map(match=>match.index+match[0].length)
    .filter(offset=>!continuation.test(text.slice(offset,offset+32))):[];
  const latest=(points,lower,upper)=>{
    let lo=0,hi=points.length;
    while(lo<hi){const mid=(lo+hi)>>>1;if(points[mid]<=upper)lo=mid+1;else hi=mid;}
    return points[lo-1]>=lower?points[lo-1]:null;
  };
  let start = 0;
  while (start < text.length) {
    let end = safeCut(text, Math.min(start + size, text.length));
    if (end < text.length) {
      const minimum=Math.max(start+overlap+2,start+Math.ceil(size/2));
      const paragraphEnd=text.lastIndexOf('\n',end-1)+1;
      if (contextual) {
        end=latest(boundaries,minimum,end)??latest(sentences,minimum,end)??end;
      } else if (paragraphEnd>=minimum) end=paragraphEnd;
    }
    windows.push({start,end});
    if (end === text.length) break;
    const next=safeCut(text,end-overlap);
    start=contextual?(latest(boundaries,Math.max(start+1,next-200),next)??next):next;
  }
  return windows;
}

// Validate the same material-v2 windows used by the batch planner before
// requesting summaries. The runner still validates the final plan at commit.
export function preflightMaterials(sources) {
  validateAutoCodingScope(sources);
  let count=0;
  for (const {text} of sources) {
    count+=planAutoCodingWindows(text,MATERIAL_CODING).length;
    if (!process.env.CYTISUS_DSH_AI_URL&&count>MAX_CODING_WINDOWS) {
      throw Object.assign(new Error('这批资料过长，请减少本次选择，后续可继续追加。'),{
        code:'AUTO_CODING_WINDOW_LIMIT',status:422,
      });
    }
  }
  return count;
}
