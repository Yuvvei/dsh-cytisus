import {lstat,readdir,realpath,unlink} from 'node:fs/promises';
import {join} from 'node:path';

// A custom data directory can also contain unrelated user files.
const researchFolders = new Set([
  'conversations','workflow','auto-codebook-drafts','auto-coding-checkpoints',
  'ai-research-reports','chat-research','research-delivery'
]);
const researchFiles = new Set([
  'studio.sqlite','studio.sqlite-shm','studio.sqlite-wal','studio.sqlite-journal',
  'runtime.json','ai-model.json','ai-receipts.json'
]);
// imports.mjs creates private UUIDv4 PDFs and normally removes them within 45 seconds.
// Never sweep generic .tmp files, SQLite journals, or interrupted research writes.
const importName = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}\.pdf$/;
const staleAfter = 24 * 60 * 60 * 1000;

export async function storageUsage(root, {clean=false}={}) {
  const usage = {research:0,exports:0,temporary:0,cleanable:0,removed:0,removedBytes:0,partial:false};
  if (!(await lstat(root)).isDirectory()) throw new Error('数据目录不可用');
  const base = await realpath(root);
  const cutoff = Date.now() - staleAfter;
  const queue = [[base,null]];
  while (queue.length) {
    const [dir,category] = queue.pop();
    let names;
    try {
      if (await realpath(dir)!==dir) { usage.partial=true; continue; }
      names = await readdir(dir);
    } catch (error) {
      if (error.code!=='ENOENT') usage.partial=true;
      continue;
    }
    for (const name of names) {
      const path = join(dir,name);
      try {
        if (!category && !researchFiles.has(name) && !researchFolders.has(name) &&
            name!=='exports' && name!=='import-tmp') continue;
        const info = await lstat(path);
        if (info.isDirectory()) {
          if (category==='temporary') continue;
          if (category) queue.push([path,category]);
          else if (researchFolders.has(name)) queue.push([path,'research']);
          else if (name==='exports') queue.push([path,'exports']);
          else if (name==='import-tmp') queue.push([path,'temporary']);
          continue;
        }
        if (!info.isFile() || (!category && !researchFiles.has(name))) continue;
        if (category==='temporary') {
          if (!importName.test(name) || info.nlink!==1 || (info.mode & 0o777)!==0o600) continue;
          if (info.mtimeMs<cutoff) {
            if (clean) {
              // Recheck the fixed parent and identity immediately before removal.
              const current = await lstat(path);
              if (current.ino!==info.ino || current.dev!==info.dev || current.ctimeMs!==info.ctimeMs ||
                  !current.isFile() || current.nlink!==1 || await realpath(dir)!==dir) {
                usage.partial=true;
                continue;
              }
              await unlink(path);
              usage.removed++;
              usage.removedBytes+=info.size;
              continue;
            }
            usage.cleanable++;
          }
        }
        usage[category??'research']+=info.size;
      } catch (error) {
        if (error.code!=='ENOENT') usage.partial=true;
      }
    }
  }
  return usage;
}
