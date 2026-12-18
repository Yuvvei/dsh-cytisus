import {z} from 'zod';

const id=z.string().min(1).max(200);
const nodeId=z.string().min(1).max(100);
const node=z.strictObject({id:nodeId,label:z.string().min(1).max(200),parentId:nodeId.optional(),sourceId:id.optional(),codeId:id.optional()});
const edge=z.strictObject({from:nodeId,to:nodeId,label:z.string().min(1).max(200).optional()});
export const visualizationSchema=z.strictObject({
  kind:z.enum(['wordcloud','wordtree','treemap','sunburst','comparison','explore','cluster','mindmap','conceptmap','projectmap']),
  sourceIds:z.array(id).max(500).optional(),codeIds:z.array(id).max(200).optional(),caseIds:z.array(id).max(500).optional(),
  term:z.string().min(1).max(100).optional(),stopWords:z.array(z.string().min(1).max(100)).max(1000).optional(),
  keepWords:z.array(z.string().min(1).max(100)).max(1000).optional().describe('免除内置停用分类的词；仍受词长限制，自定义 stopWords 优先。'),
  stopCategories:z.array(z.enum(['particle','number','connector','foreign','pronoun','subjective'])).max(6).optional().describe('默认启用全部分类；传空数组关闭分类筛选。particle 语气词，number 数字及含“一”的分词，connector 连接词，foreign 外文词，pronoun 人称代词，subjective 感觉/觉得。'),
  minWordLength:z.number().int().min(1).max(100).optional().describe('词语最少字素簇数，默认 2；不改变 UTF-16 原文坐标。'),maxWordLength:z.number().int().min(1).max(100).optional().describe('词语最多字素簇数，省略则不限。'),layout:z.enum(['frequency','cloud']).optional().describe('词频图布局：frequency 为词频图，cloud 为词云图。'),
  maxWords:z.number().int().min(1).max(100).optional(),contextLength:z.number().int().min(1).max(80).optional(),
  itemType:z.enum(['source','code','case']).optional(),itemIds:z.array(id).length(2).optional(),
  focusType:z.enum(['source','code','case']).optional(),focusId:id.optional(),
  nodes:z.array(node).max(100).optional(),edges:z.array(edge).max(250).optional()
});
