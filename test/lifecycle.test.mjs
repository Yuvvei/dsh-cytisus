import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {apply} from '../index.js';
import {frameAncestors} from '../src/server/frame-policy.mjs';

test('frame policy keeps the Desktop shell and only a declared loopback origin',()=>{
  assert.equal(frameAncestors('http://localhost:5423/path'),"'self' http://localhost:5423 dsh-app:");
  assert.equal(frameAncestors('https://[::1]:4800'),"'self' https://[::1]:4800 dsh-app:");
  for(const value of ['junk',undefined,'https://localhost.example.org','file:///tmp/foo']){
    assert.equal(frameAncestors(value),"'self' dsh-app:");
  }
});

async function fixture(t,source){
  const path=await mkdtemp(join(tmpdir(),'cytisus-start-'));
  const entry=join(path,'child.mjs');
  await writeFile(entry,source);
  const prior={};
  for(const [name,value] of Object.entries({CYTISUS_DSH_SERVER_ENTRY:entry,CYTISUS_DSH_DATA_DIR:path})){
    prior[name]=process.env[name];
    process.env[name]=value;
  }
  let dispose;
  const plugin=apply({logger:{error(){},warn(){}},webServer:{register:()=>()=>{}},effect:fn=>{dispose=fn();}});
  t.after(async()=>{
    dispose();
    await plugin.stop();
    for(const [name,value] of Object.entries(prior)){
      if(value===undefined)delete process.env[name];
      else process.env[name]=value;
    }
    await rm(path,{recursive:true,force:true});
  });
  return plugin;
}

test('failed starts clean up the poll and deadline, including retries',async t=>{
  const pending=new Set();
  for(const name of ['Interval','Timeout']){
    const start=globalThis['set'+name],clear=globalThis['clear'+name];
    t.mock.method(globalThis,'set'+name,(fn,ms,...args)=>{
      const timer=start(fn,ms,...args);
      if(ms===120||ms===30000)pending.add(timer);
      return timer;
    });
    t.mock.method(globalThis,'clear'+name,timer=>{pending.delete(timer);clear(timer);});
  }
  const plugin=await fixture(t,'process.exit(1);');
  for(let i=0;i<3;i++){
    await assert.rejects(plugin.start(),/启动即退出/);
    assert.equal(pending.size,0);
  }
});

test('stop cancels a pending startup without waiting for its 30 second deadline',{timeout:6000},async t=>{
  const started=Promise.withResolvers();
  const interval=globalThis.setInterval;
  t.mock.method(globalThis,'setInterval',(fn,ms,...args)=>{
    if(ms===120)started.resolve();
    return interval(fn,ms,...args);
  });
  const plugin=await fixture(t,'setInterval(()=>{},1000);');
  const pending=assert.rejects(plugin.start(),/已取消/);
  await started.promise;
  await Promise.all([pending,plugin.stop(),plugin.stop()]);
});

test('a timed out child is stopped and a fresh service can start',{timeout:10000},async t=>{
  const timeout=globalThis.setTimeout;
  const clock=t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>timeout(fn,ms===30000?20:ms,...args));
  const plugin=await fixture(t,'setInterval(()=>{},1000);');
  await assert.rejects(plugin.start(),/未就绪/);
  clock.mock.restore();
  delete process.env.CYTISUS_DSH_SERVER_ENTRY;
  const info=await plugin.start();
  assert.equal(info.dataDir,process.env.CYTISUS_DSH_DATA_DIR);
  assert.ok(info.port>0);
});
