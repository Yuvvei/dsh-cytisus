import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {PRODUCT,VERSION,resolveDefaultDataDir} from '../src/server/identity.mjs';
import {readRuntime} from '../src/server/dsh-tools.mjs';
import {startServer} from '../src/server/server.mjs';

async function directory(t) {
  const value=await mkdtemp(resolve(tmpdir(),'cytisus-identity-'));
  t.after(()=>rm(value,{recursive:true,force:true}));
  return value;
}

test('the default workspace follows the DSH profile',()=>{
  assert.equal(resolveDefaultDataDir('home'),resolve(process.env.DSH_HOME || 'home/.dsh','cytisus-data'));
});

test('Cytisus DSH refuses legacy or mismatched live runtimes before sending requests',async(t)=>{
  const dataDir=await directory(t);
  const path=resolve(dataDir,'runtime.json');
  const runtime={port:12345,pid:process.pid,agentToken:'a'.repeat(64),version:'0.2.0'};
  await writeFile(path,JSON.stringify(runtime),{mode:0o600});
  await assert.rejects(readRuntime(dataDir),{code:'APP_VERSION_MISMATCH'});
  await writeFile(path,JSON.stringify({...runtime,product:'Other Product',version:VERSION}));
  await assert.rejects(readRuntime(dataDir),{code:'APP_VERSION_MISMATCH'});
  await writeFile(path,JSON.stringify({...runtime,product:PRODUCT,version:VERSION}));
  assert.deepEqual(await readRuntime(dataDir),{url:'http://127.0.0.1:12345',token:runtime.agentToken});
});

test('Cytisus server refuses a live legacy workspace owner without replacing its runtime',async(t)=>{
  const dataDir=await directory(t);
  const path=resolve(dataDir,'runtime.json');
  const original=JSON.stringify({port:12345,pid:process.pid,version:'0.2.0'});
  await writeFile(path,original,{mode:0o600});
  await assert.rejects(startServer({dataDir}),{code:'APP_VERSION_MISMATCH'});
  assert.equal(await readFile(path,'utf8'),original);
});

test('an upgraded build cannot attach to a running backend with the same app version',async(t)=>{
  const dataDir=await directory(t);
  const path=resolve(dataDir,'runtime.json');
  const original=JSON.stringify({port:12345,pid:process.pid,product:PRODUCT,version:VERSION,launcherProtocol:2,build:'24'});
  await writeFile(path,original,{mode:0o600});
  await assert.rejects(startServer({dataDir,build:'25'}),{code:'APP_VERSION_MISMATCH'});
  await assert.rejects(startServer({dataDir,build:'24'}),{code:'SERVER_ALREADY_RUNNING'});
  assert.equal(await readFile(path,'utf8'),original);
});
