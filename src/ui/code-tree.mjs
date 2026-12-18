// Build the visible rows without changing the persisted encoding hierarchy.
export function codeTreeRows(codes, term, expanded, searchCollapsed = new Set(), selectedId = '') {
  const children = new Map();
  const byId = new Map(codes.map(code => [code.id, code]));
  for (const code of codes) {
    const parentId = byId.has(code.parentId) ? code.parentId : null;
    if (!children.has(parentId)) children.set(parentId, []);
    children.get(parentId).push(code);
  }
  const included = new Set();
  if (term) {
    // A match keeps its own branch: descendants stay reachable through the
    // expander instead of disappearing just because their names do not match.
    const branches = new Set();
    const pending = codes.filter(code => code.name.toLocaleLowerCase().includes(term));
    while (pending.length) {
      const code = pending.pop();
      for (const child of children.get(code.id) || []) {
        if (branches.has(child.id)) continue;
        branches.add(child.id);
        pending.push(child);
      }
    }
    for (const code of codes) {
      if (!code.name.toLocaleLowerCase().includes(term) && !branches.has(code.id)) continue;
      let current = code;
      while (current && !included.has(current.id)) {
        included.add(current.id);
        current = byId.get(current.parentId);
      }
    }
    // Keep the current selection visible while searching, even when it does not
    // match, so selecting a context row never wipes the search box.
    let current = byId.get(selectedId);
    while (current && !included.has(current.id)) {
      included.add(current.id);
      current = byId.get(current.parentId);
    }
  }
  const rows = [];
  const roots = children.get(null) || [];
  const stack = roots.slice().reverse().map(code => ({code, depth: 0}));
  while (stack.length) {
    const {code, depth} = stack.pop();
    if (term && !included.has(code.id)) continue;
    const childCodes = children.get(code.id) || [];
    const hasChildren = childCodes.length > 0;
    const hasVisibleChildren = hasChildren && (!term || childCodes.some(child => included.has(child.id)));
    const isExpanded = hasVisibleChildren && (term ? !searchCollapsed.has(code.id) : expanded.has(code.id));
    rows.push({code, depth, hasChildren, hasVisibleChildren, isExpanded});
    if (isExpanded) {
      for (let i = childCodes.length - 1; i >= 0; i--) stack.push({code: childCodes[i], depth: depth + 1});
    }
  }
  return rows;
}

// Indentation stops growing after a few levels so long Chinese code names keep
// room in a narrow sidebar; deeper levels are still identified by the row title
// and by the code details panel, which always shows the full path and level.
export const CODE_TREE_INDENT = {base: 6, step: 10, maxDepth: 6};

export function codeTreeIndent(depth) {
  const level = Math.min(Math.max(0, Math.trunc(depth) || 0), CODE_TREE_INDENT.maxDepth);
  return CODE_TREE_INDENT.base + level * CODE_TREE_INDENT.step;
}

// Ancestor names for the row tooltip, capped so pathological or cyclic
// hierarchies cannot build an unbounded string.
export function codeTreePath(code, byId, limit = 8) {
  const names = [];
  const seen = new Set(code ? [code.id] : []);
  let node = code ? byId.get(code.parentId) : null;
  while (node && !seen.has(node.id) && names.length < limit) {
    seen.add(node.id);
    names.unshift(node.name);
    node = byId.get(node.parentId);
  }
  return {names, truncated: Boolean(node)};
}
