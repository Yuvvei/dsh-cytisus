import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile, unlink, lstat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {fileURLToPath} from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const IMPORT_LIMITS = Object.freeze({ bytes: 20 * 1024 * 1024, textLength: 5_000_000 });
const runFile = promisify(execFile);
const mimeByExtension = { txt: 'text/plain', md: 'text/markdown', markdown: 'text/markdown', csv: 'text/csv', json: 'application/json', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', pdf: 'application/pdf' };
const fail = (code, message, status = 400) => { const error = new Error(message); Object.assign(error, { code, status }); throw error; };
const hasUnpairedSurrogate = (text) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text);
export function validateDocumentText(text) {
  if (typeof text !== 'string') fail('MISSING_DOCUMENT_TEXT', '项目内每份文档都必须包含正文。', 422);
  if (!text.trim()) fail('EMPTY_DOCUMENT', '未能提取到非空文本。扫描 PDF 需要先进行 OCR。', 422);
  if (text.includes('\0')) fail('BINARY_DOCUMENT', '正文包含 NUL 字节，无法作为文本导入。', 422);
  if (hasUnpairedSurrogate(text)) fail('INVALID_UNICODE', '正文包含不完整的 Unicode 代理字符。', 422);
  if (text.length > IMPORT_LIMITS.textLength) fail('TEXT_TOO_LARGE', '提取后的正文不能超过 5,000,000 个 UTF-16 单元。', 413);
  return text;
}
function decodeXml(text) {
  if (/&(?!(?:#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos);)/i.test(text)) fail('INVALID_DOCX_XML', 'DOCX 正文包含不支持的 XML 实体。');
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos);/gi, (_, entity) => {
    if (entity[0] !== '#') return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[entity.toLowerCase()];
    const number = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    if (!Number.isInteger(number) || number < 0 || number > 0x10ffff || (number >= 0xd800 && number <= 0xdfff)) fail('INVALID_DOCX_XML', 'DOCX 包含无效 Unicode 字符。');
    return String.fromCodePoint(number);
  });
}
async function extractDocx(bytes) {
  let library;
  try { library = await import('@zip.js/zip.js'); }
  catch { fail('DOCX_UNAVAILABLE', 'DOCX 解析组件不可用，请先另存为 UTF-8 文本后导入。', 503); }
  const { ZipReader, Uint8ArrayReader } = library;
  const reader = new ZipReader(new Uint8ArrayReader(bytes));
  try {
    const entries = await reader.getEntries();
    const documents = entries.filter((item) => item.filename === 'word/document.xml' && !item.directory);
    if (documents.length > 1) fail('INVALID_DOCX', 'DOCX 包含重复的主文档条目。');
    const entry = documents[0];
    if (!entry) fail('INVALID_DOCX', '文件不是有效 DOCX：缺少 word/document.xml。');
    if (entry.encrypted) fail('ENCRYPTED_DOCUMENT', '无法导入加密的 DOCX，请提供未加密副本。');
    if (entry.uncompressedSize > IMPORT_LIMITS.bytes) fail('IMPORT_TOO_LARGE', 'DOCX 正文解压后超过 20 MiB。', 413);
    let xml;
    try {
      let size = 0;
      const chunks = [];
      await entry.getData(new WritableStream({ write(chunk) {
        size += chunk.byteLength;
        if (size > IMPORT_LIMITS.bytes) fail('IMPORT_TOO_LARGE', 'DOCX 正文解压后超过 20 MiB。', 413);
        chunks.push(chunk);
      } }), { checkSignature: true });
      xml = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    } catch (error) { if (error.status) throw error; fail('INVALID_DOCX', 'DOCX 解压、文本解码或完整性校验失败。'); }
    if (Buffer.byteLength(xml, 'utf8') > IMPORT_LIMITS.bytes) fail('IMPORT_TOO_LARGE', 'DOCX 正文解压后超过 20 MiB。', 413);
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) fail('INVALID_DOCX_XML', 'DOCX 含不支持的 XML 实体声明。');
    // Only the main document's text is imported. Comments, notes and text boxes
    // are not represented as independent sources or original-layout positions.
    const body = xml.match(/<(?:[\w.-]+:)?body\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?body>/i)?.[1];
    if (!body) fail('INVALID_DOCX_XML', 'DOCX 缺少有效正文结构。');
    const parts = [];
    for (const token of body.matchAll(/<(?:[\w.-]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?t>|<(?:[\w.-]+:)?(?:tab)\b[^>]*\/>|<(?:[\w.-]+:)?(?:br|cr)\b[^>]*\/>|<\/(?:[\w.-]+:)?(?:p|tr)>/g)) {
      parts.push(token[1] !== undefined ? decodeXml(token[1]) : /(?:tab)\b/.test(token[0]) ? '\t' : '\n');
    }
    return parts.join('').replace(/\n+$/, '');
  } catch (error) {
    if (error.status) throw error;
    fail('INVALID_DOCX', '无法读取 DOCX 压缩包，请检查文件是否损坏。', 422);
  } finally { await reader.close(); }
}
async function extractPdf(bytes, dataDir) {
  const extractor = process.env.CYTISUS_EXTRACTOR_PATH;
  const usePdfKit = !extractor && process.platform==='darwin';
  if (!usePdfKit && (!extractor || !isAbsolute(extractor))) fail('PDF_UNAVAILABLE', 'PDF 文本提取器不可用，请先转成 UTF-8 文本。', 503);
  const temporaryDirectory = join(dataDir, 'import-tmp');
  await mkdir(temporaryDirectory, { recursive: true, mode: 0o700 });
  const temporaryDirectoryStat = await lstat(temporaryDirectory);
  if (!temporaryDirectoryStat.isDirectory() || temporaryDirectoryStat.isSymbolicLink()) fail('UNSAFE_IMPORT_DIRECTORY', '导入临时目录必须位于本应用的数据目录内。', 500);
  const temporaryFile = join(temporaryDirectory, `${randomUUID()}.pdf`);
  try {
    await writeFile(temporaryFile, bytes, { mode: 0o600, flag: 'wx' });
    const command = usePdfKit ? '/usr/bin/osascript' : extractor;
    const args = usePdfKit ? ['-l','JavaScript',fileURLToPath(new URL('./extract-pdf.js',import.meta.url)),temporaryFile] : [temporaryFile];
    const {stdout} = await runFile(command,args,{encoding:'utf8',timeout:45_000,maxBuffer:IMPORT_LIMITS.bytes,windowsHide:true});
    return usePdfKit ? JSON.parse(stdout) : stdout;
  } catch (error) {
    if (error.code && error.status) throw error;
    fail('PDF_EXTRACTION_FAILED', 'PDF 文本提取失败；可能是扫描件、加密文件或文件已损坏。当前未提供 OCR。', 422);
  } finally { await unlink(temporaryFile).catch(() => {}); }
}
export async function parseDocument(payload, { dataDir }) {
  if (!payload || typeof payload !== 'object') fail('INVALID_IMPORT', '请提供文件名称和文件内容。');
  if (typeof payload.name !== 'string' || !payload.name.trim() || payload.name.length > 255 || /[\0\r\n]/.test(payload.name)) fail('INVALID_FILENAME', '文件名不能为空，且不能超过 255 个字符。');
  const name = payload.name.replaceAll('\\', '/').split('/').at(-1).trim();
  if (!name || name === '.' || name === '..') fail('INVALID_FILENAME', '请提供有效的文件名。');
  const extension = name.includes('.') ? name.split('.').at(-1).toLowerCase() : 'txt';
  const mimeType = mimeByExtension[extension];
  if (!mimeType) fail('UNSUPPORTED_FORMAT', '仅支持 TXT、Markdown、CSV、JSON、DOCX 和带文本的 PDF。', 415);
  if (payload.text !== undefined && payload.base64 !== undefined) fail('INVALID_IMPORT', 'text 和 base64 只能提供其中一种。');
  let bytes;
  if (payload.text !== undefined) {
    if (!['txt', 'md', 'markdown', 'csv', 'json'].includes(extension)) fail('INVALID_IMPORT', 'DOCX/PDF 必须以文件内容（base64）导入。');
    if (typeof payload.text !== 'string') fail('INVALID_IMPORT', 'text 必须是字符串。');
    if (hasUnpairedSurrogate(payload.text)) fail('INVALID_UNICODE', '正文包含不完整的 Unicode 代理字符。');
    bytes = Buffer.from(payload.text, 'utf8');
  } else {
    if (typeof payload.base64 !== 'string') fail('INVALID_IMPORT', '请提供 text 或 base64 文件内容。');
    if (payload.base64.length > Math.ceil(IMPORT_LIMITS.bytes / 3) * 4 + 4) fail('IMPORT_TOO_LARGE', '单个文件不能超过 20 MiB。', 413);
    // Avoid a grouped repetition over multi-megabyte input: V8's regexp
    // engine can exhaust its stack on otherwise valid uploads below the limit.
    if (!payload.base64 || payload.base64.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(payload.base64)) fail('INVALID_BASE64', '文件内容不是有效的 base64。');
    const padding = payload.base64.endsWith('==') ? 2 : payload.base64.endsWith('=') ? 1 : 0;
    const firstPadding = payload.base64.indexOf('=');
    if (firstPadding !== -1 && firstPadding !== payload.base64.length - padding) fail('INVALID_BASE64', '文件内容不是有效的 base64。');
    bytes = Buffer.from(payload.base64, 'base64');
    if (bytes.toString('base64') !== payload.base64) fail('INVALID_BASE64', '文件内容不是规范的 base64。');
  }
  if (bytes.byteLength > IMPORT_LIMITS.bytes) fail('IMPORT_TOO_LARGE', '单个文件不能超过 20 MiB。', 413);
  let text;
  if (extension === 'docx') text = await extractDocx(bytes);
  else if (extension === 'pdf') {
    if (!bytes.subarray(0, 1024).includes(Buffer.from('%PDF-'))) fail('INVALID_PDF', '文件缺少 PDF 标识。');
    text = await extractPdf(bytes, dataDir);
  } else {
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { fail('UNSUPPORTED_ENCODING', '文本不是有效 UTF-8，请转换为 UTF-8 后导入。', 422); }
    if (extension === 'json') { try { JSON.parse(text); } catch { fail('INVALID_JSON', 'JSON 文件语法无效。', 422); } }
  }
  validateDocumentText(text);
  const importMode = extension === 'docx' ? 'docx-main-text' : extension === 'pdf' ? 'pdf-text' : 'utf8-text';
  const extraction = {
    version: '1',
    engine: extension === 'docx' ? 'docx-main-text' : extension === 'pdf' ? 'pdfkit' : 'utf8',
    mode: importMode,
    coordinateUnit: 'utf16-code-unit',
    mapping: extension === 'docx' || extension === 'pdf' ? 'text-only' : 'identity',
    // Identity addresses decoded text, never byte offsets in a UTF-8 file.
    sourceCoordinateUnit: extension === 'docx' || extension === 'pdf' ? 'unavailable' : 'utf16-code-unit',
  };
  return { name, mimeType, text, length: text.length, sha256: createHash('sha256').update(text, 'utf8').digest('hex'), originalSha256: createHash('sha256').update(bytes).digest('hex'), originalSize: bytes.byteLength, importMode, originalBytes: Buffer.from(bytes), extraction };
}
