import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {realpath,stat,access} from 'node:fs/promises';
import {constants} from 'node:fs';
import {isAbsolute} from 'node:path';

const invalid=message=>Object.assign(new Error(message),{code:'INVALID_TOOLKIT_DIRECTORY',status:400});

export async function exportDirectory(path){
  if(typeof path!=='string'||!isAbsolute(path)||/[\0\r\n]/u.test(path)){
    throw invalid('请选择已有文件夹，或填写完整的绝对路径。');
  }
  try{
    const directory=await realpath(path);
    if(!(await stat(directory)).isDirectory())throw invalid('请选择文件夹。');
    await access(directory,constants.W_OK|constants.X_OK);
    return directory;
  }catch{
    throw invalid('保存位置不存在或无法写入，请选择有写入权限的文件夹。');
  }
}

// Only the authenticated workbench can open this dialog. No user input in the script.
export async function chooseExportDirectory(run=promisify(execFile)){
  const script=`try
    return POSIX path of (choose folder with prompt "选择研究包的保存位置")
  on error number -128
    return ""
  end try`;
  try{
    const {stdout}=await run('/usr/bin/osascript',['-e',script],{timeout:180000});
    const path=stdout.replace(/\r?\n$/u,'');
    if(!path)return null;
    if(/[\r\n]/u.test(path))throw invalid('路径含换行符。');
    return path;
  }catch{
    throw invalid('无法打开系统选择窗口，请直接填写文件夹的绝对路径。');
  }
}
