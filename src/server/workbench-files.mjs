import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID,createHash} from 'node:crypto';
import {lstat,mkdir,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from 'zod';

const role=z.enum(['literature','qualitative']);
const history=z.object({
  projectId:z.string(),active:z.string(),
  items:z.array(z.object({id:z.string(),role,runId:z.string().nullish(),title:z.string(),
    archived:z.boolean().optional(),messages:z.array(z.object({
      type:z.enum(['user','assistant']),role:role.optional(),text:z.string()
    }))}))
}).refine(value=>value.items.some(item=>item.id===value.active&&!item.archived));
const fail=message=>Object.assign(new Error(message),{status:409,code:'CHAT_HISTORY_CONFLICT'});
const hash=text=>createHash('sha256').update(text).digest('hex');

export function createWorkbenchFiles(root){
  const folder=join(root,'conversations');
  let pending=Promise.resolve();
  async function file(projectId){
    await mkdir(folder,{recursive:true,mode:0o700});
    if(!(await lstat(folder)).isDirectory())throw fail('会话目录不可用。');
    return join(folder,hash(projectId)+'.json');
  }
  async function load(projectId){
    const path=await file(projectId);
    try{
      if(!(await lstat(path)).isFile())throw fail('会话记录无法读取。');
      const raw=await readFile(path,'utf8');
      const chats=history.parse(JSON.parse(raw));
      if(chats.projectId!==projectId)throw fail('会话不属于当前项目。');
      return {chats,version:hash(raw)};
    }catch(error){if(error.code==='ENOENT')return {chats:null,version:null};throw error;}
  }
  async function save(projectId,{chats,version}){
    const result=history.safeParse(chats);
    if(!result.success||result.data.projectId!==projectId)throw fail('会话与项目不匹配，未覆盖原记录。');
    if((await load(projectId)).version!==version)throw fail('会话已在其他窗口更改，请刷新后重试。');
    const path=await file(projectId),temp=path+'.'+randomUUID()+'.tmp';
    const raw=JSON.stringify(result.data);
    try{
      await writeFile(temp,raw,{flag:'wx',mode:0o600});
      await rename(temp,path);
    }finally{await rm(temp,{force:true});}
    return {version:hash(raw)};
  }
  return {load,save(projectId,input){
    const next=pending.then(()=>save(projectId,input));
    pending=next.catch(()=>{});
    return next;
  },async open(exportsOnly=false){
    const target=exportsOnly?join(root,'exports'):root;
    if(!(await lstat(target)).isDirectory())throw fail('文件夹不可用。');
    if(process.platform==='darwin'){
      await promisify(execFile)('/usr/bin/open',[target]);
      return {opened:true};
    }
    return {opened:false};
  }};
}
