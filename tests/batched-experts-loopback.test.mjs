import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {ZipReader, Uint8ArrayReader, TextWriter} from '@zip.js/zip.js';
import {startServer} from '../src/server/server.mjs';

const question = '账号与私信的转交有哪些条件？';
const matchQuote = text => text.match(/样本\d+认为[^。]+。/u)?.[0];
function documentFor(index, total, assistant) {
  const quote = '样本' + index + '认为' + (index === total ? '账号也不应转交。' : '账号可以转交，但私信需保密。');
  const lead = assistant === 'literature' ? '研究结果\n作者记载：' : '采访者：是否同意转交？\n受访者：';
  const tail = assistant === 'literature' ? '\n参考文献\n[1] 仅见于书目的虚构条目。' : '';
  return {name:'合成材料' + index + '.txt', text:lead + quote + '另有代理权问题。' + '\n' + '这段文字交代采集过程。'.repeat(1091) + tail};
}

// Only the DSH model response is replaced. Research routes, the assistant prompt builder,
// JSON parsing, local evidence validation, SQLite, review and export use the production path.
const reference='按转交对象区分账号与私信，分别核查授权条件。';
function modelTransport(assistant, codingCalls, approach) {
  return async (_url, request) => {
    codingCalls.requests=(codingCalls.requests??0)+1;
    const {prompt} = JSON.parse(request.body);
    const boundary = prompt.lastIndexOf('\n\n---\n\n');
    const instructions = prompt.slice(0, boundary);
    assert.ok(instructions.includes(assistant === 'literature' ? '文献综述助手' : '定性访谈与田野调查助手'));
    const p = JSON.parse(prompt.slice(boundary + "\n\n---\n\n".length));
    if(p.samples||p.windows)assert.equal(p.theoryFramework,approach==='deductive'?reference:undefined);
    if(p.mode==='read')assert.equal(p.theoryFramework,undefined);
    let result;
    if(p.mode==='pilot'){
      result=p.windows.map(({windowId,text})=>{
        const quote=matchQuote(text);
        return quote?{windowId,candidates:[{codeKey:p.codes[0].key,quote,cue:'转交',basis:'原文明确限制转交。'}]}:
          {windowId,candidates:[],noCandidateReason:'试编片段仅交代背景。'};
      });
    }else if(p.mode==='compare'){
      result={summary:'不同材料对转交持不同看法。',quotes:[],topics:['转交']};
    }else if (p.mode === 'read' || p.mode === 'overview') {
      if(p.purpose&&p.text.includes('样本1认为'))codingCalls.blind=(codingCalls.blind??0)+1;
      const quote = matchQuote(p.text ?? '');
      result = {summary:'分析需区分账号和私信。', quotes:quote ? [quote] : []};
    } else if (p.samples) {
      const sample = p.samples.find(item => matchQuote(item.text));
      result = {items:[{key:'scope', parentKey:null, name:'转交边界', definition:'账号与通信内容的转交条件。',
        inclusion:'明示允许、限制或反对转交', exclusion:'仅交代研究过程',
        examples:[{kind:'typical', sampleId:sample.id, quote:matchQuote(sample.text)}]}], gaps:[]};
    } else if (p.windows) {
      assert.equal(JSON.parse(request.body).researchPhase,'coding');
      if(assistant==='qualitative'&&!codingCalls.pauseTest){
        codingCalls.pauseTest=true;
        await delay(5000,undefined,{signal:request.signal});
        assert.fail('pause should interrupt the in-flight call');
      }
      if(assistant==='literature'&&p.windows[0].text.includes('样本1认为')&&!codingCalls.failed){
        codingCalls.timeouts=(codingCalls.timeouts??0)+1;
        if(codingCalls.timeouts===3){
          assert.equal(p.windows[0].wholeMaterial,false);
          codingCalls.failed=true;
        }
        await delay(100);
        return Response.json({code:'AI_TIMEOUT',error:'模拟超时'},{status:504});
      }
      result = p.windows.map(({windowId, text}) => {
        assert.ok(!text.includes('仅见于书目'));
        const quote = matchQuote(text);
        if(!quote){
          assert.ok(text.includes('交代采集过程'), 'later windows must contain only background');
          codingCalls.background=(codingCalls.background??0)+1;
          return {windowId,candidates:[],noCandidateReason:'方法背景。'};
        }
        if(assistant==='qualitative'||Number(quote.match(/样本(\d+)/u)[1])>32)assert.ok(p.windows[0].independentReading);
        if(assistant==='qualitative'&&quote.startsWith('样本1认为')&&!codingCalls.failed){
          codingCalls.failed=true;
          return {windowId,segmented:true,candidates:[{codeKey:'invalid',quote,cue:'转交',basis:'模拟未知码'}]};
        }
        codingCalls.push(quote);
        return {windowId, segmented:true, discussion:[{quote:'另有代理权问题。',reason:'缺少代理相关码'},{quote:'伪造',reason:'不应入库'}], candidates:[{k:p.codes[0].key, q:quote, c:'转交', r:'原段明确说明转交范围。'}]};
      });
    } else if (p.evidence || p.catalogue) {
      const rows = p.evidence ?? p.catalogue;
      if(p.evidence?.some(e=>e.text.includes('也不应转交'))){
        assert.ok(p.evidence.some(e=>e.batch===2&&e.check?.includes('反例线索')));
      }
      const counter = rows.find(row => row.text?.includes('也不应转交'));
      result = {overview:'研究对象对账号和私信有不同的转交条件。', findings:[{
        title:'转交意愿有条件', interpretation:'部分材料表达了反对意见。', limitations:'仅限本次范围。',
        supportIds:[rows.find(row => row !== counter).id], counterIds:counter ? [counter.id] : [],
      }], unresolved:[]};
    } else {
      throw new Error('Unexpected fixture model operation');
    }
    const text=p.mode==='read'?'[1] 以下是分析结果\n'+JSON.stringify(result).slice(0,-1)+',}':JSON.stringify(result);
    return new Response(JSON.stringify({text, model:'synthetic-test'}));
  };
}

for (const [assistant,approach] of [['literature','inductive'],['qualitative','inductive'],['qualitative','deductive']]) {
  test('DSH ' + assistant + ' ' + approach + ' creates, extends, reviews and exports one research task', async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'cytisus-expert-batches-'));
    const codingCalls = [];
    // Inject transport explicitly; both URL and token are inert test values.
    const oldURL = process.env.CYTISUS_DSH_AI_URL, oldToken = process.env.CYTISUS_DSH_AI_TOKEN;
    process.env.CYTISUS_DSH_AI_URL = 'http://127.0.0.1:1/test-only';
    process.env.CYTISUS_DSH_AI_TOKEN = 'synthetic-token-for-injected-transport';
    let app;
    t.after(async () => {
      await app?.close();
      if (oldURL === undefined) delete process.env.CYTISUS_DSH_AI_URL; else process.env.CYTISUS_DSH_AI_URL = oldURL;
      if (oldToken === undefined) delete process.env.CYTISUS_DSH_AI_TOKEN; else process.env.CYTISUS_DSH_AI_TOKEN = oldToken;
      await rm(dataDir, {recursive:true, force:true});
    });
    const open = () => startServer({dataDir, aiTransport:modelTransport(assistant, codingCalls, approach)});
    app = await open();
    function request(path, body) {
      return fetch(new URL(path, app.url), {method:body ? 'POST' : 'GET',
        headers:{Authorization:'Bearer ' + app.runtime.uiToken, 'Content-Type':'application/json'},
        ...(body ? {body:JSON.stringify(body)} : {})});
    }
    async function call(path, body) {
      const response = await request(path, body), value = await response.json();
      assert.equal(response.status, 200, path + ' ' + JSON.stringify(value.error));
      return value.result;
    }
    const revision = () => app.domain.getState().project.revision;
    const action = extra => ({requestId:randomUUID(), expectedRevision:revision(), ...extra});
    const initialCount = assistant === 'literature' ? 32 : 2;
    const count = assistant === 'literature' ? 36 : 4;
    const sources = [];
    for (let index = 1; index <= count; index++) {
      const doc = documentFor(index, count, assistant);
      const {id, sha256} = await call('/api/action', {action:'import_document', payload:doc});
      sources.push({id, sha256, length:doc.text.length});
    }
    const ids = sources.map(s => s.id);
    const run = await call('/api/research-runs', {title:'合成分批研究', isolatedCodebook:true,
      protocol:{assistant, studyMode:assistant==='literature'?'global':'incremental',method:'content-analysis', approach,...(approach==='deductive'?{theoryFramework:reference}:{}), question, analysisUnit:'完整观点', sourceIds:ids.slice(0, initialCount)}});
    if(assistant==='literature'){
      const rejected=await request('/api/research-runs',{title:'无效文献路径',isolatedCodebook:true,protocol:{...run.protocol,approach:'hybrid'}});
      assert.equal(rejected.status,422);
      assert.equal((await rejected.json()).error.code,'INVALID_RESEARCH_APPROACH');
    }
    const path = '/api/research-runs/' + run.id, book = path + '/auto-codebook';
    const options = {expectedRevision:revision(), adaptiveDepth:true, targetDepth:1};
    const preview = await call(book + '/preview', options);
    assert.equal(preview.estimate.calls,assistant==='literature'?38:4);
    assert.equal(preview.estimate.coding.windows,2*initialCount);
    assert.equal(preview.estimate.coding.calls,initialCount*(assistant==='literature'?2:4));
    const draft = await call(book, action({...options, action:'generate', previewId:preview.id, cloudConsent:'v110-hosted-batch'}));
    assert.ok(draft.pilot.count>0,JSON.stringify(draft.pilot));
    assert.equal(app.domain.getState(run.id).suggestions.length,0);
    assert.equal(app.domain.getState(run.id).codings.length,0);
    const pending = await call(book, action({action:'submit', draftRevision:draft.draft.revision}));
    const approved = await call(book, action({action:'resolve', reviewId:pending.reviewId, keep:[{key:'scope'}]}));
    const chat = await call('/api/research-assistant/chat', {assistant, researchRunId:run.id, message:'「转交边界」的定义是什么？'});
    assert.match(chat.message, /账号与通信内容/);
    const greeting=await call('/api/research-assistant/chat',{assistant:assistant==='literature'?'qualitative':'literature',researchRunId:run.id,message:'你好'});
    assert.ok(greeting.message.includes(assistant==='literature'?'文献综述助手':'定性访谈与田野调查助手'));

    async function codeAndReview(expectedSources,appended=false) {
      const before=revision(),callsBefore=codingCalls.requests;
      const forecast=await call(path+'/estimate',{phase:'coding'});
      assert.equal(forecast.windows,2*expectedSources);
      const independent=assistant==='qualitative'||appended;
      const preReads=appended&&assistant==='qualitative'?expectedSources:0;
      assert.equal(forecast.calls,forecast.windows*(independent?2:1)+preReads);
      assert.equal(codingCalls.requests,callsBefore);
      assert.equal(revision(),before);
      assert.doesNotMatch(JSON.stringify(forecast),/样本|转交/);
      let status = await call('/api/auto-coding/tasks', {expectedRevision:revision(), researchRunId:run.id, reviewId:approved.reviewId, autoContinue:true});
      const task = '/api/auto-coding/tasks/' + status.taskId;
      const activity=[];
      for (let i=0; i < 900 && (status.stage === 'running' || status.stage === 'paused' && !status.pauseReason); i++) {
        await delay(20);
        status = await call(task + '?researchRunId=' + run.id);
        if(status.activity)activity.push(status.activity);
        if(assistant==='qualitative'&&codingCalls.pauseTest&&!codingCalls.resumed){
          await call(task+'/pause',{researchRunId:run.id,expectedRevision:revision()});
          for(let j=0;j<80;j++){
            await delay(20);
            status=await call(task+'?researchRunId='+run.id);
            if(status.stage!=='running')break;
          }
          assert.equal(status.stage,'paused');
          assert.equal(status.failedDocuments,0);
          const file=join(dataDir,'auto-coding-checkpoints',app.domain.getState().project.id+'-'+status.taskId+'.json');
          assert.equal(JSON.parse(await readFile(file,'utf8')).readingNotes.length,1);
          codingCalls.resumed=true;
          status=await call(task+'/resume',{researchRunId:run.id,expectedRevision:revision(),autoContinue:true});
        }
      }
      assert.equal(status.stage, 'awaiting-review', JSON.stringify({stage:status.stage, reason:status.pauseReason}));
      const file=join(dataDir,'auto-coding-checkpoints',app.domain.getState().project.id+'-'+status.taskId+'.json');
      assert.equal(JSON.parse(await readFile(file,'utf8')).readingNotes,undefined);
      if(codingCalls.failed&&!codingCalls.retried){
        if(assistant==='qualitative')assert.equal(codingCalls.blind,1,'resume must reuse the independent reading');
        if(assistant==='literature'){
          assert.ok(activity.some(a=>a.includes('第 1 / 32 份')&&a.includes('已等待')));
          assert.ok(activity.some(a=>a.includes('重试 1/2')));
          assert.ok(activity.some(a=>a.includes('缩小分段')));
          assert.ok(status.emptyWindows.some(w=>w.noCandidateType==='model-failure'));
        }
        assert.equal(status.failedDocuments,1);
        const check=await call(path+'/quality');
        assert.equal(check.failed,1);
        assert.ok(check.retryable);
        const retry=await call(path+'/estimate',{phase:'coding',action:'retry-failed'});
        assert.ok(retry.calls>0&&retry.calls<forecast.calls);
        status=await call(task+'/retry-failed',{researchRunId:run.id,expectedRevision:revision(),autoContinue:true});
        for(let i=0;i<300&&status.stage==='running';i++){
          await delay(20);
          status=await call(task+'?researchRunId='+run.id);
        }
        assert.equal(status.failedDocuments,0);
        codingCalls.retried=true;
      }
      // Added sources run without injected failures. Long interviews require an overview per new source.
      if(appended)assert.equal(codingCalls.requests-callsBefore,forecast.calls);
      assert.ok(codingCalls.background>=expectedSources);
      assert.equal(status.pendingSuggestionIds.length, expectedSources);
      assert.equal(status.discussionSegments.length, expectedSources);
      assert.ok(status.discussionSegments.every(s=>s.quote==='另有代理权问题。'));
      const blocked = await request(path + '/ai-report', action({reference:'',cloudConsent:'v110-hosted-batch'}));
      assert.equal(blocked.status, 409);
      const reviewed = await call(task + '/review-all', action({researchRunId:run.id}));
      assert.equal(reviewed.stage, 'windows-complete');
    }
    await codeAndReview(initialCount);
    const originalIds = app.domain.getState(run.id).codings.map(c => c.id);
    async function saveReport(size) {
      assert.equal((await call(path+'/estimate',{phase:'report'})).calls,1);
      const ai = await call(path + '/ai-report', action({reference:'',cloudConsent:'v110-hosted-batch'}));
      assert.ok(ai.draft.report.qualityNotes.length);
      const quality=await call(path+'/quality');
      assert.equal(quality.total,size);
      assert.equal(quality.coded,size);
      assert.equal(quality.failed,0);
      const reading = sources.slice(0, size).map(s => ({documentId:s.id, sha256:s.sha256, ranges:[[0, s.length]], note:'合成复核'}));
      await call(path, action({stage:'ready', reading, report:ai.draft.report}));
      return ai.draft.report;
    }
    const original = await saveReport(initialCount);
    assert.equal(original.findings[0].counterEvidence.length, 0);
    await app.close();
    app = await open();
    const appended = ids.slice(initialCount);
    assert.equal((await request(path+'/append-sources',action({sourceIds:[ids[0]]}))).ok,false);
    const append=action({sourceIds:appended});
    await call(path + '/append-sources', append);
    await call(path + '/append-sources', append);
    const updated = await call(path);
    assert.deepEqual(updated.reportSourceIds, ids.slice(0, initialCount));
    assert.deepEqual(updated.report, original);
    const zipBody = () => ({runId:run.id, expectedRevision:revision(), packageScope:'reader', names:['研究分析报告.docx', '报告引文索引.csv']});
    assert.equal((await request('/api/toolkits/zip', zipBody())).ok, false);
    codingCalls.length = 0;
    await codeAndReview(appended.length,true);
    assert.equal(codingCalls.length, appended.length);
    assert.ok(codingCalls.every(q => Number(q.match(/样本(\d+)/u)[1]) > initialCount));
    const codings = app.domain.getState(run.id).codings;
    assert.equal(codings.length, count);
    assert.ok(originalIds.every(id => codings.some(c => c.id === id)));
    const revised = await saveReport(count);
    assert.equal(revised.findings[0].counterEvidence[0].documentId, ids.at(-1));
    const response = await request('/api/toolkits/zip', zipBody());
    assert.equal(response.status, 200);
    const reader = new ZipReader(new Uint8ArrayReader(new Uint8Array(await response.arrayBuffer())));
    try {
      const files = await reader.getEntries();
      assert.deepEqual(files.map(f => f.filename).sort(), zipBody().names.sort());
      const csv = await files.find(f => f.filename.endsWith('.csv')).getData(new TextWriter());
      assert.match(csv, /也不应转交/);
    } finally { await reader.close(); }
    assert.equal(app.domain.validateProject(app.domain.exportProject()), true);
    await call(path+'/codebook-version',action({}));
    const fresh=await call(path);
    assert.deepEqual(fresh.protocol.sourceIds,ids);
    assert.equal(fresh.sourceBatches,undefined);
    const nextDraft=await call(book);
    assert.equal(nextDraft.stage,'draft');
    assert.equal(nextDraft.draft.items[0].examples.length,0);
    assert.equal(app.domain.getState(run.id).codings.length,0);
    await call(path+'/codebook-version',action({versionId:approved.reviewId}));
    assert.equal((await call(path)).sourceBatches.length,2);
    const copy=await call(book,action({action:'fork'}));
    const copyBook='/api/research-runs/'+copy.runId+'/auto-codebook';
    const inherited=await call(copyBook);
    assert.equal(inherited.draft.items[0].definition,nextDraft.draft.items[0].definition);
    assert.deepEqual(inherited.draft.items[0].examples,[]);
    assert.equal(app.domain.getState(copy.runId).codings.length,0);
    const review=await call(copyBook,action({action:'submit',draftRevision:inherited.draft.revision}));
    await call(copyBook,action({action:'resolve',reviewId:review.reviewId,keep:[{key:'scope'}]}));
    assert.equal(app.domain.getState(run.id).codings.length,count);
  });
}
