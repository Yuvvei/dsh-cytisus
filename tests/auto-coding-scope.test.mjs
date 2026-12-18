import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {validateAutoCodingScope, planAutoCodingWindows, CONTEXT_WINDOWS} from '../src/server/auto-coding-scope.mjs';
import {createDomain} from '../src/server/domain.mjs';
import {createResearchManager, serializeResearchRunBody} from '../src/server/research.mjs';
import {RESEARCH_BODY_LIMIT} from '../src/server/research-schema.mjs';
import {fingerprintAutoCodingReportInputs} from '../src/server/auto-coding-report-inputs.mjs';
import {planAutoCodingCodebook} from '../src/server/auto-coding-codebook.mjs';
import {exportResearchToolkit} from '../src/server/toolkit.mjs';
import {zipReaderToolkit} from '../src/server/auto-coding-zip.mjs';
import {TextWriter,Uint8ArrayReader,Uint8ArrayWriter,ZipReader} from '@zip.js/zip.js';

const sourceText = '合'.repeat(19_998) + '😀';

test('automatic coding never replaces a pending or approved project codebook', async t => {
  const dataDir = await mkdtemp(join(tmpdir(),'cytisus-g3-'));
  const domain = createDomain({dataDir});
  t.after(async()=>{domain.close();await rm(dataDir,{recursive:true,force:true});});
  const ui = {channel:'ui',actor:'研究者'};
  assert.equal(planAutoCodingCodebook(domain.getState()).mode,'draft');
  const {result:pending} = await domain.dispatch('submit_codebook_review',{
    title:'合成主题',items:[{key:'care',name:'社区照护',description:'明确提供照护支持。'}],
  },{channel:'agent',actor:'合成验证'});
  assert.throws(()=>planAutoCodingCodebook(domain.getState(),pending.id),{code:'AUTO_CODING_CODEBOOK_CONFIRMATION'});
  await domain.dispatch('resolve_codebook_review',{id:pending.id,keep:[{key:'care'}]},ui);
  assert.throws(()=>planAutoCodingCodebook(domain.getState()),{code:'AUTO_CODING_CODEBOOK_CONFIRMATION'});
  const plan = planAutoCodingCodebook(domain.getState(),pending.id);
  assert.equal(plan.mode,'reuse');
  assert.equal(plan.bindings.size,1);
  await domain.dispatch('update_code',{id:[...plan.bindings.keys()][0],description:'定义已调整。'},ui);
  assert.throws(()=>planAutoCodingCodebook(domain.getState(),pending.id),{code:'AUTO_CODING_CODEBOOK_CHANGED'});
});

test('report fingerprints distinguish changes to actual task inputs and ignore unrelated drafts', () => {
  const state = {
    documents:[{id:'selected',sha256:'S1'},{id:'other',sha256:'O1'}], codes:[],
    suggestions:[{id:'s1',documentId:'selected',status:'accepted',codingId:'c1'}],
    codings:[{id:'c1',documentId:'selected',start:0,end:4,text:'原文证据'}],
  };
  const scope = {sourceIds:['selected'],suggestionIds:['s1']};
  const report = {overview:'摘要'};
  const before = fingerprintAutoCodingReportInputs(state,scope,report);
  state.documents[1].sha256 = 'O2';
  state.suggestions.push({id:'s2',documentId:'selected',status:'pending'});
  scope.suggestionIds.push('s2');
  assert.deepEqual(fingerprintAutoCodingReportInputs(state,scope,report),before);
  state.documents[0].sha256 = 'S2';
  state.codings[0].end = 3;
  state.codebookReview = {id:'review',status:'pending'};
  const after = fingerprintAutoCodingReportInputs(state,scope,{overview:'另一摘要'});
  for (const key of Object.keys(before)) assert.notEqual(after[key],before[key]);
});

test('automatic scope enforces both agreed caps and excludes invalid sources', () => {
  const sources = Array.from({length:10}, (_, id) => ({id:String(id),text:sourceText}));
  assert.equal(validateAutoCodingScope(sources), 200_000);
  assert.throws(() => validateAutoCodingScope([...sources,{id:'extra',text:'合'}]), {code:'AUTO_CODING_SOURCE_COUNT'});
  assert.throws(() => validateAutoCodingScope([{...sources[0],text:sourceText+'合'},...sources.slice(1)]), {code:'AUTO_CODING_SOURCE_SIZE'});
  for (const invalid of [[sources[0],sources[0]],[{id:'empty',text:' \n'}],[{id:'invalid',text:'\ud800'}]]) {
    assert.throws(() => validateAutoCodingScope(invalid), {code:'AUTO_CODING_INVALID_SOURCE'});
  }
});

test('windows cover all text, prefer paragraphs, and never split Unicode pairs', () => {
  assert.deepEqual(planAutoCodingWindows('甲乙丙丁戊\n下一段内容很长', {size:8,overlap:2})[0], {start:0,end:6});
  for (const text of ['甲😀乙🧪丙丁\n𠮷丁\n戊'.repeat(103),sourceText]) {
    for (const [size, overlap] of [[4,1],[12,0],[12,9],[2_500,200],[4_000,200]]) {
      const windows = planAutoCodingWindows(text,{size,overlap});
      let covered = 0;
      for (const {start,end} of windows) {
        assert.ok(start <= covered && end > covered);
        assert.ok(end-start <= size);
        assert.ok(text.slice(start,end).isWellFormed());
        covered = end;
      }
      assert.equal(covered, text.length);
    }
  }
});

test('context windows preserve a speaker turn with an earlier denial and later correction', () => {
  const previous='采访者：'+'合'.repeat(1_700)+'？';
  const answer='受访者：我以前并不是不愿求助。'+ '当时没有找到电话。'.repeat(100)+'但后来从公告找到了电话。';
  const text=previous+'\n'+answer+'\n'+'后续资料🧪'.repeat(800);
  const windows=planAutoCodingWindows(text,CONTEXT_WINDOWS);
  assert.equal(windows[0].end,previous.length);
  assert.ok(windows.some(({start,end})=>text.slice(start,end).includes(answer)));
  assert.equal(windows.at(-1).end,text.length);
  for (const [i,{start,end}] of windows.entries()) {
    assert.ok(text.slice(start,end).isWellFormed());
    if (i) assert.ok(windows[i-1].end-start>=CONTEXT_WINDOWS.overlap);
  }
});

test('V110-G2 measures real research serialization separately from the source cap', async t => {
  const dataDir = await mkdtemp(join(tmpdir(),'cytisus-g2-'));
  const domain = createDomain({dataDir});
  t.after(async () => {domain.close();await rm(dataDir,{recursive:true,force:true});});
  const research = createResearchManager({domain,workflow:{runMutation:(...args)=>domain.dispatch(...args)}});
  const context = {channel:'ui',actor:'合成验证'};
  await assert.rejects(domain.dispatch('create_memo',{title:'测试普通备忘录上限',body:'合'.repeat(100_001)},context),{code:'INVALID_FIELD'});
  const {result:memo}=await domain.dispatch('create_memo',{title:'测试普通备忘录'},context);
  await assert.rejects(domain.dispatch('update_memo',{id:memo.id,body:JSON.stringify({
    format:'cytisus-research-run',version:1,report:'合'.repeat(100_001),
  })},context),{code:'INVALID_FIELD'});
  const documents = [];
  for (let i=0;i<10;i++) {
    const {result} = await domain.dispatch('import_document',{name:`合成${i}.txt`,text:sourceText},context);
    documents.push(result);
  }
  for (const count of [5,10]) {
    const selected = documents.slice(0,count);
    const run = await research.create({title:'体积验证',protocol:{
      question:'合成资料体积是多少？',method:'content-analysis',approach:'inductive',
      analysisUnit:'片段',sourceIds:selected.map(doc=>doc.id),
    }},context);
    const reading = selected.map(doc=>({documentId:doc.id,sha256:doc.sha256,ranges:[[0,sourceText.length]],note:''}));
    const base = JSON.parse(domain.getState().memos.find(memo=>memo.id===run.id).body);
    for (const quoteUnits of [8,24,160,330]) {
      const findings = Array.from({length:50},(_,finding)=>({
        id:`F${finding}`,title:`合成发现 ${finding}`,interpretation:'检查序列化体积。',
        codeIds:[],counterEvidence:[],limitations:'',
        evidence:Array.from({length:10},(_,index)=>{
          const n = finding*10+index;
          const doc = selected[n%count], start = Math.floor(n/count)*Math.min(quoteUnits,160), end = start+quoteUnits;
          return {documentId:doc.id,sha256:doc.sha256,start,end,quote:sourceText.slice(start,end)};
        }),
      }));
      const report = {overview:'合成验证',methodDescription:'核对具体边界',findings,unresolved:[],qualityNotes:[],reflections:''};
      const input = {id:run.id,stage:'ready',reading,report};
      const body = serializeResearchRunBody({...base,stage:'ready',reading,report},input);
      const metrics = {sources:count,sourceUnits:count*sourceText.length,findings:50,evidence:500,
        quoteUnits,bodyUnits:body.length,bodyBytes:Buffer.byteLength(body)};
      if (body.length<=RESEARCH_BODY_LIMIT) {
        await research.update(input,context);
        const saved = domain.getState().memos.find(memo=>memo.id===run.id).body;
        assert.equal(saved.length, metrics.bodyUnits);
        assert.equal(Buffer.byteLength(saved), metrics.bodyBytes);
        t.diagnostic(JSON.stringify({...metrics,result:'saved'}));
        if (count===5 && quoteUnits===160) {
          const captured = research.capture(run.id,domain.getState().project.revision);
          const toolkit = await exportResearchToolkit({dataDir,...captured,packageScope:'reader'});
          const names = ['研究分析报告.docx','报告引文索引.csv'];
          const archive = await zipReaderToolkit(toolkit,names);
          const zip = new ZipReader(new Uint8ArrayReader(archive));
          try {
            const [word,csv] = await zip.getEntries();
            assert.deepEqual([word.filename,csv.filename],names);
            const rows = (await csv.getData(new TextWriter(),{checkSignature:true})).trim().split(/\r?\n/);
            assert.equal(rows.length,501);
            const rowDetails = rows.slice(1).map(row=>row.split('","').slice(2,8).filter((_,index)=>index!==1).join('","'));
            const expectedDetails = findings.flatMap(finding=>finding.evidence.map(citation=>[
              selected.find(doc=>doc.id===citation.documentId).name,
              citation.start,citation.end,citation.quote,citation.sha256,
            ].join('","')));
            assert.deepEqual(rowDetails.sort(),expectedDetails.sort());
            const docx = new ZipReader(new Uint8ArrayReader(await word.getData(new Uint8ArrayWriter(),{checkSignature:true})));
            try {
              const document = (await docx.getEntries()).find(entry=>entry.filename==='word/document.xml');
              const xml = await document.getData(new TextWriter(),{checkSignature:true});
              assert.equal((xml.match(/<w:bookmarkStart\b/g)??[]).length,500);
              for (const finding of findings) assert.ok(xml.includes(finding.title));
            } finally { await docx.close(); }
          } finally { await zip.close(); }
          t.diagnostic(JSON.stringify({result:'reader-zip-verified',archiveBytes:archive.byteLength,findings:50,evidence:500}));
          const freshDir=await mkdtemp(join(tmpdir(),'cytisus-large-research-open-'));
          const reopened=createDomain({dataDir:freshDir});
          try {
            const savedMemo=captured.portable.memos.find(memo=>memo.id===run.id);
            assert.ok(savedMemo.versions.some(version=>version.body.length>100_000));
            await reopened.dispatch('import_project',{project:captured.portable},context);
            const reopenedResearch=createResearchManager({domain:reopened}).read(run.id);
            assert.deepEqual(reopenedResearch.report.findings,findings);
            assert.equal(reopenedResearch.stale,false);
          } finally {
            reopened.close();
            await rm(freshDir,{recursive:true,force:true});
          }
        }
      } else {
        await assert.rejects(research.update(input,context),{code:'RESEARCH_RUN_TOO_LARGE'});
        t.diagnostic(JSON.stringify({...metrics,result:'RESEARCH_RUN_TOO_LARGE'}));
      }
      if (quoteUnits===8) assert.ok(body.length<=100_000);
      if (quoteUnits===160) assert.ok(body.length>100_000);
      if (quoteUnits===330) assert.ok(body.length>RESEARCH_BODY_LIMIT);
    }
  }
});
