import {lstat,readFile,readdir,realpath} from 'node:fs/promises';
import {dirname,join} from 'node:path';

async function entries(directory) {
  try {
    if(await realpath(directory)!==directory)return [];
    return await readdir(directory,{withFileTypes:true});
  } catch(error) {
    if(error.code==='ENOENT'||error.code==='ENOTDIR')return [];
    throw error;
  }
}

async function record(path) {
  try {
    const info=await lstat(path);
    if(!info.isFile()||info.size>1024*1024||await realpath(dirname(path))!==dirname(path))return null;
    return JSON.parse(await readFile(path,'utf8'));
  } catch(error) {
    if(error.code==='ENOENT'||error.code==='ENOTDIR'||error instanceof SyntaxError)return null;
    throw error;
  }
}

export async function readResearchExports(dataDir,projectId,runId) {
  const root=await realpath(dataDir);
  const desktop=join(root,'research-delivery');
  const toolkits=join(root,'exports','toolkits');
  const deliveryPrefix=projectId+'-'+runId+'-';
  const readerPrefix='读者复核包_'+runId+'_v';
  const latest=new Map();
  const add=(label,revision,path)=>{
    if(!Number.isSafeInteger(revision)||revision<0)return;
    if(!latest.has(label)||latest.get(label).revision<revision)latest.set(label,{label,revision,path});
  };
  for(const entry of await entries(desktop)){
    if(!entry.isDirectory()||!entry.name.startsWith(deliveryPrefix))continue;
    const receipt=await record(join(desktop,entry.name,'delivery.json'));
    if(typeof receipt?.path==='string'&&receipt.revision===Number(entry.name.slice(deliveryPrefix.length))){
      add('桌面交付记录',receipt.revision,receipt.path);
    }
  }
  for(const entry of await entries(toolkits)){
    if(!entry.isDirectory()||!entry.name.includes(runId))continue;
    const path=join(toolkits,entry.name);
    const manifest=await record(join(path,'.metadata','manifest.json'));
    if(manifest?.format!=='cytisus-research-toolkit')continue;
    if(manifest.runId===runId&&manifest.projectId===projectId)add('完整研究包',manifest.revision,path);
    if(manifest.packageScope==='reader'&&entry.name.startsWith(readerPrefix)){
      const revision=entry.name.slice(readerPrefix.length).match(/^([0-9]+)(?:_AI草稿_[a-f0-9]+)?$/u)?.[1];
      if(revision)add('读者复核包',Number(revision),path);
    }
  }
  return [...latest.values()];
}
