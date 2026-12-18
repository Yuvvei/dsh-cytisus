import {ZipWriter, Uint8ArrayReader, Uint8ArrayWriter} from '@zip.js/zip.js';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';

const maxZipBytes = 20*1024*1024;
const knownNames = new Set(['研究分析报告.docx','报告引文索引.csv']);
const knownChart = /^图表\/[\p{L}\p{N}_ -]{1,100}\.(?:png|svg)$/u;
const fail = (code,message) => Object.assign(new Error(message),{code});

export async function zipReaderToolkit(toolkit,names) {
  if (!Array.isArray(names)||names.length!==2||new Set(names).size!==2||names.some(name=>!knownNames.has(name))) {
    throw fail('AUTO_CODING_EXPORT_SELECTION','请选择研究报告和引文索引。');
  }
  const artifacts = [];
  for (const name of names) {
    const file = toolkit.files.find(item=>item.name===name);
    if (!file || file.bytes>maxZipBytes) throw fail('AUTO_CODING_EXPORT_TOO_LARGE','导出文件不存在或超过大小限制。');
    const bytes = await readFile(file.path);
    if (bytes.length!==file.bytes || createHash('sha256').update(bytes).digest('hex')!==file.sha256) {
      throw fail('AUTO_CODING_EXPORT_STALE','导出文件已变化，请重新生成报告。');
    }
    artifacts.push({name,bytes,snapshotSha256:toolkit.snapshotSha256});
  }
  return createAutoCodingZip(artifacts);
}

export async function createAutoCodingZip(artifacts) {
  if (!Array.isArray(artifacts) || artifacts.length<2 || artifacts.length>20) {
    throw fail('AUTO_CODING_EXPORT_SELECTION','请选择至少两项可打包的研究产物。');
  }
  const snapshot = artifacts[0]?.snapshotSha256;
  const names = new Set();
  let sourceBytes = 0;
  for (const artifact of artifacts) {
    if (!artifact || typeof artifact.name!=='string' ||
        (!knownNames.has(artifact.name) && !knownChart.test(artifact.name)) ||
        names.has(artifact.name) || !(artifact.bytes instanceof Uint8Array) || !artifact.bytes.length) {
      throw fail('AUTO_CODING_EXPORT_SELECTION','ZIP 只接受已选择的报告、引文索引或图表。');
    }
    if (!/^[a-f0-9]{64}$/.test(snapshot??'') || artifact.snapshotSha256!==snapshot) {
      throw fail('AUTO_CODING_EXPORT_STALE','所有导出项须来自同一报告快照。');
    }
    names.add(artifact.name);
    sourceBytes += artifact.bytes.length;
    if (sourceBytes>64*1024*1024) throw fail('AUTO_CODING_EXPORT_TOO_LARGE','打包数据超过内存预算。');
  }
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const artifact of artifacts) {
    await writer.add(artifact.name,new Uint8ArrayReader(artifact.bytes));
  }
  const result = await writer.close();
  if (result.byteLength>maxZipBytes) {
    throw fail('AUTO_CODING_EXPORT_TOO_LARGE','ZIP 超过原生保存的 20 MiB 上限。');
  }
  return result;
}
