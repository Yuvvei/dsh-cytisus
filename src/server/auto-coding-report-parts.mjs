import {candidateSchema} from './auto-coding-method-draft.mjs';

const fail = (code,message)=>Object.assign(new Error(message),{code,status:422});
const tooLarge = ()=>fail('AUTO_CODING_BATCH_TOO_LARGE','报告证据超过分批容量。请缩短单条引文或缩小任务范围。');
const invalid = message=>fail('INVALID_AUTO_CODING_REPORT_DRAFT',message);
const bytes = payload=>Buffer.byteLength(JSON.stringify({action:'report',taskId:'0'.repeat(36),requestId:'0'.repeat(64),payload}));

export function planAutoCodingReportParts(payload) {
  if (bytes(payload)<=48*1024) return null;
  const framework = payload.protocol.method==='framework';
  const groups = framework?payload.protocol.sourceIds.map(id=>payload.evidence.filter(e=>e.documentId===id)):[payload.evidence];
  const parts = [];
  for (const group of groups) {
    if (!group.length) continue;
    const protocol = framework?{...payload.protocol,sourceIds:[group[0].documentId]}:payload.protocol;
    const base = {...payload,protocol,evidence:[],rules:[...payload.rules,
      framework?'仅判断本批资料和引文能支持的框架格子。其他资料和批次由本机汇总。':
        '仅依据本批证据，最多提出一项候选。批外结论留给研究者复核。']};
    let part = base;
    for (const item of group) {
      const next = {...base,evidence:[...part.evidence,item]};
      if (bytes(next)<=16*1024) {
        part = next;
        continue;
      }
      if (part.evidence.length) parts.push(part);
      part = {...base,evidence:[item]};
      if (bytes(part)>16*1024) throw tooLarge();
    }
    parts.push(part);
  }
  if (!parts.length||parts.length>50) throw tooLarge();
  return parts;
}

export function checkReportPart(raw, part) {
  const parsed = candidateSchema.safeParse(raw);
  if (!parsed.success) throw invalid('分批报告的字段或长度未通过校验。');
  const result = parsed.data;
  const evidence = new Map(part.evidence.map(item=>[item.id,item]));
  if (part.protocol.method==='framework') {
    if (!result.cells||result.findings||result.themes) throw invalid('框架批次未返回框架格子。');
    const dimensions = new Map(part.dimensions.map(item=>[item.id,item]));
    const seen = new Set();
    for (const cell of result.cells) {
      const dimension = dimensions.get(cell.dimensionId);
      if (!dimension||cell.documentId!==part.protocol.sourceIds[0]||seen.has(cell.dimensionId)) {
        throw invalid('该批包含重复格子或批外案例、维度。');
      }
      seen.add(cell.dimensionId);
      const code = cell.status==='yes'?dimension.yesCodeId:cell.status==='no'?dimension.noCodeId:null;
      if (cell.evidenceIds.some(id=>!code||evidence.get(id)?.codeId!==code)) {
        throw invalid('框架格子引用了批外引文或方向不符的证据。');
      }
    }
  } else {
    const section = part.protocol.method==='thematic-reflexive'?'themes':'findings';
    if (!result[section]||result.cells||result[section==='themes'?'findings':'themes']) {
      throw invalid('分批报告未返回与研究方法一致的结果。');
    }
    if (result[section].some(item=>[...item.supportIds,...item.counterIds].some(id=>!evidence.has(id)))) {
      throw invalid('分批报告引用了未提供给本批的引文。');
    }
  }
  return result;
}

export function mergeReportParts(parts, payload) {
  const output = {overview:'已按批处理所选资料的已采纳引文，候选解释仍需研究者复核。',
    methodDescription:'本机逐批汇总。各批判断受该批证据范围限制。'};
  if (payload.protocol.method!=='framework') {
    const section = payload.protocol.method==='thematic-reflexive'?'themes':'findings';
    const merged = [];
    const byText = new Map();
    for (const item of parts.flatMap(part=>part[section])) {
      const {supportIds,counterIds,...content} = item;
      const key = JSON.stringify(content);
      const old = byText.get(key);
      const supporting = [...new Set([...(old?.supportIds??[]),...supportIds])];
      const opposing = [...new Set([...(old?.counterIds??[]),...counterIds])];
      if (old&&supporting.length<=100&&opposing.length<=100) {
        Object.assign(old,{supportIds:supporting,counterIds:opposing});
      } else {
        const next = {...content,supportIds:[...new Set(supportIds)],counterIds:[...new Set(counterIds)]};
        byText.set(key,next);
        merged.push(next);
      }
    }
    if (merged.length>50) throw invalid('批次结果均已保存。不同候选超过 50 项，请缩小研究问题后另行汇总。');
    return {...output,[section]:merged};
  }
  const cells = new Map();
  for (const cell of parts.flatMap(part=>part.cells)) {
    if (!['yes','no'].includes(cell.status)||!cell.evidenceIds.length) continue;
    const key = JSON.stringify([cell.documentId,cell.dimensionId]);
    const previous = cells.get(key)??{yes:[],no:[],documentId:cell.documentId,dimensionId:cell.dimensionId};
    previous[cell.status].push(...cell.evidenceIds);
    cells.set(key,previous);
  }
  const codesByDocument = new Map();
  for (const {documentId,codeId} of payload.evidence) {
    const codes = codesByDocument.get(documentId)??new Set();
    codes.add(codeId);
    codesByDocument.set(documentId,codes);
  }
  return {...output,cells:[...cells.values()].flatMap(({documentId,dimensionId,yes,no})=>{
    const dimension = payload.dimensions.find(item=>item.id===dimensionId);
    const codes = codesByDocument.get(documentId);
    if ((yes.length&&no.length)||(codes.has(dimension.yesCodeId)&&codes.has(dimension.noCodeId))) return [];
    const ids = [...new Set(yes.length?yes:no)];
    // The existing matrix limits references per cell; the full evidence remains in the task.
    return [{documentId,dimensionId,status:yes.length?'yes':'no',evidenceIds:ids.slice(0,20)}];
  })};
}
