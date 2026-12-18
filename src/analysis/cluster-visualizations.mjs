import { createHash } from 'node:crypto';
import { normalizeSnapshot } from './index.mjs';

// An independent implementation: binary-presence Jaccard distance and
// UPGMA (unweighted-pair group average over individual item distances).
// It represents association patterns in the selected project.
const cmp=(a,b)=>a<b?-1:a>b?1:0;
const canon=value=>JSON.stringify(value,(_k,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort(cmp).map(k=>[k,v[k]])):v);
const hash=value=>createHash('sha256').update(typeof value==='string'?value:canon(value),'utf8').digest('hex');
const fail=(code,message)=>{throw Object.assign(new Error(message),{code});};
const xml=value=>String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,'\ufffd').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
const short=(s,n=22)=>[...s].length>n?[...s].slice(0,n-1).join('')+'…':s;
const fmt=v=>Number(v.toFixed(4));
function select(values,all,field){
  if(values===undefined)return all.map(x=>x.id);
  if(!Array.isArray(values)||values.some(x=>typeof x!=='string'))fail('INVALID_QUERY',`${field} 必须是 ID 数组。`);
  const known=new Set(all.map(x=>x.id)),ids=[...new Set(values)].sort(cmp);
  if(ids.some(x=>!known.has(x)))fail('INVALID_QUERY',`${field} 包含未知 ID。`);
  return ids;
}
function distance(a,b){
  const bSet=new Set(b), intersection=a.reduce((n,x)=>n+(bSet.has(x)?1:0),0),union=a.length+b.length-intersection;
  // Both-empty items are excluded before this function is called.
  return 1-intersection/union;
}
function pairKey(a,b){return a.id<b.id?JSON.stringify([a.id,b.id]):JSON.stringify([b.id,a.id]);}
function cluster(items){
  const nodes=new Map(items.map(x=>[x.id,{id:x.id,members:[x.id],size:1}]));
  const reserved=new Set(items.map(x=>x.id));
  const distances=new Map();
  for(let i=0;i<items.length;i++)for(let j=i+1;j<items.length;j++)distances.set(pairKey(items[i],items[j]),distance(items[i].supportIds,items[j].supportIds));
  const merges=[];
  while(nodes.size>1){
    const ordered=[...nodes.values()].sort((a,b)=>cmp(a.members.join('\0'),b.members.join('\0'))); let best=null;
    for(let i=0;i<ordered.length;i++)for(let j=i+1;j<ordered.length;j++){
      const a=ordered[i],b=ordered[j],d=distances.get(pairKey(a,b));
      if(!best||d<best.d)best={a,b,d};
    }
    const {a,b,d}=best; let id=`merge:${merges.length+1}`; while(reserved.has(id))id=`_${id}`; reserved.add(id);
    const merged={id,members:[...a.members,...b.members].sort(cmp),size:a.size+b.size};
    for(const other of ordered)if(other!==a&&other!==b){
      const next=(distances.get(pairKey(a,other))*a.size+distances.get(pairKey(b,other))*b.size)/(a.size+b.size);
      distances.set(pairKey(merged,other),next);
    }
    merges.push({id,left:a.id,right:b.id,distance:d,size:merged.size,members:merged.members});
    nodes.delete(a.id);nodes.delete(b.id);nodes.set(id,merged);
  }
  return {merges,root:nodes.size?[...nodes.values()][0].id:null};
}
function render(data,manifest){
  const clustered=data.items.filter(x=>x.supportIds.length>0),height=Math.max(320,180+Math.max(1,clustered.length)*23+(data.unclusteredIds.length?24:0));
  const title=data.itemType==='source'?'资料聚类图':'编码聚类图';
  let out=`<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="${height}" viewBox="0 0 1000 ${height}" role="img" aria-label="${xml(title)}"><metadata>${xml(canon(manifest))}</metadata><rect width="1000" height="${height}" fill="#fff"/><text x="30" y="35" font-family="sans-serif" font-size="21" fill="#24333d">${xml(title)}</text><text x="30" y="58" font-family="sans-serif" font-size="12" fill="#526572">Jaccard 距离 + 平均连接；数值越小，所选范围内出现模式越相似</text>`;
  if(!clustered.length)out+='<text x="500" y="160" text-anchor="middle" font-family="sans-serif" font-size="17" fill="#536572">所选对象均无可用于聚类的正式编码关联</text>';
  const positions=new Map();
  // Leaf order follows the actual tree, rather than object insertion order.
  const mergeMap=new Map(data.merges.map(m=>[m.id,m]));
  const leaves=[];function visit(id){const m=mergeMap.get(id);if(m){visit(m.left);visit(m.right);}else if(id!==null)leaves.push(id);}
  visit(data.root); const itemMap=new Map(clustered.map(x=>[x.id,x]));
  leaves.forEach((id,i)=>{const item=itemMap.get(id),y=90+i*23;positions.set(id,{x:265,y});out+=`<text x="255" y="${y+4}" text-anchor="end" font-family="sans-serif" font-size="12" fill="#24333d">${xml(short(item.name))}<title>${xml(item.name)} (${xml(item.id)})；关联 ${item.supportIds.length} 项</title></text>`;});
  for(const m of data.merges){const left=positions.get(m.left),right=positions.get(m.right),x=265+fmt(m.distance*660),y=(left.y+right.y)/2;out+=`<path d="M ${fmt(left.x)} ${fmt(left.y)} H ${x} V ${fmt(right.y)} H ${fmt(right.x)}" fill="none" stroke="#367b83" stroke-width="1.5"><title>距离 ${m.distance}；成员 ${xml(m.members.join('、'))}</title></path>`;positions.set(m.id,{x,y});}
  const bottom=90+Math.max(1,clustered.length)*23;
  if(clustered.length){
    const axisY=bottom+2;
    out+=`<path d="M 265 ${axisY} H 925" fill="none" stroke="#667580" stroke-width="1"/>`;
    for(const tick of [0,0.25,0.5,0.75,1]) {const x=265+660*tick;out+=`<path d="M ${x} ${axisY} v 5" stroke="#667580"/><text x="${x}" y="${axisY+19}" text-anchor="middle" font-family="sans-serif" font-size="11" fill="#526572">${tick}</text>`;}
    out+=`<text x="925" y="${axisY+36}" text-anchor="end" font-family="sans-serif" font-size="11" fill="#526572">Jaccard 距离</text>`;
  }
  if(data.unclusteredIds.length){const names=data.unclusteredIds.map(id=>data.items.find(x=>x.id===id).name);out+=`<text x="30" y="${bottom+50}" font-family="sans-serif" font-size="12" fill="#805936">未聚类（没有关联）：${xml(short(names.join('、'),95))}<title>${xml(names.join('、'))}</title></text>`;}
  out+=`<text x="30" y="${height-18}" font-family="sans-serif" font-size="12" fill="#526572">相似模式不代表因果关系；零关联对象未参与聚类。</text></svg>`;
  return out;
}
export function buildClusterVisualization(raw,options={}){
  if(!options||typeof options!=='object'||Array.isArray(options))fail('INVALID_QUERY','图形选项必须是对象。');
  const allowed=new Set(['kind','itemType','sourceIds','codeIds']);if(Object.keys(options).some(k=>!allowed.has(k)))fail('INVALID_QUERY','包含不支持的聚类选项。');
  if(options.kind!=='cluster'||!['source','code'].includes(options.itemType))fail('INVALID_QUERY','聚类图需要 kind=cluster 和 itemType=source 或 code。');
  const snapshot=normalizeSnapshot(raw),sourceIds=select(options.sourceIds,snapshot.sources,'sourceIds'),codeIds=select(options.codeIds,snapshot.codes,'codeIds');
  if(sourceIds.length>500||codeIds.length>200||(options.itemType==='source'?sourceIds.length:codeIds.length)>60)fail('ANALYSIS_LIMIT','聚类对象最多 60 项；范围最多 500 份资料、200 个编码，请缩小范围。');
  const sourceSet=new Set(sourceIds),codeSet=new Set(codeIds),refs=snapshot.references.filter(r=>sourceSet.has(r.sourceId)&&codeSet.has(r.codeId));
  const selected=options.itemType==='source'?snapshot.sources.filter(x=>sourceSet.has(x.id)):snapshot.codes.filter(x=>codeSet.has(x.id));
  const support=new Map(selected.map(x=>[x.id,new Set()])),references=new Map(selected.map(x=>[x.id,[]]));
  for(const r of refs){const id=options.itemType==='source'?r.sourceId:r.codeId;support.get(id).add(options.itemType==='source'?r.codeId:r.sourceId);references.get(id).push(r.id);}
  const items=selected.map(x=>({id:x.id,name:x.name,supportIds:[...support.get(x.id)].sort(cmp),referenceIds:references.get(x.id)}));
  const active=items.filter(x=>x.supportIds.length),unclusteredIds=items.filter(x=>!x.supportIds.length).map(x=>x.id);
  const {merges,root}=cluster(active), data={itemType:options.itemType,items,unclusteredIds,merges,root};
  const query={kind:'cluster',itemType:options.itemType,sourceIds,codeIds};
  const manifest={visualizationVersion:'1.0.0',project:snapshot.project,origin:snapshot.origin,coordinateSystem:snapshot.coordinateSystem,snapshotSha256:hash(snapshot),query,querySha256:hash(query),resultSha256:hash(data),sourceVersions:snapshot.sources.filter(x=>sourceSet.has(x.id)).map(({id,version,sha256,length})=>({id,version,sha256,length})),referenceIds:refs.map(x=>x.id),rules:{presence:'所选范围直接正式引用；每个不同关联对象仅记是否出现，不按引用次数加权。',distance:'Jaccard 距离 = 1 - 交集大小 / 并集大小。',linkage:'平均连接（UPGMA）：簇间距离为全部跨簇项目对距离的算术平均。',empty:'无关联对象的集合为空且不进入聚类，单独列出。',ties:'距离相同按成员 ID 排序后的稳定次序合并。',interpretation:'相似仅表示关联出现模式相近，不能推断因果或语义相似。'},warnings:[...(snapshot.origin.kind==='synthetic'?['SYNTHETIC TEST DATA']:[]),...(snapshot.origin.kind==='unknown'?['来源未经验证']:[]),'布局依据所选资料和正式引用计算。']};
  return {svg:render(data,manifest),data,manifest};
}
