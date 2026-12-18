import { z } from 'zod';
import { listScenes, readSceneContext, querySceneMatrix, readSceneCell, sceneMatrixCSV } from '../analysis/scenes.mjs';

const id = z.string().min(1).max(200);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const ids = z.array(id).max(500);
const paging = { offset: z.number().int().min(0).max(1_000_000).optional(), limit: z.number().int().min(1).max(50).optional() };
export const sceneListInput = z.strictObject({
  sourceIds: ids.optional(), sceneIds: ids.optional(), conditionName: id.optional(), conditionValue: id.nullable().optional(),
  status: z.enum(['draft', 'confirmed', 'stale']).optional(), snapshotSha256: hash.optional(), ...paging,
});
export const sceneContextInput = z.strictObject({
  sceneId: id, contextTurns: z.number().int().min(0).max(10).optional(), snapshotSha256: hash.optional(), ...paging,
});
const sceneMatrixShape = {
  mode: z.enum(['condition']).optional(), conditionName: id.optional(), conditionValue: id.nullable().optional(),
  sourceIds: ids.optional(), sceneIds: ids.optional(), codeIds: ids.optional(),
  sourceRole: z.enum(['transcript', 'field-note', 'all']).optional(),
  scope: z.enum(['direct', 'aggregate', 'configured']).optional(), metric: z.enum(['scenes', 'references']).optional(),
};
export const sceneMatrixInput = z.strictObject(sceneMatrixShape);
const sceneMatrixRequest = z.strictObject({...sceneMatrixShape, researchRunId: id.optional()});
export const sceneCellInput = z.strictObject({
  query: sceneMatrixInput, rowId: z.string().min(1).max(2000), codeId: id, snapshotSha256: hash, querySha256: hash, ...paging,
});
const sceneCellRequest = z.strictObject({
  query: sceneMatrixInput, rowId: z.string().min(1).max(2000), codeId: id, snapshotSha256: hash, querySha256: hash, ...paging,
  researchRunId: id.optional(),
});
export const sceneBasisInput = z.strictObject({ sceneId: id, noteIds: z.array(id).max(100).optional(), sceneVersion: hash.optional() });

const queryInputs = { list: sceneListInput, context: sceneContextInput, matrix: sceneMatrixRequest, cell: sceneCellRequest, csv: sceneMatrixRequest };
const fail = (code, message, status = 400) => Object.assign(new Error(message), { code, status });

export function createSceneApi(domain) {
  function query(operation, input) {
    if (!Object.hasOwn(queryInputs, operation)) throw fail('INVALID_QUERY', '找不到场景查询操作。');
    const parsed = queryInputs[operation].safeParse(input);
    if (!parsed.success) throw fail('INVALID_QUERY', parsed.error.issues.map(issue => `${issue.path.join('.') || '查询'} ${issue.message}`).join('。'));
    const { researchRunId, ...args } = parsed.data;
    const snapshot = domain.getAnalysisSnapshot(researchRunId);
    let result;
    if (operation === 'list') result = listScenes(snapshot, args);
    if (operation === 'context') result = readSceneContext(snapshot, args);
    if (operation === 'matrix') result = querySceneMatrix(snapshot, args);
    if (operation === 'cell') result = readSceneCell(snapshot, args);
    if (operation === 'csv') {
      const matrix = querySceneMatrix(snapshot, args);
      result = { csv: sceneMatrixCSV(matrix), snapshotSha256: matrix.snapshotSha256, querySha256: matrix.querySha256, resultSha256: matrix.resultSha256 };
    }
    if (Buffer.byteLength(JSON.stringify(result)) > 8 * 1024 * 1024) throw fail('SCENE_RESPONSE_TOO_LARGE', '场景结果过大，请缩小查询范围或分页。', 413);
    return { result, revision: snapshot.project.version };
  }

  return {query};
}
