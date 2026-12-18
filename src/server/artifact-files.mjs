import {lstat,readdir} from 'node:fs/promises';

export async function artifactFiles(directory) {
  try {
    if (!(await lstat(directory)).isDirectory()) throw new Error('研究任务缓存目录不可用。');
    return await readdir(directory,{withFileTypes:true});
  } catch(error) {
    if (error.code==='ENOENT') return [];
    throw error;
  }
}
