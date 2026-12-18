import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {startServer} from '../src/server/server.mjs';
import {autoCodingInterviews} from './fixtures/auto-coding-interviews.mjs';

test('automatic task status is read-only and available only to the current workbench',async t=>{
  const dataDir = await mkdtemp(join(tmpdir(),'cytisus-auto-status-loopback-'));
  let app;
  t.after(async()=>{await app?.close();await rm(dataDir,{recursive:true,force:true});});
  app = await startServer({dataDir,offlineTrial:true});
  const ui = {channel:'ui',actor:'合成研究者'};
  const doc = (await app.domain.dispatch('import_document',autoCodingInterviews[0],ui)).result;
  const review = (await app.domain.dispatch('submit_codebook_review',{title:'合成码本',items:[
    {key:'help',name:'帮助',description:'用于只读接口测试。'},
  ]},{channel:'agent'})).result;
  await app.domain.dispatch('resolve_codebook_review',{id:review.id,keep:[{key:'help'}]},ui);
  const taskId = randomUUID();
  const path = 'api/auto-coding/tasks/'+taskId;
  const get = (relative,token)=>fetch(new URL(relative,app.url),
    token?{headers:{Authorization:'Bearer '+token}}:{});
  assert.equal((await get(path)).status,401);
  assert.equal((await get(path,app.runtime.agentToken)).status,403);
  assert.equal((await get(path,app.runtime.uiToken)).status,404);
  await app.autoCoding.runNext({taskId,parameters:{sources:[{id:doc.id,text:autoCodingInterviews[0].text}],
    confirmedReviewId:review.id,question:'合成测试？',analysisUnit:'一句话'},generate:async()=>[]});
  const revision = app.domain.getState().project.revision;
  const response = await get(path,app.runtime.uiToken);
  assert.equal(response.status,200);
  const {result} = await response.json();
  assert.equal(result.stage,'paused');
  assert.equal(result.canResume,true);
  assert.equal(result.coverage.pending,1);
  assert.equal(result.windows[0].documentId,doc.id);
  assert.ok(!JSON.stringify(result).includes(autoCodingInterviews[0].text));
  assert.equal(app.domain.getState().project.revision,revision);
});

test('synthetic evidence and two UI approval batches preserve coordinates, revisions and retries', async t=>{
  const dataDir = await mkdtemp(join(tmpdir(),'cytisus-v110-loopback-'));
  let server;
  t.after(async()=>{await server?.close();await rm(dataDir,{recursive:true,force:true});});
  server = await startServer({dataDir,offlineTrial:true});
  async function request(path,channel,body) {
    const r = await fetch(new URL(path,server.url),{
      headers:{Authorization:`Bearer ${server.runtime[channel+'Token']}`,'Content-Type':'application/json'},
      ...(body?{method:'POST',body:JSON.stringify(body)}:{}),
    });
    return {status:r.status,...await r.json()};
  }
  const documents = [];
  for (const fixture of autoCodingInterviews) {
    const imported = await request('/api/action','ui',{action:'import_document',payload:fixture});
    assert.equal(imported.status,200);
    documents.push(imported.result);
  }
  const submit = await request('/api/agent-action','agent',{action:'submit_codebook_review',payload:{
    title:'等候经验',items:[{key:'wait',name:'等待',description:'只记录受访者亲述的等候体验。'}],
  }});
  assert.equal(submit.status,200);
  const resolve = {action:'resolve_codebook_review',payload:{id:submit.result.id,keep:[{key:'wait'}]}};
  assert.equal((await request('/api/action','agent',resolve)).status,403);
  const wrongChannel = await request('/api/agent-action','agent',resolve);
  assert.equal(wrongChannel.status,403);
  assert.equal(wrongChannel.error.code,'HUMAN_CONFIRMATION_REQUIRED');
  assert.equal((await request('/api/agent-action','agent',{...resolve,channel:'internal'})).status,400);
  assert.equal((await request('/api/action','ui',resolve)).status,200);
  const doc = documents[2], fixture = autoCodingInterviews[2];
  const quote = '等了很久。', start = fixture.text.indexOf(quote), end = start+quote.length;
  assert.notEqual(fixture.text.indexOf(quote,end),-1);
  const query = new URLSearchParams({documentId:doc.id,start,end,expectedSha256:doc.sha256});
  const evidence = await request('/api/evidence?'+query,'ui');
  assert.equal(evidence.status,200);
  assert.equal(evidence.result.quote,quote);
  assert.equal(evidence.result.start,start);
  query.set('expectedSha256','0'.repeat(64));
  const stale = await request('/api/evidence?'+query,'ui');
  assert.equal(stale.status,409);
  assert.equal(stale.error.code,'DOCUMENT_CHANGED');

  const batchDoc = await request('/api/action','ui',{
    action:'import_document',payload:{name:'合成分批.txt',text:'等'.repeat(301)},
  });
  assert.equal(batchDoc.status,200);
  const codeId = server.domain.getState().codes[0].id;
  const ids = [];
  for (let start=0;start<301;start++) {
    const {result} = await server.domain.dispatch('propose_coding',{
      documentId:batchDoc.result.id,codeId,start,end:start+1,quote:'等',
    },{channel:'agent',actor:'合成夹具'});
    ids.push(result.id);
  }
  const initialRevision = server.domain.getState().project.revision;
  const accept = (ids, requestId, expectedRevision) => request('/api/action','ui',{
    action:'accept_suggestions',payload:{ids},requestId,expectedRevision,
  });
  const first = await accept(ids.slice(0,300),'synthetic-batch-1',initialRevision);
  assert.equal(first.status,200);
  assert.equal(first.revision,initialRevision+1);
  const staleSecond = await accept(ids.slice(300),'synthetic-batch-2',initialRevision);
  assert.equal(staleSecond.status,409);
  assert.equal(staleSecond.error.code,'REVISION_CONFLICT');
  assert.equal(server.domain.getState().codings.length,300);
  const second = await accept(ids.slice(300),'synthetic-batch-2',first.revision);
  assert.equal(second.status,200);
  const replay = await accept(ids.slice(300),'synthetic-batch-2',first.revision);
  assert.equal(replay.status,200);
  assert.equal(replay.revision,second.revision);
  assert.equal(server.domain.getState().codings.length,301);
});
