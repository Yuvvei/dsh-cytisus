import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,utimes,readFile,link,symlink,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {storageUsage} from '../src/server/local-storage.mjs';
import {createWorkbenchFiles} from '../src/server/workbench-files.mjs';
import {startServer} from '../src/server/server.mjs';

async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),'cytisus-space-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  return async (name,old=false)=>{
    if(!name)return root;
    const file=join(root,name);
    await mkdir(join(file,'..'),{recursive:true});
    await writeFile(file,'test',{mode:0o600});
    if(old)await utimes(file,1,1);
    return file;
  };
}
const pdf=()=> 'import-tmp/'+randomUUID()+'.pdf';

test('storage only counts managed files and removes stale private PDF copies',async t=>{
  const put=await fixture(t),root=await put();
  const keep=[];
  for(const name of ['studio.sqlite','studio.sqlite-wal','workflow/a.json.tmp','conversations/b.json',
    'chat-research/job/source.json','research-delivery/job/delivery.json','exports/toolkits/f/report.docx',
    'exports/file.csv','import-tmp/personal.pdf','other/file','notes.txt'])keep.push(await put(name,true));
  keep.push(await put(pdf()));
  const hard=await put(pdf(),true);
  await link(hard,join(root,pdf()));
  keep.push(hard);
  const pointer=join(root,pdf());
  await symlink(keep[0],pointer);
  keep.push(pointer);
  const stale=await put(pdf(),true);
  const before=await storageUsage(root);
  assert.deepEqual(before,{research:24,exports:8,temporary:8,cleanable:1,removed:0,removedBytes:0,partial:false});
  assert.equal(await readFile(stale,'utf8'),'test');
  const after=await storageUsage(root,{clean:true});
  assert.deepEqual(after,{...before,temporary:4,cleanable:0,removed:1,removedBytes:4});
  await assert.rejects(readFile(stale),{code:'ENOENT'});
  for(const file of keep)assert.equal(await readFile(file,'utf8'),'test');
  assert.equal((await storageUsage(root,{clean:true})).removed,0);
});

test('storage skips linked directories and never opens a redirected exports folder',async t=>{
  const put=await fixture(t),root=await put();
  const file=await put('other/'+randomUUID()+'.pdf',true);
  for(const name of ['exports','import-tmp','workflow'])await symlink(join(root,'other'),join(root,name));
  const result=await storageUsage(root,{clean:true});
  assert.equal(result.research+result.exports+result.temporary+result.removed,0);
  assert.equal(await readFile(file,'utf8'),'test');
  await assert.rejects(createWorkbenchFiles(root).open(true),/文件夹不可用/);
});

test('storage API is UI-only, rejects supplied paths and returns refreshed totals',async t=>{
  const put=await fixture(t),dataDir=await put();
  const app=await startServer({dataDir});
  try{
    const call=(suffix='',token=app.runtime.uiToken,body={})=>fetch(app.url+'api/workbench-files'+suffix,{
      method:suffix?'POST':'GET',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:suffix?JSON.stringify(body):undefined
    });
    const file=await put(pdf(),true);
    for(const suffix of ['','/clean','/exports'])assert.equal((await call(suffix,app.runtime.agentToken)).status,403);
    assert.equal((await call('/clean',undefined,{path:file})).status,400);
    const initial=(await (await call()).json()).result;
    assert.equal(initial.directory,dataDir);
    assert.equal(initial.usage.cleanable,1);
    assert.ok(initial.usage.research>0);
    const cleaned=(await (await call('/clean')).json()).result;
    assert.equal(cleaned.removedBytes,4);
    assert.equal(cleaned.temporary,0);
    assert.equal(cleaned.cleanable,0);
  }finally{await app.close();}
});
