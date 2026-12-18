import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,symlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const execute=promisify(execFile);

test('workspace resolver works through filesystem aliases',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'cytisus-entry-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  for(const name of ['identity'])await symlink(fileURLToPath(new URL(`../src/server/${name}.mjs`,import.meta.url)),join(dir,name+'.mjs'));
  const {stdout}=await execute(process.execPath,[join(dir,'identity.mjs'),'--data-dir',dir]);
  assert.equal(stdout.trim(),dir);
});
