import { createHash } from 'node:crypto';
import { normalizeSnapshot } from './index.mjs';

// Independent deterministic visualizations over explicit validated Cytisus snapshots.
// Layouts are computed from the selected project statistics.
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const canon = value => JSON.stringify(value, (_k, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort(cmp).map(k => [k, v[k]])) : v);
const hash = value => createHash('sha256').update(typeof value === 'string' ? value : canon(value), 'utf8').digest('hex');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
// XML 1.0 forbids control characters even when escaped.
const esc = value => String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\ufffd').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
const short = (s, n=18) => [...s].length > n ? [...s].slice(0,n-1).join('')+'…' : s;
const pick = (arr, all, field) => {
  if (arr === undefined) return all.map(x => x.id);
  if (!Array.isArray(arr) || arr.some(x => typeof x !== 'string')) fail('INVALID_QUERY', `${field} 必须是 ID 数组。`);
  const known = new Set(all.map(x => x.id)); const result = [...new Set(arr)].sort(cmp);
  if (result.some(x => !known.has(x))) fail('INVALID_QUERY', `${field} 包含未知 ID。`);
  return result;
};
const num = v => Number(v.toFixed(3));
const palette = ['#2b6e84','#42948f','#c1854c','#9069a4','#617ba4','#a65764','#7a9254','#be806d'];
const svgHead = (title, metadata) => `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="700" viewBox="0 0 1000 700" role="img" aria-label="${esc(title)}"><metadata>${esc(canon(metadata))}</metadata><rect width="1000" height="700" fill="#fff"/><text x="34" y="40" font-family="sans-serif" font-size="22" fill="#24333d">${esc(title)}</text>`;
const footer = text => `<text x="34" y="682" font-family="sans-serif" font-size="12" fill="#536572">${esc(text)}</text></svg>`;
const empty = text => `<text x="500" y="345" text-anchor="middle" font-family="sans-serif" font-size="18" fill="#536572">${esc(text)}</text>`;

/**
 * Each plotted unit is one direct reference. Parent totals sum selected child
 * subtrees; parent totals are labels/group boundaries, never an extra unit.
 * Skipping an ancestor reconnects the descendant to its nearest selected
 * ancestor, which keeps explicitly selected codes without inventing totals.
 */
function hierarchy(snapshot, sources, codes, refs) {
  const selected = new Set(codes.map(x=>x.id)), all = new Map(snapshot.codes.map(x=>[x.id,x]));
  const map = new Map(codes.map(x=>[x.id,{id:x.id,name:x.name,parentId:null,direct:0,aggregate:0,referenceIds:[],children:[]}]));
  for (const r of refs) { const n=map.get(r.codeId); n.direct++; n.referenceIds.push(r.id); }
  const roots=[];
  for (const code of codes) {
    let p=code.parentId;
    while (p && !selected.has(p)) p=all.get(p).parentId;
    const n=map.get(code.id); n.parentId=p;
    if(p) map.get(p).children.push(n); else roots.push(n);
  }
  const visit = n => { n.aggregate=n.direct; for(const c of n.children){visit(c);n.aggregate+=c.aggregate;} };
  for(const n of roots) visit(n);
  const flatten = [];
  const walk=(n,depth)=>{flatten.push({id:n.id,name:n.name,parentId:n.parentId,depth,direct:n.direct,aggregate:n.aggregate,referenceIds:n.referenceIds});for(const c of n.children)walk(c,depth+1);};
  for(const n of roots) walk(n,0);
  return {roots, nodes:flatten, total:refs.length, selectedSourceCount:sources.length};
}
function treemap(tree) {
  if (!tree.total) return empty('所选范围没有正式编码引用');
  let out='', seq=0;
  function group(items,x,y,w,h,depth) {
    const positive=items.filter(i=>i.weight>0); const total=positive.reduce((a,i)=>a+i.weight,0); let cursor=0;
    for(const item of positive){
      const fraction=item.weight/total;
      const vertical=depth%2===0; const ix=vertical?x+w*cursor:x, iy=vertical?y:y+h*cursor;
      const iw=vertical?w*fraction:w, ih=vertical?h:h*fraction; cursor+=fraction;
      const n=item.node, color=palette[(seq++)%palette.length];
      if(item.self){
        out+=`<rect x="${num(ix+1)}" y="${num(iy+1)}" width="${num(Math.max(0,iw-2))}" height="${num(Math.max(0,ih-2))}" fill="${color}"><title>${esc(n.name)}：直接引用 ${n.direct}；所选层级合计 ${n.aggregate}</title></rect>`;
        if(iw>70&&ih>30) out+=`<text x="${num(ix+5)}" y="${num(iy+18)}" font-family="sans-serif" font-size="12" fill="#fff">${esc(short(n.name,Math.max(5,Math.floor(iw/12))))} ${n.direct}</text>`;
      } else {
        out+=`<rect x="${num(ix)}" y="${num(iy)}" width="${num(iw)}" height="${num(ih)}" fill="none" stroke="#fff" stroke-width="2"><title>${esc(n.name)}：直接 ${n.direct}；所选层级合计 ${n.aggregate}</title></rect>`;
        const parts=[...(n.direct?[{node:n,weight:n.direct,self:true}]:[]),...n.children.map(c=>({node:c,weight:c.aggregate,self:false}))];
        if(parts.length) group(parts,ix,iy,iw,ih,depth+1);
      }
    }
  }
  group(tree.roots.map(n=>({node:n,weight:n.aggregate,self:false})),34,62,932,590,0); return out;
}
function sunburst(tree) {
  if(!tree.total) return empty('所选范围没有正式编码引用');
  const depth=Math.max(...tree.nodes.map(n=>n.depth));
  // Deep hierarchies remain represented in data; reject visually illegible rings.
  if(depth>=25) fail('ANALYSIS_LIMIT','旭日图最多显示 25 层编码，请缩小范围。');
  const cx=500,cy=355,ring=265/(depth+1), point=(r,a)=>[cx+r*Math.cos(a),cy+r*Math.sin(a)]; let out='',seq=0;
  function visit(n,a,b,d){
    const r1=d*ring,r2=(d+1)*ring, span=b-a, end=span>=Math.PI*2-1e-5?b-1e-4:b;
    const p1=point(r2,a),p2=point(r2,end),p3=point(r1,end),p4=point(r1,a),large=span>Math.PI?1:0;
    const path=r1===0?`M ${cx} ${cy} L ${num(p1[0])} ${num(p1[1])} A ${num(r2)} ${num(r2)} 0 ${large} 1 ${num(p2[0])} ${num(p2[1])} Z`:`M ${num(p1[0])} ${num(p1[1])} A ${num(r2)} ${num(r2)} 0 ${large} 1 ${num(p2[0])} ${num(p2[1])} L ${num(p3[0])} ${num(p3[1])} A ${num(r1)} ${num(r1)} 0 ${large} 0 ${num(p4[0])} ${num(p4[1])} Z`;
    out+=`<path d="${path}" fill="${palette[(seq++)%palette.length]}" stroke="#fff"><title>${esc(n.name)}：直接引用 ${n.direct}；所选层级合计 ${n.aggregate}</title></path>`;
    const labelRadius=(r1+r2)/2, labelPoint=point(labelRadius,(a+b)/2);
    if(ring>26 && span*labelRadius>90) out+=`<text x="${num(labelPoint[0])}" y="${num(labelPoint[1]+4)}" text-anchor="middle" font-family="sans-serif" font-size="11" fill="#fff">${esc(short(n.name,9))}</text>`;
    let cursor=a+span*n.direct/n.aggregate;
    // The parent's direct references occupy a real subsegment at the next
    // level; render it explicitly instead of leaving an ambiguous blank.
    if(n.direct && n.children.length){
      const directEnd=cursor, directSpan=directEnd-a, arcEnd=directSpan>=Math.PI*2-1e-5?directEnd-1e-4:directEnd;
      const outer=r2+ring, q1=point(outer,a),q2=point(outer,arcEnd),q3=point(r2,arcEnd),q4=point(r2,a),largeDirect=directSpan>Math.PI?1:0;
      const directPath=`M ${num(q1[0])} ${num(q1[1])} A ${num(outer)} ${num(outer)} 0 ${largeDirect} 1 ${num(q2[0])} ${num(q2[1])} L ${num(q3[0])} ${num(q3[1])} A ${num(r2)} ${num(r2)} 0 ${largeDirect} 0 ${num(q4[0])} ${num(q4[1])} Z`;
      out+=`<path d="${directPath}" fill="#d4dce0" stroke="#fff"><title>${esc(n.name)}：自身直接引用 ${n.direct}</title></path>`;
      const mid=point((r2+outer)/2,(a+directEnd)/2);
      if(ring>26 && directSpan*(r2+outer)/2>90) out+=`<text x="${num(mid[0])}" y="${num(mid[1]+4)}" text-anchor="middle" font-family="sans-serif" font-size="11" fill="#24333d">自身 ${n.direct}</text>`;
    }
    for(const c of n.children) if(c.aggregate){const e=cursor+span*c.aggregate/n.aggregate;visit(c,cursor,e,d+1);cursor=e;}
  }
  let cursor=-Math.PI/2; for(const n of tree.roots) if(n.aggregate){const end=cursor+Math.PI*2*n.aggregate/tree.total;visit(n,cursor,end,0);cursor=end;}
  return out;
}
function association(sources,codes,cases,refs,focusType,focusIds) {
  const items=focusType==='code'?codes:focusType==='case'?cases:sources, others=focusType==='code'?sources:codes;
  const itemKey=focusType==='code'?'codeId':'sourceId', otherKey=focusType==='code'?'sourceId':'codeId';
  const map=new Map(items.map(x=>[x.id,x]));
  if(focusIds.some(id=>!map.has(id))) fail('INVALID_QUERY','图形对象不在所选范围中。');
  const totals=new Map(others.map(x=>[x.id,{id:x.id,name:x.name,values:focusIds.map(()=>({count:0,referenceIds:[],...(focusType==='case'?{sourceIds:[]}: {})}))}]));
  if(focusType==='case') {
    const sourceSet=new Set(sources.map(x=>x.id));
    const scope=focusIds.map(id=>new Set(map.get(id).sourceIds.filter(sourceId=>sourceSet.has(sourceId))));
    for(const r of refs) for(let i=0;i<scope.length;i++) if(scope[i].has(r.sourceId)) {
      const v=totals.get(r.codeId).values[i]; v.count++;v.referenceIds.push(r.id);v.sourceIds.push(r.sourceId);
    }
    for(const target of totals.values())for(const value of target.values)value.sourceIds=[...new Set(value.sourceIds)].sort(cmp);
  } else {
    for(const r of refs){const i=focusIds.indexOf(r[itemKey]);if(i!==-1){const v=totals.get(r[otherKey]).values[i];v.count++;v.referenceIds.push(r.id);}}
  }
  const neighbors=[...totals.values()].filter(x=>x.values.some(v=>v.count)).sort((a,b)=>cmp(a.id,b.id));
  if(neighbors.length>40) fail('ANALYSIS_LIMIT','关系图最多 40 个关联对象，请缩小资料或编码范围。');
  const selectedSources=new Set(sources.map(x=>x.id));
  return {focusType,items:focusIds.map(id=>({id,name:map.get(id).name,...(focusType==='case'?{sourceIds:map.get(id).sourceIds.filter(sourceId=>selectedSources.has(sourceId))}:{})})), neighbors};
}
function network(data) {
  if(!data.neighbors.length) return empty('所选对象在当前范围没有正式编码关联');
  let out='', n=data.neighbors.length, two=data.items.length===2;
  const centers=two?[[170,350],[830,350]]:[[500,350]];
  for(let i=0;i<n;i++){
    const target=data.neighbors[i], angle=-Math.PI/2+2*Math.PI*i/n;
    const x=two?500+110*Math.cos(angle):500+275*Math.cos(angle),y=350+265*Math.sin(angle);
    for(let j=0;j<data.items.length;j++) if(target.values[j].count){
      out+=`<line x1="${centers[j][0]}" y1="${centers[j][1]}" x2="${num(x)}" y2="${num(y)}" stroke="${palette[j]}" stroke-opacity=".58" stroke-width="${Math.min(7,1+Math.sqrt(target.values[j].count))}"><title>${esc(data.items[j].name)} → ${esc(target.name)}：${target.values[j].count} 条直接引用</title></line>`;
    }
    out+=`<circle cx="${num(x)}" cy="${num(y)}" r="7" fill="#bd8054"><title>${esc(target.name)}；${target.values.map((v,j)=>`${data.items[j].name}：${v.count}`).map(esc).join('；')}</title></circle>`;
    const left=x>500; out+=`<text x="${num(x+(left?10:-10))}" y="${num(y+4)}" text-anchor="${left?'start':'end'}" font-family="sans-serif" font-size="11">${esc(short(target.name,13))}</text>`;
  }
  for(let j=0;j<data.items.length;j++) out+=`<circle cx="${centers[j][0]}" cy="${centers[j][1]}" r="31" fill="${palette[j]}"><title>${esc(data.items[j].name)}</title></circle><text x="${centers[j][0]}" y="${centers[j][1]+49}" text-anchor="middle" font-family="sans-serif" font-size="13">${esc(short(data.items[j].name,16))}</text>`;
  return out;
}
export function buildStructureVisualization(raw, options={}) {
  if(!options || typeof options!=='object' || Array.isArray(options)) fail('INVALID_QUERY','图形选项必须为对象。');
  const allowed=new Set(['kind','sourceIds','codeIds','caseIds','itemType','itemIds','focusType','focusId']);
  if(Object.keys(options).some(x=>!allowed.has(x))) fail('INVALID_QUERY','包含不支持的图形选项。');
  const {kind}=options; if(!['treemap','sunburst','comparison','explore'].includes(kind)) fail('INVALID_QUERY','不支持的结构图类型。');
  const snapshot=normalizeSnapshot(raw), sourceIds=pick(options.sourceIds,snapshot.sources,'sourceIds'), codeIds=pick(options.codeIds,snapshot.codes,'codeIds');
  if(codeIds.length>200 || sourceIds.length>500) fail('ANALYSIS_LIMIT','结构图最多 200 个编码和 500 份资料，请缩小范围。');
  const ss=new Set(sourceIds), cs=new Set(codeIds), sources=snapshot.sources.filter(x=>ss.has(x.id)), codes=snapshot.codes.filter(x=>cs.has(x.id));
  const refs=snapshot.references.filter(r=>ss.has(r.sourceId)&&cs.has(r.codeId));
  const query={kind,sourceIds,codeIds}; let data, body,title,rule;
  if(kind==='treemap'||kind==='sunburst') {
    if(options.itemType!==undefined||options.itemIds!==undefined||options.focusType!==undefined||options.focusId!==undefined||options.caseIds!==undefined) fail('INVALID_QUERY','层级图不接受比较或探索参数。');
    const tree=hierarchy(snapshot,sources,codes,refs); data={nodes:tree.nodes,total:tree.total,selectedSourceCount:tree.selectedSourceCount};
    title=kind==='treemap'?'编码层级矩形树图':'编码层级旭日图'; body=kind==='treemap'?treemap(tree):sunburst(tree);
    rule='面积或角度按直接正式引用条数；父项合计含选中后代，每条引用只分配一次；旭日图浅灰色为父项自身直接引用。';
  } else {
    let focusType,ids;
    if(kind==='comparison') {
      if(options.focusType!==undefined||options.focusId!==undefined) fail('INVALID_QUERY','比较图不接受探索参数。');
      focusType=options.itemType;ids=options.itemIds;
      if(!['source','code','case'].includes(focusType)||!Array.isArray(ids)||ids.length!==2||ids.some(x=>typeof x!=='string')||ids[0]===ids[1]) fail('INVALID_QUERY','比较图需要两个不同的资料、编码或案例 ID。');
      ids=[...ids].sort(cmp); Object.assign(query,{itemType:focusType,itemIds:ids});title='资料 / 编码 / 案例关联比较图';
    } else {
      if(options.itemType!==undefined||options.itemIds!==undefined) fail('INVALID_QUERY','探索图不接受比较参数。');
      focusType=options.focusType; ids=[options.focusId];
      if(!['source','code','case'].includes(focusType)||typeof ids[0]!=='string') fail('INVALID_QUERY','探索图需要明确一个资料、编码或案例 ID。');
      Object.assign(query,{focusType,focusId:ids[0]});title='资料 / 编码 / 案例关联探索图';
    }
    if(focusType!=='case' && options.caseIds!==undefined) fail('INVALID_QUERY','caseIds 仅用于案例比较或探索。');
    const caseIds=focusType==='case'?pick(options.caseIds,snapshot.cases,'caseIds'):[];
    if(focusType==='case') query.caseIds=caseIds;
    const selectedCaseIds=new Set(caseIds), cases=snapshot.cases.filter(x=>selectedCaseIds.has(x.id));
    data=association(sources,codes,cases,refs,focusType,ids);body=network(data);
    rule=focusType==='case'?'案例按显式关联的所选整份资料计数；共享资料分别计入各案例，不推断说话人。连线为直接引用，非因果。':'连线仅表示所选范围内实际存在的直接正式编码引用；线宽表示引用条数，不代表因果或语义相似度。';
  }
  const includedReferenceIds=['comparison','explore'].includes(kind)?[...new Set(data.neighbors.flatMap(n=>n.values.flatMap(v=>v.referenceIds)))].sort(cmp):refs.map(r=>r.id);
  const manifest={visualizationVersion:'1.0.0',project:snapshot.project,origin:snapshot.origin,coordinateSystem:snapshot.coordinateSystem,snapshotSha256:hash(snapshot),query,querySha256:hash(query),rule,sourceVersions:sources.map(({id,version,sha256,length})=>({id,version,sha256,length})),referenceIds:includedReferenceIds,warnings:[...(snapshot.origin.kind==='synthetic'?['SYNTHETIC TEST DATA']:[]),...(snapshot.origin.kind==='unknown'?['来源未经验证']:[]),'布局依据所选资料和正式引用计算。']};
  manifest.resultSha256=hash(data);
  const svg=svgHead(title,manifest)+body+footer(rule);
  return {svg,data,manifest};
}
