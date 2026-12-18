import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createAIMonitor} from '../src/server/ai-monitor.mjs';
import {createDshAI} from '../src/server/dsh-ai.mjs';
import {createResearchAssistantModel} from '../src/server/research-assistants/runner.mjs';

test('AI receipts preserve model results, relate retries and exclude source and error text',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'cytisus-ai-receipts-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const monitor=await createAIMonitor(dir,{version:'0.3.36'});
  const secret='sensitive-source-marker';
  const ai=createDshAI({url:'http://127.0.0.1:8080/internal',token:secret.repeat(3),
    transport:async(_url,options)=>{
      const info=JSON.parse(options.body);
      assert.ok(info.prompt.includes(secret));
      if(info.prompt.includes('blocked'))return Response.json({code:'AI_RATE_LIMIT',error:secret,upstreamStatus:429,
        model:'synthetic/model',provider:'synthetic',attempts:2,firstTextMs:3,firstParagraphMs:8,
        usage:{inputTokens:5,outputTokens:0,totalTokens:5}},{status:429});
      return Response.json({text:info.prompt.includes('repair')?JSON.stringify({message:secret}):secret,
        provider:'synthetic',model:'synthetic/model',finishReason:'stop'});
    }});
  const model=createResearchAssistantModel({ai,monitor});
  const context={assistant:'literature'};
  const result=await monitor.measure('chat',{},async()=>{
    await assert.rejects(model.explainWorkflow({message:secret},context),{code:'INVALID_RESEARCH_ASSISTANT_RESPONSE'});
    return model.explainWorkflow({message:secret,repair:true},context);
  });
  assert.equal(result.message,secret);
  await assert.rejects(monitor.measure('codebook',{},()=>model.generateCodebook({message:secret+' blocked'},context)),
    {code:'AI_RATE_LIMIT'});
  await monitor.flush();
  const reopened=await createAIMonitor(dir);
  const items=reopened.snapshot().items;
  assert.equal(items.length,5);
  const summary=items.find(item=>item.phase==='chat');
  const attempts=items.filter(item=>item.phase==='model.chat');
  assert.ok(attempts.every(item=>item.traceId===summary.id&&item.parentId===summary.id));
  assert.equal(attempts.find(item=>item.outcome==='failed').check,'invalid-json');
  assert.ok(attempts.some(item=>item.outcome==='success'&&item.repair&&item.outputBytes>0));
  const blocked=items.find(item=>item.phase==='model.codebook');
  assert.equal(blocked.upstreamStatus,429);
  assert.equal(blocked.attempts,2);
  assert.equal(blocked.model,'synthetic/model');
  assert.equal(blocked.firstTextMs,3);
  assert.equal(blocked.firstParagraphMs,8);
  assert.deepEqual(blocked.usage,{inputTokens:5,outputTokens:0,totalTokens:5});
  const file=join(dir,'ai-receipts.json');
  assert.equal((await stat(file)).mode&0o777,0o600);
  assert.ok(!(await readFile(file,'utf8')).includes(secret));
});

test('AI receipt history marks the incomplete operation after restarting',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'cytisus-ai-interrupted-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const monitor=await createAIMonitor(dir);
  const task=Promise.withResolvers();
  const operation=monitor.measure('codebook',{},()=>task.promise);
  await monitor.flush();
  const reopened=await createAIMonitor(dir);
  assert.equal(reopened.snapshot().items[0].outcome,'interrupted');
  task.resolve();
  await operation;
  await monitor.flush();
});

test('codebook schema receipts keep only whitelisted paths and counts',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'cytisus-schema-receipts-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const {draftError}=await import('../src/server/codebook-response.mjs');
  const monitor=await createAIMonitor(dir);
  const data={items:[{key:'private',examples:Array(5).fill('secret')}]};
  for(const name of ['examples','private']){
    await assert.rejects(monitor.measure('codebook.check',{},async()=>{
      throw draftError(data,[{path:['items',0,name],maximum:4,code:'too_big'}]);
    }));
  }
  await monitor.flush();
  const result=monitor.snapshot();
  assert.ok(!/private|secret/.test(JSON.stringify(result)));
  const item=result.items.find(x=>x.field==='items.0.examples');
  assert.equal(item.actualCount,5);
  assert.equal(item.limit,4);
});
