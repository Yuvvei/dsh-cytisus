export const MIN_GENERATED_DIMENSIONS = 3;

export function generatedCodebookStructureIssues(items,targetDepth,minimumRoots=MIN_GENERATED_DIMENSIONS) {
  const roots=items.filter(item=>item.parentKey==null);
  const parents=new Set(items.map(item=>item.parentKey));
  const issues=[];
  if (roots.length<minimumRoots) {
    issues.push(`自动生成的码本至少需要 ${minimumRoots} 个一级维度，当前有 ${roots.length} 个。`);
  }
  if (targetDepth>=2) {
    const missing=roots.filter(item=>!parents.has(item.key));
    if (missing.length) issues.push('下列一级维度至少需要一个二级编码：'+missing.map(item=>'「'+item.name+'」').join('、')+'。');
  }
  return issues;
}
