import test from 'node:test';
import assert from 'node:assert/strict';
import {researchQuality} from '../src/server/research-quality.mjs';

function fixture(){
  const docs=['a','b','c','d','z'].map(id=>({id,name:id,sha256:'hash-'+id,text:'😀但是我不同意完全转交。还需要代理授权。'}));
  const run={id:'run',protocol:{sourceIds:['a','b','c','d']},sourceBatches:[{id:'first',sourceIds:['a']},{id:'next',sourceIds:['b','c','d']}],autoCodingTaskId:'next'};
  const codes=['a','b'].map(id=>({id,name:'码'+id,definition:'仅限遗产的受托代理权限'}));
  const state={documents:docs,codes,codebookReview:{id:'review',items:codes},
    codings:['a','b','z'].map(id=>({documentId:id,codeId:id==='a'?'a':'b',start:2,end:docs[0].text.indexOf('还'),text:docs[0].text.slice(2,docs[0].text.indexOf('还'))}))};
  const progress={};
  for(const batch of run.sourceBatches){
    progress[batch.id]={basis:{researchRunId:run.id,reviewId:'review',splitMode:'material-v1',sources:docs,windows:docs.map(doc=>({id:doc.id,documentId:doc.id,start:0,end:doc.text.length}))},
      skippedWindowIds:[],pendingWindowIds:[],unresolvedWindowIds:[],reviewWindows:[],emptyWindows:[],
      discussion:docs.map(doc=>({id:doc.id,start:doc.text.indexOf('还'),end:doc.text.length,reason:'代理权'}))};
  }
  const domain={getDocument(id){assert.notEqual(id,'z');return docs.find(doc=>doc.id===id);}};
  const autoCoding={readProgress:async id=>progress[id]};
  return {run,state,domain,autoCoding,progress};
}
test('quality separates missing and failed material from valid empty windows',async()=>{
  const input=fixture();
  input.progress.first=null;
  const latest=input.progress.next;
  latest.reviewWindows=[{id:'c'}];
  latest.emptyWindows=[{id:'c'},{id:'d'}];
  const q=await researchQuality(input);
  assert.deepEqual([q.total,q.coded,q.failed,q.missing,q.retryable],[4,2,1,1,true]);
  assert.equal(q.issues.find(i=>i.kind==='未形成引文').title,'1 份资料');
  latest.basis.splitMode='meaning-v1';
  assert.equal((await researchQuality(input)).retryable,false);
});
test('quality groups exact UTF-16 anchors and does not inherit warnings from other tasks',async()=>{
  const input=fixture();
  const q=await researchQuality(input);
  const group=q.issues.find(i=>i.title==='代理权');
  assert.equal(group.anchors.length,4);
  assert.ok(group.anchors.every(a=>a.quote==='还需要代理授权。'));
  for(const kind of ['反例线索','定义相近','相似表述'])assert.ok(q.issues.some(i=>i.kind===kind));
  input.progress.next.basis.researchRunId='other';
  const stale=await researchQuality(input);
  assert.equal(stale.missing,3);
  assert.deepEqual(stale.issues.find(i=>i.title==='代理权').anchors.map(a=>a.documentId),['a']);
});
