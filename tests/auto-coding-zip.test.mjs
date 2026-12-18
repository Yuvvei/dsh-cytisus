import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {ZipReader,Uint8ArrayReader,Uint8ArrayWriter} from '@zip.js/zip.js';
import {createAutoCodingZip} from '../src/server/auto-coding-zip.mjs';

const snapshotSha256 = 'a'.repeat(64);
const selected = [
  {name:'研究分析报告.docx',bytes:Buffer.from('合成报告'),snapshotSha256},
  {name:'报告引文索引.csv',bytes:Buffer.from('合成引文'),snapshotSha256},
  {name:'图表/图01_资料分布.svg',bytes:Buffer.from('<svg/>'),snapshotSha256},
];

test('archive is round-trippable and includes only the selected report artifacts',async()=>{
  const archive = await createAutoCodingZip(selected);
  const reader = new ZipReader(new Uint8ArrayReader(archive));
  try {
    const entries = await reader.getEntries();
    assert.deepEqual(entries.map(entry=>entry.filename),selected.map(item=>item.name));
    for (const [index,entry] of entries.entries()) {
      const extracted = await entry.getData(new Uint8ArrayWriter(),{checkSignature:true});
      assert.deepEqual(Buffer.from(extracted),selected[index].bytes);
    }
  } finally {await reader.close();}
  for (const name of ['研究项目.cytis','图表/../资料.svg','图表/原件.pdf']) {
    await assert.rejects(createAutoCodingZip([selected[0],{...selected[1],name}]),{code:'AUTO_CODING_EXPORT_SELECTION'});
  }
  await assert.rejects(createAutoCodingZip([selected[0],{...selected[1],snapshotSha256:'b'.repeat(64)}]),{code:'AUTO_CODING_EXPORT_STALE'});
});

test('ZIP larger than the native save limit is rejected before transfer',async()=>{
  await assert.rejects(createAutoCodingZip([
    {...selected[0],bytes:randomBytes(20*1024*1024)},selected[1],
  ]),{code:'AUTO_CODING_EXPORT_TOO_LARGE'});
});
