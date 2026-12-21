import {z} from 'zod';
import {visualizationSchema} from './visualization-schema.mjs';

const text=(max=10000)=>z.string().trim().min(1).max(max);
export const RESEARCH_FORMAT = 'cytisus-research-run';
export const RESEARCH_BODY_LIMIT = 250_000;
export const MAX_RESEARCH_FINDINGS = 50;
const taskIdSchema = z.uuid();
export const evidenceSchema=z.strictObject({documentId:text(200),start:z.number().int().nonnegative(),end:z.number().int().positive(),quote:z.string().min(1).max(100000),sha256:z.string().regex(/^[a-f0-9]{64}$/)});
export const researchProtocolSchema=z.strictObject({
  studyMode:z.enum(['global','incremental']).optional(),assistant:z.enum(['qualitative','literature']).optional(),topic:text(2000).optional(),desktopDelivery:z.literal(true).optional(),question:text(10000),method:z.enum(['content-analysis','framework','thematic-reflexive','grounded-theory','structured-observation']),
  theoryFramework:text(4000).optional(),
  approach:z.enum(['inductive','deductive','hybrid']),sourceIds:z.array(text(200)).min(1).max(500),analysisUnit:text(1000),
}).refine(value=>value.theoryFramework===undefined||value.approach==='deductive',{path:['theoryFramework'],message:'仅演绎任务可提供理论框架。'})
.refine(value=>value.assistant!=='literature'||value.method==='content-analysis',{path:['method'],message:'文献综述使用叙述性综合流程。'});
// DSH model providers require a single items schema even for fixed-length pairs.
const readingRange=z.array(z.number().int().nonnegative()).length(2);
export const readingSchema=z.strictObject({documentId:text(200),sha256:z.string().regex(/^[a-f0-9]{64}$/),ranges:z.array(readingRange).max(1000),note:z.string().max(5000).default('')});
const frameworkReviewSchema=z.strictObject({
  method:z.literal('framework'),
  dimensions:z.array(z.strictObject({id:text(100),label:text(200),yesCodeId:text(200),noCodeId:text(200)})).min(1).max(20),
  cells:z.array(z.strictObject({
    documentId:text(200),dimensionId:text(100),
    status:z.enum(['yes','no','unasked','unmentioned','insufficient']),
    codingIds:z.array(text(200)).max(20),question:evidenceSchema.optional(),
  })).max(100),
});
const thematicReviewSchema=z.strictObject({method:z.literal('thematic-reflexive')});
export const researchReportSchema=z.strictObject({
  overview:z.string().max(15000).default(''),methodDescription:z.string().max(15000).default(''),
  findings:z.array(z.strictObject({id:text(100),title:text(200),interpretation:text(15000),codeIds:z.array(text(200)).max(100).default([]),evidence:z.array(evidenceSchema).min(1).max(100),counterEvidence:z.array(evidenceSchema).max(100).default([]),limitations:z.string().max(5000).default('')})).max(MAX_RESEARCH_FINDINGS).default([]),
  unresolved:z.array(z.strictObject({id:text(100),question:text(2000),reason:text(5000),nextAction:text(5000),evidence:z.array(evidenceSchema).max(100).default([])})).max(100).default([]),
  qualityNotes:z.array(text(5000)).max(100).default([]),reflections:z.string().max(10000).default(''),
  sceneComparisonIds:z.array(z.uuid()).max(100).optional(),
  methodReview:z.discriminatedUnion('method',[frameworkReviewSchema,thematicReviewSchema]).optional(),
});
export const researchStageSchema=z.enum(['prepared','reading','coding','synthesizing','ready']);
const sourceBatchSchema=z.strictObject({
  id:z.uuid(),reviewId:z.uuid(),sourceIds:z.array(z.uuid()).min(1).max(500),
  hashes:z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).max(500),
}).refine(batch=>batch.sourceIds.length===batch.hashes.length);

export function currentBatchSourceIds(run) {
  return run.sourceBatches?.at(-1)?.sourceIds??run.protocol.sourceIds;
}

export function batchSourcesChanged(run,documents) {
  if (!run.sourceBatches) return false;
  const hashes=new Map(documents.map(({id,sha256})=>[id,sha256]));
  return run.sourceBatches.some(batch=>batch.sourceIds.some((id,i)=>hashes.get(id)!==batch.hashes[i]));
}

export function parseResearchRunBody(body) {
  try {
    const data = JSON.parse(body);
    if (data?.format !== RESEARCH_FORMAT || data.version !== 1 || !Array.isArray(data.reading)
        || data.reading.length > 500 || typeof data.inputsSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(data.inputsSha256)) return null;
    const protocol=researchProtocolSchema.parse(data.protocol);
    if (data.sourceBatches!==undefined) {
      const batches=z.array(sourceBatchSchema).min(1).max(500).parse(data.sourceBatches);
      const ids=batches.flatMap(batch=>batch.sourceIds);
      if (!data.isolatedCodebook||new Set(ids).size!==ids.length||JSON.stringify(ids)!==JSON.stringify(protocol.sourceIds)||
          new Set(batches.map(batch=>batch.reviewId)).size!==1||new Set(batches.map(batch=>batch.id)).size!==batches.length) return null;
    }
    if (data.reportSourceIds!==undefined) z.array(z.uuid()).max(500).parse(data.reportSourceIds);
    return {
      ...data,
      autoCodingTaskId:taskIdSchema.safeParse(data.autoCodingTaskId).data,
      codebookDraftSession:taskIdSchema.safeParse(data.codebookDraftSession).data,
      draftFromVersionId:taskIdSchema.safeParse(data.draftFromVersionId).data,
      protocol,
      stage:researchStageSchema.parse(data.stage),
      reading:data.reading.map(item=>readingSchema.parse(item)),
      report:researchReportSchema.parse(data.report),
    };
  } catch { return null; }
}
const concurrency={expectedRevision:z.number().int().nonnegative().optional(),requestId:text(200).optional()};
// Stored protocols also accept historical mixed and framework-free tasks.
const newProtocol=researchProtocolSchema.safeExtend({approach:z.enum(['inductive','deductive'])})
  .refine(p=>p.approach!=='deductive'||!!p.theoryFramework,{path:['theoryFramework'],message:'演绎任务请填写理论框架。'});
export const createResearchRunSchema=z.strictObject({title:text(170),protocol:newProtocol,isolatedCodebook:z.literal(true).optional(),...concurrency});
export const updateResearchRunSchema=z.strictObject({id:text(200),stage:researchStageSchema.optional(),reading:z.array(readingSchema).max(500).optional(),report:researchReportSchema.optional(),...concurrency});
export const repairResearchScopeSchema=z.strictObject({id:text(200),expectedRevision:z.number().int().nonnegative(),requestId:text(200).optional()});
export const appendResearchSourcesSchema=z.strictObject({
  id:z.uuid(),sourceIds:z.array(z.uuid()).min(1).max(500),expectedRevision:z.int().nonnegative(),requestId:z.uuid(),
});
export const exportToolkitSchema=z.strictObject({runId:text(200),expectedRevision:z.number().int().nonnegative(),requestId:text(200).optional(),reportStyle:z.enum(['concise','full']).default('concise'),packageScope:z.enum(['research','reader']).default('research'),visualizations:z.array(visualizationSchema).max(5).optional()});

export function distinctFindingCodes(ids) {
  return [...new Set(ids)];
}
