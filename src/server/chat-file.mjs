import {constants} from 'node:fs';
import {lstat, open, realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename, dirname, isAbsolute, join, resolve, sep} from 'node:path';
import {IMPORT_LIMITS} from './imports.mjs';

const fail = (code,message) => Object.assign(new Error(message),{code});

export async function readChatFile(path) {
  if (typeof path!=='string' || !isAbsolute(path) || resolve(path)!==path || path.includes('\0')) {
    throw fail('INVALID_CHAT_PATH','请提供用户指定文件的规范绝对路径。');
  }
  const home = homedir();
  const roots = [join(process.env.DSH_HOME || join(home,'.dsh'),'attachments'),join(home,'Desktop'),join(home,'Documents')];
  if (process.env.CYTISUS_DSH_IMPORT_ROOT) roots.push(resolve(process.env.CYTISUS_DSH_IMPORT_ROOT));
  const root = roots.find(root=>path.startsWith(root+sep));
  if (!root) throw fail('CHAT_PATH_OUTSIDE_ROOT','请使用 DSH 附件、桌面或文稿中的文件，或在审批页手动选择文件。');
  if (!/\.(?:txt|md|markdown|csv|json|docx|pdf)$/i.test(path)) {
    throw fail('UNSUPPORTED_FORMAT','仅支持 TXT、Markdown、CSV、JSON、DOCX 和带文本的 PDF。');
  }
  try {
    for (let current=path; current!==root; current=dirname(current)) {
      const info = await lstat(current);
      if (info.isSymbolicLink() || (current===path ? !info.isFile() : !info.isDirectory())) {
        throw fail('UNSAFE_CHAT_FILE','只允许普通文件；目录、特殊文件和符号链接均不能导入。');
      }
    }
    if (await realpath(root)!==root || await realpath(path)!==path) throw fail('UNSAFE_CHAT_FILE','资料路径不能经过符号链接。');
    const file = await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const before = await file.stat();
      if (!before.isFile()) throw fail('UNSAFE_CHAT_FILE','只允许导入普通文件。');
      if (before.size>IMPORT_LIMITS.bytes) throw fail('IMPORT_TOO_LARGE','单个文件不能超过 20 MiB。');
      const buffer = Buffer.alloc(before.size+1);
      let count = 0;
      while (count<buffer.length) {
        const {bytesRead} = await file.read(buffer,count,buffer.length-count,count);
        if (!bytesRead) break;
        count += bytesRead;
      }
      const after = await file.stat();
      const current = await lstat(path);
      if (await realpath(path)!==path || !current.isFile() || current.dev!==after.dev || current.ino!==after.ino ||
          before.mtimeMs!==after.mtimeMs || before.ctimeMs!==after.ctimeMs || count!==before.size) {
        throw fail('CHAT_SOURCE_CHANGED','资料读取期间发生变化，请重试。');
      }
      return {name:basename(path),base64:buffer.subarray(0,count).toString('base64')};
    } finally { await file.close(); }
  } catch (error) {
    if (['ENOENT','EACCES','EPERM','ENOTDIR','ELOOP'].includes(error.code)) throw fail('CHAT_FILE_UNAVAILABLE','无法读取指定资料，请确认路径与文件权限。');
    throw error;
  }
}
