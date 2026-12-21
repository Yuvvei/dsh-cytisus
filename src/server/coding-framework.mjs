// Keep the reference scoped to this task. Historical tasks may have no framework.
export function codingFramework(protocol) {
  return protocol.approach==='deductive' && protocol.assistant!=='literature' && protocol.theoryFramework
    ? {approach:'deductive',theoryFramework:protocol.theoryFramework}
    : {};
}
