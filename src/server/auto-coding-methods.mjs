export const DEFAULT_AUTO_CODING_METHOD = 'content-analysis';

const methods = new Map([
  ['content-analysis', [
    '从具体意义单元归类，写清类别定义、纳入及排除边界。',
    '保留说话人、否定、条件和前后变化，以逐字引文支持归类并记录反例。',
    '出现次数只用于描述所选范围，不能据此推断重要性。',
  ]],
  ['framework', [
    '按研究者确认的维度组织个案摘要和跨案例差异，为各项判断保存案例出处。',
    '区分未问、未提及、明确否定和资料不足。该维度未被问及且当事人也未主动谈到，标为未问；已问但回答没有说明该维度，标为未提及。状态为肯定或否定的格子必须引用同一案例、同一维度的证据。',
    '在报告中交付上述结果，方法本身不要求另有案例矩阵界面。',
  ]],
  ['thematic-reflexive', [
    '从编码发展候选主题，说明主题的中心意义、范围和边界。',
    '列出支持和挑战解释的引文；同一案例可以挑战旧解释、支持修订后的解释，需写清对应关系。主题修订理由须核对案例编号及引文，原文未交代的办理结果标为未知。',
    '留出研究者反思和取舍空间；不得以研究者身份生成已经完成的反思。',
  ]],
]);

export const AUTO_CODING_METHODS = Object.freeze([...methods.keys()]);

export function autoCodingMethodRules(method = DEFAULT_AUTO_CODING_METHOD) {
  const rules = methods.get(method);
  if (!rules) {
    throw Object.assign(new Error('该研究方法尚未开放应用内自动编码。'), {code:'AUTO_CODING_METHOD_UNAVAILABLE'});
  }
  return [...rules];
}
