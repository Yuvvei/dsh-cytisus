import {z} from 'zod';

const id=z.string().min(1).max(200), date=z.string().datetime(), hash=z.string().regex(/^[a-f0-9]{64}$/);
export const citationSchema=z.strictObject({documentId:id,start:z.number().int().nonnegative(),end:z.number().int().positive(),quote:z.string().min(1).max(100000),sha256:hash});
const cellSchema=z.strictObject({caseId:id,codeId:id,summary:z.string().max(3000),counterpoint:z.string().max(1500),citations:z.array(citationSchema).max(20),status:z.enum(['draft','approved']),inputHash:hash,actor:id,updatedAt:date});
const archivedMatrixSchema=z.strictObject({id:z.string().uuid(),name:z.string().trim().min(1).max(200),caseIds:z.array(id).min(1).max(50),codeIds:z.array(id).min(1).max(30),scope:z.enum(['direct','aggregate']),cells:z.array(cellSchema).max(500),createdAt:date});

const fail = (code,message) => { throw Object.assign(new Error(message), {code,status:422}); };

export function validateArchivedMatrices(items) {
  for (const matrix of items) {
    if (!archivedMatrixSchema.safeParse(matrix).success) fail('INVALID_ARCHIVED_MATRIX','旧版矩阵存档格式无效。');
    const cases = new Set(matrix.caseIds), codes = new Set(matrix.codeIds), seen = new Set();
    if (cases.size !== matrix.caseIds.length || codes.size !== matrix.codeIds.length || cases.size * codes.size > 500) fail('INVALID_ARCHIVED_MATRIX','旧版矩阵存档含重复行列或超过格数上限。');
    for (const cell of matrix.cells) {
      const key = JSON.stringify([cell.caseId,cell.codeId]);
      if (!cases.has(cell.caseId) || !codes.has(cell.codeId) || seen.has(key) ||
          cell.citations.some(e => e.start >= e.end || e.end - e.start !== e.quote.length) ||
          ((cell.summary.trim() || cell.counterpoint.trim()) && !cell.citations.length)) {
        fail('INVALID_ARCHIVED_MATRIX','旧版矩阵存档的格子或引文结构无效。');
      }
      seen.add(key);
    }
  }
}
