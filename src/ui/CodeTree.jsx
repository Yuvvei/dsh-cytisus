import React, {useEffect, useMemo, useRef, useState} from 'react';
import {Icon} from './icons.jsx';
import {CODE_TREE_INDENT, codeTreeIndent, codeTreePath, codeTreeRows} from './code-tree.mjs';
import './CodeTree.css';

export function CodeTree({codes, term, selectedCode, onSelectCode, onEditCode, onDeleteCode, onCreate, readOnly=false}) {
  const [expanded, setExpanded] = useState(() => new Set());
  const [searchState, setSearchState] = useState({term: '', collapsed: new Set()});
  const [openMenu, setOpenMenu] = useState(null);
  const menuRef = useRef(null);
  const rowRefs = useRef(new Map());
  const scrollRequest = useRef(null);
  const previousSelection = useRef(selectedCode);
  const previousCodes = useRef(codes);
  const byId = useMemo(() => new Map(codes.map(code => [code.id, code])), [codes]);
  useEffect(() => {
    const previousById = new Map(previousCodes.current.map(code => [code.id, code]));
    const byId = new Map(codes.map(code => [code.id, code]));
    const changedPaths = codes.filter(code => !previousById.has(code.id) || previousById.get(code.id).parentId !== code.parentId);
    if (changedPaths.length && previousById.size) {
      setExpanded(previous => {
        const next = new Set(previous);
        for (const code of changedPaths) {
          let parent = byId.get(code.parentId);
          const visited = new Set();
          while (parent && !visited.has(parent.id)) {
            visited.add(parent.id);
            next.add(parent.id);
            parent = byId.get(parent.parentId);
          }
        }
        return next;
      });
    }
    previousCodes.current = codes;
  }, [codes]);
  useEffect(() => {
    if (previousSelection.current === selectedCode) return;
    const code = codes.find(item => item.id === selectedCode);
    if (!code) { previousSelection.current = selectedCode; return; }
    previousSelection.current = selectedCode;
    const byId = new Map(codes.map(item => [item.id, item]));
    const ancestors = new Set();
    let parent = byId.get(code.parentId);
    while (parent && !ancestors.has(parent.id)) {
      ancestors.add(parent.id);
      parent = byId.get(parent.parentId);
    }
    scrollRequest.current = selectedCode;
    setExpanded(previous => new Set([...previous, ...ancestors]));
    if (term) setSearchState(previous => {
      const collapsed = new Set(previous.term === term ? previous.collapsed : []);
      for (const id of ancestors) collapsed.delete(id);
      return {term, collapsed};
    });
  }, [selectedCode, codes, term]);
  useEffect(() => {
    if (scrollRequest.current !== selectedCode) return;
    const frame = requestAnimationFrame(() => {
      if (scrollRequest.current !== selectedCode) return;
      scrollRequest.current = null;
      const row = rowRefs.current.get(selectedCode);
      const scroll = row?.closest('.sidebar-scroll');
      if (!row || !scroll || !row.getClientRects().length) return;
      const bounds = row.getBoundingClientRect(), viewport = scroll.getBoundingClientRect();
      if (bounds.top < viewport.top) scroll.scrollTop -= viewport.top - bounds.top;
      else if (bounds.bottom > viewport.bottom) scroll.scrollTop += bounds.bottom - viewport.bottom;
      if (bounds.left < viewport.left) scroll.scrollLeft -= viewport.left - bounds.left;
      else if (bounds.right > viewport.right) scroll.scrollLeft += bounds.right - viewport.right;
    });
    return () => cancelAnimationFrame(frame);
  }, [selectedCode, expanded, searchState, term]);
  // Opening the ⋯ menu moves focus to the first item, so keyboard users can act
  // on a row without tabbing through every other row's trigger first.
  useEffect(() => {
    if (openMenu === null) return;
    const frame = requestAnimationFrame(() => {
      const menu = menuRef.current;
      if (!menu) return;
      menu.scrollIntoView({block: 'nearest', inline: 'nearest'});
      menu.querySelector('[role="menuitem"]')?.focus({preventScroll: true});
    });
    return () => cancelAnimationFrame(frame);
  }, [openMenu]);
  const searchCollapsed = searchState.term === term ? searchState.collapsed : new Set();
  const rows = useMemo(() => codeTreeRows(codes, term, expanded, searchCollapsed, selectedCode), [codes, term, expanded, searchState, selectedCode]);
  const toggle = (id, isExpanded) => {
    if (term) {
      setSearchState(previous => {
        const next = new Set(previous.term === term ? previous.collapsed : []);
        if (isExpanded) next.add(id); else next.delete(id);
        return {term, collapsed: next};
      });
    } else {
      setExpanded(previous => {
        const next = new Set(previous);
        if (isExpanded) next.delete(id); else next.add(id);
        return next;
      });
    }
  };
  const moveInMenu = event => {
    const items = [...event.currentTarget.querySelectorAll('[role="menuitem"]')];
    if (!items.length) return;
    const index = items.indexOf(document.activeElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      items[(index + step + items.length) % items.length]?.focus();
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      items[event.key === 'Home' ? 0 : items.length - 1]?.focus();
    } else if (event.key === 'Tab') {
      // Closing the menu removes the focused item, so move focus explicitly to
      // the control after (or before) the ⋯ trigger instead of dropping to body.
      event.preventDefault();
      const trigger = event.currentTarget.closest('.code-row-wrap')?.querySelector('.code-menu-trigger');
      setOpenMenu(null);
      if (!trigger) return;
      const focusables = [...document.querySelectorAll('button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),a[href],[tabindex]:not([tabindex="-1"])')].filter(node => node.getClientRects().length && !node.closest('.code-menu'));
      const index = focusables.indexOf(trigger);
      if (index >= 0) focusables[index + (event.shiftKey ? -1 : 1)]?.focus();
    }
  };
  return <div className={readOnly?'code-list code-list-readonly':'code-list'}>
    {rows.map(({code, depth, hasVisibleChildren, isExpanded}) => {
      const path = codeTreePath(code, byId);
      const title = `${path.truncated ? '… / ' : ''}${path.names.length ? `${path.names.join(' / ')} / ` : ''}${code.name}`;
      const count = code.referenceCount || 0;
      return <div key={code.id} ref={node => {if (node) rowRefs.current.set(code.id, node); else rowRefs.current.delete(code.id);}} className={`code-row-wrap ${selectedCode === code.id ? 'chosen-code' : ''}`} onBlur={event => {if (!event.currentTarget.contains(event.relatedTarget)) setOpenMenu(null);}} onKeyDown={event => {if (event.key === 'Escape') {setOpenMenu(null); event.currentTarget.querySelector('.code-menu-trigger')?.focus();}}}>
        <div className="code-row-main" style={{paddingLeft: readOnly?6+Math.min(depth,CODE_TREE_INDENT.maxDepth)*16:codeTreeIndent(depth), '--code-depth': String(Math.min(depth, CODE_TREE_INDENT.maxDepth))}}>
          {hasVisibleChildren ? <button className="code-tree-toggle" aria-label={`${isExpanded ? '收起' : '展开'} ${code.name}`} aria-expanded={isExpanded} onClick={() => toggle(code.id, isExpanded)}><svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12"><path d={isExpanded ? 'M2.5 4.5 6 8l3.5-3.5' : 'M4.5 2.5 8 6l-3.5 3.5'} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg></button> : <span className="code-tree-spacer" aria-hidden="true"/>}
          <button title={readOnly?title:`${title} · 双击编辑`} aria-label={`${title}，第 ${depth + 1} 级${count ? `，${count} 条引用` : ''}`} className="code-row" aria-pressed={selectedCode === code.id} onClick={() => onSelectCode(code.id)} onDoubleClick={readOnly?undefined:() => onEditCode(code)}><span className="color-dot" style={{backgroundColor: ['#183b78', '#315ce8', '#65b8ed'][Math.min(depth, 2)]}}/><span>{code.name}</span><small>{count}</small></button>
        </div>
        {!readOnly?<button className="code-menu-trigger" aria-label={`${code.name} 的操作`} aria-expanded={openMenu === code.id} aria-haspopup="menu" onClick={() => setOpenMenu(openMenu === code.id ? null : code.id)}>⋯</button>:null}
        {openMenu === code.id ? <div ref={menuRef} className="code-menu" role="menu" aria-label={`${code.name} 的操作`} onKeyDown={moveInMenu}><button role="menuitem" onClick={event => {const trigger = event.currentTarget.closest('.code-row-wrap')?.querySelector('.code-menu-trigger'); setOpenMenu(null); trigger?.focus(); onEditCode(code);}}>编辑</button><button role="menuitem" className="danger" onClick={event => {const trigger = event.currentTarget.closest('.code-row-wrap')?.querySelector('.code-menu-trigger'); setOpenMenu(null); trigger?.focus(); onDeleteCode(code);}}>删除</button></div> : null}
      </div>
    })}
    {!codes.length&&!readOnly ? <button className="empty-code" onClick={onCreate}><Icon name="plus" size={16}/>创建第一个编码</button> : term && !rows.length ? <p className="empty-sidebar">没有匹配的编码</p> : null}
  </div>;
}
