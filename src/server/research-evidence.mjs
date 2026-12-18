import {researchProtocolSchema,researchReportSchema} from './research-schema.mjs';

const RESEARCH_FORMAT = 'cytisus-research-run';

export function reviseResearchEvidence(body, documentId, revise, deleting = false) {
  let run;
  try { run = JSON.parse(body); } catch { return null; }
  if (run?.format !== RESEARCH_FORMAT || run.version !== 1) return null;
  const protocol = researchProtocolSchema.safeParse(run.protocol);
  const report = researchReportSchema.safeParse(run.report);
  if (!protocol.success || !report.success || !protocol.data.sourceIds.includes(documentId)) return null;
  run.report = report.data;

  const mapEvidence = evidence => evidence.flatMap(item => item.documentId === documentId ? [revise(item)].filter(Boolean) : [item]);
  const findings = [], lost = [];
  for (const item of run.report.findings) {
    const evidence = mapEvidence(item.evidence);
    if (evidence.length) findings.push({...item,evidence,counterEvidence:mapEvidence(item.counterEvidence)});
    else lost.push({id:item.id,question:'资料移除后的候选发现需要重新取证',reason:'原有支持引文均来自已移除资料。',nextAction:'用保留资料重新形成候选发现，或结束这项解释。',evidence:[]});
  }
  const unresolved = run.report.unresolved.map(item => ({...item,evidence:mapEvidence(item.evidence)}));
  run.report = {...run.report,findings,unresolved:[...unresolved,...lost.slice(0,100-unresolved.length)]};
  if (deleting) {
    run.stage = 'synthesizing';
    if (Array.isArray(run.reading)) run.reading = run.reading.filter(item => item.documentId !== documentId);
    if (Array.isArray(run.sourceVersions)) run.sourceVersions = run.sourceVersions.filter(item => item.documentId !== documentId);
  }
  return JSON.stringify(run);
}
