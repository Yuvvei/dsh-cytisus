import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import http from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {startServer} from '../src/server/server.mjs';

test('draft generation protects source mutations but permits navigation',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'cytisus-codebook-background-'));
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const quote='受访者：我从公告找到了办事电话。';
  // Exercise the real runtime wiring with no TCP listener or external model.
  t.mock.method(http.Server.prototype,'listen',function(_port,_host,callback){
    this.address=()=>({port:49152});
    callback();
    return this;
  });
  const app=await startServer({dataDir,offlineTrial:true,autoCodingTestModel:{
    async generateCodebook(payload) {
      entered.resolve();
      await release.promise;
      return {items:[{key:'access',parentKey:null,name:'联系方式',definition:'找到电话',inclusion:'明确找到电话',
        exclusion:'提问',examples:[{sampleId:payload.samples[0].id,quote,kind:'typical'}]}],gaps:[]};
    },
  }});
  t.after(async()=>{release.resolve();await app.close();await rm(dataDir,{recursive:true,force:true});});
  const revision=()=>app.domain.getState().project.revision;
  const mutate=(action,payload)=>app.workflow.runMutation(action,payload,{channel:'ui',actor:'test',expectedRevision:revision()});
  const {result:doc}=await mutate('import_document',{name:'合成资料.txt',text:quote});
  const run=await app.research.create({title:'合成码本后台测试',isolatedCodebook:true,protocol:{
    sourceIds:[doc.id],method:'content-analysis',approach:'inductive',question:'如何找到电话？',analysisUnit:'一轮陈述',
  }},{channel:'ui',actor:'test'});
  const preview=await app.autoCodebook.preview(run.id,{expectedRevision:revision(),targetDepth:1});
  const job=app.autoCodebook.execute(run.id,{action:'generate',expectedRevision:revision(),requestId:randomUUID(),
    previewId:preview.id,targetDepth:1,cloudConsent:'v110-hosted-batch'});
  await Promise.race([entered.promise,job]);
  assert.equal(app.autoCodebook.isGenerating(),true);
  await assert.rejects(mutate('transaction',{actions:[{action:'delete_document',payload:{id:doc.id}}]}),
    {code:'AI_CODEBOOK_SOURCES_LOCKED'});
  await assert.rejects(mutate('new_project',{name:'another project'}),{code:'AI_CODEBOOK_SOURCES_LOCKED'});
  await mutate('select_document',{documentId:doc.id});
  await mutate('rename_project',{name:'可以改名'});
  release.resolve();
  assert.equal((await job).stage,'draft');
  assert.equal(app.autoCodebook.isGenerating(),false);
  await mutate('import_document',{name:'合成资料二.txt',text:'第二份合成材料。'});
});
