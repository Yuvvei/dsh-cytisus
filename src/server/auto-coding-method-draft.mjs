import {z} from 'zod';
import {evidenceSchema,researchReportSchema} from './research-schema.mjs';

const text = max=>z.string().trim().min(1).max(max);
const ids = z.array(text(200)).max(100);
export const frameworkScope = z.array(z.strictObject({
  id:text(100),label:text(200),yesCodeId:text(200),noCodeId:text(200),
})).min(1).max(20);
const cellSchema = z.strictObject({
  documentId:text(200),dimensionId:text(100),
  status:z.enum(['yes','no','unasked','unmentioned','insufficient']),
  evidenceIds:z.array(text(200)).max(20),question:evidenceSchema.optional(),
});
const interpretationSchema = z.strictObject({
  title:text(200),interpretation:text(15000),limitations:z.string().trim().max(5000),
  supportIds:ids,counterIds:ids,
  reviewRequired:z.boolean(),
});
export const candidateSchema = z.strictObject({
  overview:text(15000),methodDescription:text(15000),
  cells:z.array(cellSchema).max(100).optional(),
  themes:z.array(interpretationSchema).max(50).optional(),
  findings:z.array(interpretationSchema).max(50).optional(),
});
const invalid = message=>Object.assign(new Error(message),{code:'INVALID_AUTO_CODING_REPORT_DRAFT',status:422});

export function validateAutoCodingFramework(dimensions,sourceCount,approvedCodes) {
  const result = frameworkScope.safeParse(dimensions);
  if (!result.success || sourceCount*result.data.length>100) {
    throw invalid('框架草稿须提供确认的维度，资料与维度乘积不得超过 100 格。');
  }
  const approved = result.data;
  if (new Set(approved.map(item=>item.id)).size!==approved.length || approved.some(item=>item.yesCodeId===item.noCodeId ||
      !approvedCodes.has(item.yesCodeId) || !approvedCodes.has(item.noCodeId))) {
    throw invalid('确认后的框架维度或正反编码已失效。');
  }
  return approved;
}

/** Convert model references to a draft using only the human-reviewed evidence supplied for this task. */
export function buildAutoCodingMethodDraft({accepted,approvedCodes,protocol,dimensions,candidate,getDocument,batched=false}) {
  const parsed = candidateSchema.safeParse(candidate);
  if (!parsed.success) throw invalid('自动报告输出格式不完整，请修正后重试。');
  const input = parsed.data;
  const evidenceFor = coding => ({
    documentId:coding.documentId,start:coding.start,end:coding.end,quote:coding.text,
    sha256:getDocument(coding.documentId).sha256,
  });
  const report = {overview:input.overview,methodDescription:input.methodDescription,findings:[],unresolved:[]};

  if (protocol.method==='framework') {
    if (!input.cells || input.themes || input.findings) {
      throw invalid('框架草稿须提供确认的维度和范围内的候选格子。');
    }
    const approved = validateAutoCodingFramework(dimensions,protocol.sourceIds.length,approvedCodes);
    const uniqueDimensions = new Set(approved.map(dimension=>dimension.id));
    const sourceIds = new Set(protocol.sourceIds);
    const proposed = new Map();
    for (const cell of input.cells) {
      const key = JSON.stringify([cell.documentId,cell.dimensionId]);
      if (!sourceIds.has(cell.documentId) || !uniqueDimensions.has(cell.dimensionId) || proposed.has(key)) {
        throw invalid('框架候选含重复或范围以外的格子。');
      }
      proposed.set(key,cell);
    }
    const cells = [];
    for (const documentId of protocol.sourceIds) {
      for (const dimension of approved) {
        const cell = proposed.get(JSON.stringify([documentId,dimension.id]));
        const empty = {documentId,dimensionId:dimension.id,status:'insufficient',codingIds:[]};
        const codeId = cell?.status==='yes' ? dimension.yesCodeId : cell?.status==='no' ? dimension.noCodeId : undefined;
        if (codeId) {
          const refs = cell.evidenceIds.map(id=>accepted.get(id));
          if (refs.length && refs.every(ref=>ref?.documentId===documentId&&ref.codeId===codeId)) {
            cells.push({...empty,status:cell.status,codingIds:[...new Set(refs.map(ref=>ref.id))]});
            continue;
          }
        }
        if (cell?.status==='unmentioned' && cell.question?.documentId===documentId && !cell.evidenceIds.length) {
          const doc = getDocument(documentId), {start,end,quote,sha256} = cell.question;
          if (sha256===doc.sha256 && start<end && end<=doc.text.length && quote.isWellFormed() && doc.text.slice(start,end)===quote) {
            cells.push({...empty,status:'unmentioned',question:cell.question});
            continue;
          }
        }
        cells.push(empty);
      }
    }
    report.methodReview = {method:'framework',dimensions:approved,cells};
    if (cells.some(cell=>cell.status==='insufficient')) {
      report.unresolved.push({id:'framework-gaps',question:'哪些框架格子仍需确认？',
        reason:'候选没有给出可验证的正式编码或同案提问。',nextAction:'核对资料与接纳的编码，保留暂不能判断的格子。'});
    } else {
      report.unresolved.push({id:'framework-review',question:'跨案例有哪些一致与差异？',
        reason:'格子依据已整理，比较解释仍需研究者确认。',nextAction:'逐项对照后补充跨案例发现。'});
    }
    if (batched) {
      const bySourceAndCode = new Map();
      for (const coding of accepted.values()) {
        const key = JSON.stringify([coding.documentId,coding.codeId]);
        if (!bySourceAndCode.has(key)) bySourceAndCode.set(key,coding);
      }
      for (const [index,documentId] of protocol.sourceIds.entries()) {
        const pairs = approved.flatMap(({yesCodeId,noCodeId})=>{
          const yes = bySourceAndCode.get(JSON.stringify([documentId,yesCodeId]));
          const no = bySourceAndCode.get(JSON.stringify([documentId,noCodeId]));
          return yes&&no?[yes,no]:[];
        });
        if (pairs.length) report.unresolved.push({id:'framework-mixed-'+index,question:'资料 '+(index+1)+' 中并存的正反证据如何解释？',
          reason:'同案存在相反方向的已采纳证据。',nextAction:'结合各引文的场景核对格子和差异。',
          evidence:[...new Set(pairs)].map(evidenceFor)});
      }
    }
  } else if (!input.cells && (
    (protocol.method==='thematic-reflexive' && input.themes && !input.findings) ||
    (protocol.method==='content-analysis' && input.findings && !input.themes)
  )) {
    const thematic = protocol.method==='thematic-reflexive';
    const interpretations = thematic?input.themes:input.findings;
    if (thematic) report.methodReview = {method:'thematic-reflexive'};
    if (!interpretations.length) {
      report.unresolved.push({id:'finding-pending',question:'所选资料能否支持候选发现？',
        reason:'这次未形成候选发现。',nextAction:'复核已有证据，记录解释和适用边界。'});
    }
    for (const [index,item] of interpretations.entries()) {
      const {title,interpretation,limitations,supportIds,counterIds,reviewRequired} = item;
      const support = [...new Set(supportIds)].map(id=>accepted.get(id));
      const counter = [...new Set(counterIds)].map(id=>accepted.get(id));
      const id = (thematic?'theme-':'finding-')+(index+1);
      if (reviewRequired || !limitations || !support.length || [...support,...counter].some(ref=>!ref)) {
        report.unresolved.push({id,question:title,reason:interpretation, nextAction:'请研究者核对证据和解释边界后再纳入发现。',
          evidence:[...support,...counter].filter(Boolean).map(evidenceFor)});
        continue;
      }
      report.findings.push({id,title,interpretation,limitations,evidence:support.map(evidenceFor),
        counterEvidence:counter.map(evidenceFor),codeIds:[...new Set(support.map(ref=>ref.codeId))]});
    }
  } else {
    throw invalid('该自动草稿须使用与研究任务相符的方法输出。');
  }
  const normalized = researchReportSchema.safeParse(report);
  if (!normalized.success) throw invalid('自动草稿超过报告限制或包含无效证据。');
  return normalized.data;
}
