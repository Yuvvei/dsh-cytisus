import { createHash } from 'node:crypto';
import { normalizeSnapshot } from './index.mjs';

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const cmp = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const canonical = value => JSON.stringify(value, (_key,item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort(cmp).map(k=>[k,item[k]])) : item);
const hash = value => createHash('sha256').update(typeof value === 'string' ? value : canonical(value),'utf8').digest('hex');
const xml = value => String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c])).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu,'�');
const clip = (s,n) => { const units=Array.from(s); return units.slice(0,n).join('')+(units.length>n?'…':''); };
const string = (value,name,max=200) => { if (typeof value!=='string' || !value.trim() || value.length>max || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)) fail('INVALID_QUERY', `${name} 必须是有效且不超过 ${max} 单元的非空文本。`); return value; };
const keys = (object, allowed, name) => { if (!object || typeof object!=='object' || Array.isArray(object) || Object.keys(object).some(k=>!allowed.includes(k))) fail('INVALID_QUERY', `${name} 的字段无效。`); };
const ids = (input, map, field) => { if(input===undefined) return [...map.keys()].sort(cmp); if(!Array.isArray(input) || input.some(id=>typeof id!=='string'||!map.has(id))) fail('INVALID_QUERY',`${field} 包含未知 ID。`); return [...new Set(input)].sort(cmp); };

/** Independent visualization. Manual relationships are interpretations, not automated evidence. */
export function buildMapVisualization(raw, options={}) {
  keys(options,['kind','nodes','edges','sourceIds','codeIds'],'图示选项');
  const {kind}=options;
  if(!['mindmap','conceptmap','projectmap'].includes(kind)) fail('INVALID_QUERY','kind 须为 mindmap、conceptmap 或 projectmap。');
  const snapshot=normalizeSnapshot(raw), sources=new Map(snapshot.sources.map(s=>[s.id,s])), codes=new Map(snapshot.codes.map(c=>[c.id,c]));
  let nodes, edges, query;
  if(kind==='projectmap') {
    if(options.nodes!==undefined || options.edges!==undefined) fail('INVALID_QUERY','项目关联图由项目数据生成，不接受手工节点或连线。');
    const sourceIds=ids(options.sourceIds,sources,'sourceIds'), codeIds=ids(options.codeIds,codes,'codeIds');
    if(sourceIds.length+codeIds.length>100) fail('ANALYSIS_LIMIT','项目关联图最多 100 个节点，请缩小范围。');
    const sourceSet=new Set(sourceIds), codeSet=new Set(codeIds);
    nodes=[...sourceIds.map(id=>({id:`source:${id}`,label:sources.get(id).name,type:'source',sourceId:id,provenance:'项目资料'})),...codeIds.map(id=>({id:`code:${id}`,label:codes.get(id).name,type:'code',codeId:id,provenance:'项目编码'}))];
    const groups=new Map();
    for(const ref of snapshot.references) if(sourceSet.has(ref.sourceId) && codeSet.has(ref.codeId)) {
      const key=JSON.stringify([ref.sourceId,ref.codeId]); const pair=groups.get(key) ?? {from:`source:${ref.sourceId}`,to:`code:${ref.codeId}`,label:'正式引用',type:'formal-coding',referenceIds:[]};
      pair.referenceIds.push(ref.id); groups.set(key,pair);
    }
    edges=[...groups.values()].map(pair=>({...pair,referenceCount:pair.referenceIds.length}));
    for(const item of snapshot.cases) {
      const linked=item.sourceIds.filter(id=>sourceSet.has(id)); if(!linked.length) continue;
      nodes.push({id:`case:${item.id}`,label:item.name,type:'case',caseId:item.id,provenance:'项目案例'});
      for(const id of linked) edges.push({from:`case:${item.id}`,to:`source:${id}`,label:'案例关联资料',type:'case-source',caseId:item.id,sourceId:id});
    }
    query={kind,sourceIds,codeIds};
  } else {
    if(options.sourceIds!==undefined || options.codeIds!==undefined) fail('INVALID_QUERY','手动图通过节点 sourceId/codeId 绑定资料和编码。');
    if(!Array.isArray(options.nodes) || options.nodes.length>100 || (options.edges!==undefined && (!Array.isArray(options.edges)||options.edges.length>250))) fail('INVALID_QUERY','nodes 为最多 100 项的数组，edges 为最多 250 项的数组。');
    const nodeMap=new Map();
    nodes=options.nodes.map(item=>{
      keys(item,['id','label','parentId','sourceId','codeId'],'节点');
      const id=string(item.id,'节点 ID',100), label=string(item.label,'节点名称');
      if(nodeMap.has(id)) fail('INVALID_QUERY','节点 ID 不得重复。');
      if(item.parentId!==undefined && kind!=='mindmap') fail('INVALID_QUERY','parentId 只适用于思维图。');
      if(item.sourceId!==undefined && !sources.has(item.sourceId)) fail('INVALID_QUERY','节点关联的资料不存在。');
      if(item.codeId!==undefined && !codes.has(item.codeId)) fail('INVALID_QUERY','节点关联的编码不存在。');
      if(item.sourceId!==undefined && item.codeId!==undefined) fail('INVALID_QUERY','一个节点最多关联一个资料或编码。');
      const node={id,label,type:'manual',provenance:item.sourceId!==undefined?'关联项目资料':item.codeId!==undefined?'关联项目编码':'未绑定项目对象，人工解释'};
      if(item.sourceId!==undefined) node.sourceId=item.sourceId;
      if(item.codeId!==undefined) node.codeId=item.codeId;
      if(item.parentId!==undefined) node.parentId=string(item.parentId,'父节点 ID',100);
      nodeMap.set(id,node); return node;
    });
    edges=[];
    if(kind==='mindmap') {
      if((options.edges ?? []).length) fail('INVALID_QUERY','思维图通过节点 parentId 声明父子关系，不接受 edges。');
      for(const node of nodes) if(node.parentId!==undefined) edges.push({from:node.parentId,to:node.id,label:'父子',type:'manual',provenance:'人工结构，不表示因果'});
    } else for(const item of options.edges ?? []) {
      keys(item,['from','to','label'],'连线');
      const from=string(item.from,'起点 ID',100), to=string(item.to,'终点 ID',100), label=item.label===undefined?'':string(item.label,'连线文字');
      edges.push({from,to,label,type:'manual',provenance:'人工解释，不自动表示因果或证据'});
    }
    const seen=new Set();
    for(const edge of edges) {
      if(!nodeMap.has(edge.from)||!nodeMap.has(edge.to)||edge.from===edge.to) fail('INVALID_QUERY','连线引用不存在的节点或指向自身。');
      const key=JSON.stringify([edge.from,edge.to]); if(seen.has(key)) fail('INVALID_QUERY','节点间有重复连线。'); seen.add(key);
    }
    // Acyclic directed relationships are required to prevent ambiguous visual hierarchy.
    const outgoing=new Map(nodes.map(n=>[n.id,[]])), indegree=new Map(nodes.map(n=>[n.id,0]));
    for(const edge of edges) {outgoing.get(edge.from).push(edge.to); indegree.set(edge.to,indegree.get(edge.to)+1);}
    const queue=[...indegree].filter(([,degree])=>degree===0).map(([id])=>id); let visited=0;
    while(queue.length) {const id=queue.pop();visited++;for(const next of outgoing.get(id)){const n=indegree.get(next)-1;indegree.set(next,n);if(n===0)queue.push(next);}}
    if(visited!==nodes.length) fail('INVALID_QUERY','图中关系不得形成循环。');
    query={kind,nodes:[...nodes].sort((a,b)=>cmp(a.id,b.id)),edges:[...edges].sort((a,b)=>cmp(a.from,b.from)||cmp(a.to,b.to))};
  }
  nodes.sort((a,b)=>cmp(a.id,b.id)); edges.sort((a,b)=>cmp(a.from,b.from)||cmp(a.to,b.to)||cmp(a.label,b.label));
  if(nodes.length>100 || edges.length>250) fail('ANALYSIS_LIMIT','图示最多 100 个节点和 250 条关系，请缩小范围。');
  const manifest={version:'1.0.0',project:snapshot.project,snapshotHash:hash(snapshot),queryHash:hash(query),query,coordinateSystem:snapshot.coordinateSystem,origin:snapshot.origin,rules:{layout:'固定网格布局，按节点 ID 排序；图下逐条列出关系，超过 20 条时只列关系不绘制连线',persistence:'仅生成图示，不自动保存为项目对象',interpretation:'手动图节点与连线由使用者提供，绑定项目对象也不自动证明关系或因果',projectmap:'正式引用按资料和编码聚合，案例与资料按显式整份资料关联；不计待审建议'}};
  const width=1320, cols=4, rowHeight=112, graphHeight=Math.max(160,100+Math.ceil(nodes.length/cols)*rowHeight), height=graphHeight+(edges.length?55+edges.length*25:0);
  let svg=`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title desc"><title id="title">${xml(({mindmap:'思维图',conceptmap:'概念图',projectmap:'项目关联图'})[kind])}</title><desc id="desc">${xml(manifest.rules.interpretation)}</desc><metadata>${xml(canonical(manifest))}</metadata><defs><marker id="arrow" markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto"><path d="M0 0 L0 6 L7 3 Z" fill="#748aa1"/></marker></defs><rect width="100%" height="100%" fill="#fff"/><style>text{font-family:system-ui,-apple-system,sans-serif;fill:#243047}.title{font-size:21px;font-weight:600}.small{font-size:11px}.node{font-size:13px}.edge{font-size:10px}</style><text class="title" x="24" y="30">${xml(({mindmap:'思维图',conceptmap:'概念图',projectmap:'项目关联图'})[kind])}</text><text class="small" x="24" y="51">${xml(kind==='projectmap'?'仅正式编码及明确案例资料关联；连接数量为正式引用条数。':'节点和关系由使用者提供，关系属于人工解释。')}</text>`;
  const positions=new Map(nodes.map((node,i)=>[node.id,{x:25+(i%cols)*265,y:80+Math.floor(i/cols)*rowHeight,number:`N${String(i+1).padStart(2,'0')}`} ]));
  // Route through the horizontal gaps and an exterior gutter. Straight
  // center-to-center lines can pass through a third card and imply false edges.
  if(edges.length<=20) edges.forEach((edge,i)=>{const a=positions.get(edge.from),b=positions.get(edge.to),ax=a.x+107.5,bx=b.x+107.5,ay=a.y+56,by=b.y+72,lane=1090+i*10;svg+=`<path d="M ${ax} ${a.y+48} V ${ay} H ${lane} V ${by} H ${bx} V ${b.y+48}" fill="none" stroke="#748aa1" stroke-width="1.2" marker-end="url(#arrow)"/>`;});
  for(const node of nodes) {const p=positions.get(node.id);svg+=`<rect x="${p.x}" y="${p.y}" width="215" height="48" rx="7" fill="#edf4fb" stroke="#86a2bc"/><text x="${p.x+9}" y="${p.y+19}" class="node"><title>${xml(node.label)} (${xml(node.id)})</title>${xml(p.number)} ${xml(clip(node.label,12))}</text><text x="${p.x+9}" y="${p.y+36}" class="small">${xml(clip(node.provenance,18))}</text>`;}
  if(edges.length){svg+=`<text x="25" y="${graphHeight+18}" class="node">关系列表${edges.length>20?'（关系较多，已省略图中连线）':''}</text>`; edges.forEach((edge,i)=>{const a=positions.get(edge.from),b=positions.get(edge.to),from=nodes.find(n=>n.id===edge.from),to=nodes.find(n=>n.id===edge.to),detail=`${a.number} ${from.label} → ${b.number} ${to.label}：${edge.label||'人工关联'}${edge.referenceCount!==undefined?` ${edge.referenceCount} 条`:''}`;svg+=`<text x="25" y="${graphHeight+43+i*25}" class="node"><title>${xml(detail)}</title>${xml(clip(detail,110))}</text>`;});}
  if(!nodes.length) svg+='<text class="small" x="24" y="90">没有可显示的节点。</text>';
  return {svg:svg+'</svg>',data:{kind,nodes,edges},manifest};
}
