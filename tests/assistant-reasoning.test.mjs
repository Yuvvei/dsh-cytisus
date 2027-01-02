import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createResearchAssistantChat} from '../src/server/research-assistants/chat.mjs';
import {createResearchAssistantModel} from '../src/server/research-assistants/runner.mjs';

const questions=[
  '请比较全部纳入资料，分析通勤者选择公交或地铁的原因。区分个人偏好和线路限制，并提供原文依据。',
  '我认为乘坐公交的人都只关注票价。请根据当前研究资料判断这个结论是否成立，并找反例。',
  '从出行选择理论看，候车时间与票价如何影响通勤选择？请区分材料直接支持的发现和理论推断。',
  '请核对报告第十二项研究发现的证据。“路程短却更费时”这一结论是否有充分依据？有没有可能存在其他解释？',
  '请审查报告第十项研究发现，检查是否把出行距离与耗时的相关性当成因果关系。',
  '请核对报告第六项研究发现的证据，换乘便利为什么仍难抵消等车时间？',
  '换一种解释，不要重复刚才的观点。',
  '有没有能够推翻你刚才解释的反例？',
  '只在聊天中将我们刚才讨论的内容改写成一段简短的研究发现，控制在300字以内，保留研究局限，不要保存到报告。',
];

function setup(assistant='qualitative'){
  const docs=Array.from({length:15},(_,i)=>({
    id:randomUUID(),name:'Sample'+i+'.txt',sha256:randomUUID(),
    text:'🙂 I chose the bus after work. My friends prefer trains. I miss the night bus. Case '+i+'.',
  }));
  const anchor=(doc,start=3,end=doc.text.length)=>({documentId:doc.id,sha256:doc.sha256,start,end,quote:doc.text.slice(start,end)});
  const findings=Array.from({length:12},(_,i)=>({
    title:i===11?'通勤距离与出行时间的差异「路程短却更费时」':'发现'+(i+1),
    evidence:docs.slice(0,12).map(doc=>anchor(doc,3,31)),
    counterEvidence:i===11?[]:docs.slice(1,i===9?6:3).map(doc=>anchor(doc,31)),
  }));
  const run={id:randomUUID(),isolatedCodebook:true,protocol:{assistant,sourceIds:docs.slice(0,14).map(d=>d.id)},report:{findings}};
  const state={project:{id:randomUUID(),revision:1},documents:docs};
  const layer={codes:[],codings:[],suggestions:[]};
  const calls=[],reads=[],threadId=randomUUID();
  const model={answer:p=>p.materials?{message:'模拟结论',citations:[{id:p.materials.sources[0].id}]}:{message:'需要阅读',needsMaterials:true},
    explainWorkflow:async p=>{calls.push(p);return model.answer(p);}};
  const chat=createResearchAssistantChat({domain:{getState:()=>state,getResearchLayer:()=>layer,getDocument:id=>{
    reads.push(id);assert.ok(run.protocol.sourceIds.includes(id));return docs.find(doc=>doc.id===id);
  }},research:{read:()=>run},model,requireResearchAvailable(){}});
  const send=(message,extra={},signal)=>chat({message,threadId,researchRunId:run.id,...extra},undefined,signal);
  return {send,reads,run,docs,state,layer,model,calls,findings,anchor};
}

for(const role of ['qualitative','literature']){
  test(role+' routes explicit comparisons and task-level interpretation without a scope round trip',async()=>{
    const {send,reads,calls,state,run}=setup(role);
    const before=structuredClone({state,run});
    const answer=await send(questions[0]);
    assert.equal(calls.length,1);
    assert.equal(calls[0].materials.sources.length,14);
    assert.equal(reads.length,14);
    assert.match(answer.coverage,/14 份/);
    for(const question of questions.slice(1,3)){
      const reply=await send(question);
      assert.match(reply.message,/模拟结论/);
      assert.match(reply.coverage,/抽样/);
      assert.ok(calls.at(-1).materials.sources.some(s=>s.kind==='counter'));
      assert.ok(calls.at(-1).currentTask.findings.some(f=>f.number===10));
    }
    assert.equal(calls.length,3);
    assert.deepEqual({state,run},before);
  });

  test(role+' separates discussion concepts from selectors and reviews all registered evidence',async()=>{
    const {send,calls,reads}=setup(role);
    const reply=await send(questions[3]);
    assert.deepEqual(calls[0].currentTask.findings.map(f=>f.number),[12]);
    assert.equal(calls[0].materials.sources.length,12);
    assert.match(reply.coverage,/未登记反例/);
    await send(questions[4]);
    assert.deepEqual(calls[1].currentTask.findings.map(f=>f.number),[10]);
    assert.equal(calls[1].materials.sources.length,17);
    assert.equal(calls[1].materials.sources.filter(s=>s.kind==='counter').length,5);
    await send('核对报告「路程短却更费时」的证据');
    assert.equal(calls.at(-1).currentTask.findings[0].number,12);
    const count=reads.length;
    for(const message of ['核对报告第十二项，即标题为《发现2》的证据','核对报告「发现」的证据','核对报告第99项的证据']){
      assert.match((await send(message)).message,/标题|序号/);
    }
    assert.equal(reads.length,count);
  });

  test(role+' four turns carry only transient finding pointers and allow ten history messages',async()=>{
    const {send,calls}=setup(role);
    const history=Array.from({length:10},(_,i)=>({role:i%2?'assistant':'user',text:'模拟历史'+i}));
    let followUp;
    for(const message of questions.slice(5)){
      const answer=await send(message,{history,followUp});
      assert.match(answer.message,/模拟结论/);
      const payload=calls.at(-1);
      assert.equal(payload.history.length,10);
      assert.deepEqual(payload.currentTask.findings.map(f=>f.number),[6]);
      assert.equal(payload.materials.sources.length,14);
      assert.ok(answer.followUp);
      assert.doesNotMatch(JSON.stringify(answer.followUp),/friends|模拟结论|night bus/);
      followUp=answer.followUp;
      history.splice(0,2);
      history.push({role:'user',text:message},{role:'assistant',text:answer.message});
    }
    assert.equal(calls.at(-1).draftOnly,true);
    await assert.rejects(send('继续',{history:[...history,history[0]]}),{code:'INVALID_RESEARCH_ASSISTANT_INPUT'});
  });
}

test('follow-up preserves a named search and declines changed tasks, conversations or source versions',async()=>{
  const {send,run,reads,docs,calls}=setup();
  const {followUp}=await send('查找「friends」，仅限Sample2');
  assert.ok(followUp);
  await send('找反例',{followUp});
  assert.deepEqual(reads,[docs[2].id,docs[2].id]);
  assert.equal(calls[0].materials.sources[0].name,'Sample2.txt');
  const stale=async(extra={})=>assert.match((await send('说简单些',{followUp,...extra})).message,/变化|失效/);
  await stale({threadId:randomUUID()});
  const id=run.id;
  run.id=randomUUID();
  await stale();
  run.id=id;
  docs[2].sha256='changed';
  await stale();
  assert.equal(reads.length,2);
  await send('查找「friends」，仅限Sample3',{followUp});
  assert.equal(reads.at(-1),docs[3].id);
});

test('explicit scope and missing targets never fall back to task-wide evidence',async()=>{
  const {send,reads,model,calls,docs}=setup();
  await send('这段话如何分析？');
  await send('请根据当前研究资料判断，仅限不存在');
  assert.deepEqual(reads,[]);
  model.answer=()=>({message:'方法说明'});
  await send('什么是出行选择理论？');
  assert.equal(calls.at(-1).materials,undefined);
  assert.deepEqual(reads,[]);
  await send('请根据当前研究资料判断是否成立，仅限Sample1');
  assert.deepEqual([...new Set(reads)],[docs[1].id]);
});

test('when the report is absent, use verified official coding before whole reading',async()=>{
  const {send,docs,run,layer,calls,anchor}=setup();
  delete run.report;
  layer.codes=[{id:'a',name:'支持'}];
  layer.codings=[{...anchor(docs[1]),codeId:'a'}];
  layer.suggestions.push({...anchor(docs[0]),status:'pending'});
  await send(questions[2]);
  assert.deepEqual(calls.at(-1).materials.sources.map(s=>s.name),[docs[1].name]);
  layer.codings=[];
  await send(questions[1]);
  assert.equal(calls.at(-1).materials.sources.length,14);
});

test('oversized report review batches evidence, with scoped IDs, no stale anchors and no false claim of coverage',async()=>{
  const {docs,anchor,findings,send,calls}=setup();
  docs[0].text='很长的材料。'.repeat(2300);
  const evidence=Array.from({length:10},(_,i)=>anchor(docs[0],i*1350,(i+1)*1350));
  findings[9].evidence=[...evidence,{...evidence[0],sha256:'stale'}];
  findings[9].counterEvidence=[anchor(docs[0],0,docs[0].text.length)];
  const answer=await send(questions[4]);
  assert.ok(calls.length>1);
  for(const p of calls){
    assert.deepEqual(p.currentTask.findings[0].ids,p.materials.sources.map(s=>s.id));
    assert.ok(Buffer.byteLength(JSON.stringify(p.materials.sources))<=96*1024);
  }
  const sources=calls.flatMap(p=>p.materials.sources);
  assert.equal(sources.filter(s=>s.kind==='support').length,10);
  assert.equal(sources.filter(s=>s.kind==='counter').map(s=>s.text).join(''),docs[0].text);
  assert.match(answer.coverage,/10\/11/);
  assert.match(answer.coverage,/批/);
});

test('only independently verified points survive a second bad citation, with translation bound to the original',async()=>{
  const {send,model,calls,docs}=setup();
  model.answer=()=>({message:'整段不可信',claims:[
    {text:'概念为「自主选择」，还需考虑换乘条件。',citations:[{id:'S1',quote:'I chose the bus',translation:'我选择了公交车'}]},
    {text:'受访者说“没有人理解我”',citations:[{id:'S1'}]},
    {text:'编造的发现',citations:[{id:'S2',quote:'no one'}]},
  ]});
  const result=await send(questions[0]);
  assert.equal(calls.length,2);
  assert.match(calls[1].citationRepair,/正文/);
  assert.match(result.message,/自主选择/);
  assert.match(result.message,/略去/);
  assert.doesNotMatch(result.message,/没有人理解我|编造|整段/);
  assert.equal(result.citations.length,1);
  const [ref]=result.citations;
  assert.equal(ref.translation,'我选择了公交车');
  assert.equal(docs[0].text.slice(ref.start,ref.end),'I chose the bus');
});

test('a bad legacy reply is never laundered through good references and a retry must use the same sources',async()=>{
  const {send,model,calls}=setup();
  model.answer=p=>{
    if(!p.citationRepair)return {message:'夹带的结论',citations:[{id:'R1'},{id:'R99'}]};
    return {message:'可复核的回答',citations:[{id:'R2'}]};
  };
  const repaired=await send(questions[3]);
  assert.equal(calls.length,2);
  assert.deepEqual(calls[0].materials,calls[1].materials);
  assert.match(calls[1].citationRepair,/编号/);
  assert.equal(repaired.message,'可复核的回答');
  model.answer=()=>({message:'夹带的结论',citations:[{id:'R1'},{id:'R99'}]});
  const fallback=await send(questions[3]);
  assert.match(fallback.message,/核实.*编号/);
  assert.doesNotMatch(fallback.message,/夹带/);
  assert.equal(fallback.citations.length,12);
  assert.equal(calls.length,4);
});

test('do not guess duplicate spans, substitute translated quotations or auto-cite a long full document',async()=>{
  const {send,model,docs,calls}=setup();
  docs[0].text='🙂 same phrase. '.repeat(150);
  for(const ref of [{id:'S1',quote:'same phrase'},{id:'S1',quote:'相同的句子'},{id:'S1'}]){
    model.answer=()=>({message:'无效结论',citations:[ref]});
    const result=await send(questions[0]);
    assert.doesNotMatch(result.message,/无效结论/);
    assert.match(result.message,/重试后/);
    assert.equal(calls.at(-1).materials.sources[0].whole,false);
  }
  assert.equal(calls.length,6);
});

test('model adapter accepts claims and retries an invalid JSON response just once',async()=>{
  const {send,model}=setup();
  const requests=[];
  const adapter=createResearchAssistantModel({ai:{complete:async request=>{
    requests.push(request);
    return {text:requests.length===1?'broken':JSON.stringify({claims:[
      {text:'先核对原文。',citations:[{id:'S2',translation:'参考文本'}]},
      {text:'还需区分解释。',citations:[{id:'S1'}]},
    ]})};
  }}});
  model.answer=p=>adapter.explainWorkflow(p,{assistant:'qualitative'});
  const result=await send(questions[0]);
  assert.equal(requests.length,2);
  assert.match(requests[1].system,/translation/);
  assert.match(JSON.parse(requests[1].prompt).citationRepair,/JSON/);
  assert.match(result.message,/先核对原文。〔1〕/);
  assert.equal(result.citations[0].translation,'参考文本');
  assert.equal(result.citations[0].name,'Sample1.txt');
});

test('do not retry transport failures, a revision conflict or cancellation during recovery',async()=>{
  const {send,model,calls,state}=setup();
  model.answer=()=>{throw Object.assign(new Error('offline'),{code:'AI_TIMEOUT'})};
  await assert.rejects(send(questions[3]),{code:'AI_TIMEOUT'});
  assert.equal(calls.length,1);
  const controller=new AbortController();
  model.answer=p=>{if(p.citationRepair)controller.abort();return {message:'无依据'}};
  await assert.rejects(send(questions[3],{},controller.signal),{name:'AbortError'});
  assert.equal(calls.length,3);
  model.answer=()=>{state.project.revision++;return {message:'作废'}};
  await assert.rejects(send(questions[3]),{code:'REVISION_CONFLICT'});
  assert.equal(calls.length,4);
});

test('follow-ups read the original span again, with explicit user scope and new questions taking precedence',async()=>{
  const {send,model,reads,calls,docs,state}=setup();
  const first=await send(questions[0]);
  reads.length=0;
  await send('换种解释',{followUp:first.followUp});
  assert.deepEqual(reads,[docs[0].id]);
  assert.equal(calls.at(-1).materials.sources.length,1);
  const prior=await send(questions[4]);
  model.answer=()=>({message:'普通方法问题'});
  reads.length=0;
  await send('归纳分析应注意什么？',{followUp:prior.followUp});
  assert.deepEqual(reads,[]);
  assert.equal(calls.at(-1).materials,undefined);
  await send('找反例，仅限未纳入文件',{followUp:prior.followUp});
  assert.deepEqual(reads,[]);
  state.project.revision++;
  assert.match((await send('说简单些',{followUp:prior.followUp})).message,/变化/);
  assert.deepEqual(reads,[]);
});

test('a quoted proposition can be attributed to the question, never to the speaker',async()=>{
  const {send,model,calls}=setup();
  const text='“路程短却更费时”这一结论不能推出普遍性。';
  model.answer=()=>({claims:[{text,citations:['R1']}]});
  const answer=await send(questions[3]);
  assert.match(answer.message,/问题用语.*不能推出/);
  assert.equal(calls.length,1);
  for(const invalid of ['受访者说'+text,'“问题里也没有的原话”这一结论不能成立。','原文写道：“路程短却更费时”。']){
    model.answer=()=>({claims:[{text:invalid,citations:['R1']}]});
    const rejected=await send(questions[3]);
    assert.match(rejected.message,/核实.*正文/);
    assert.ok(!rejected.message.includes(invalid));
    assert.match(rejected.message,/支持见〔1、2/);
    assert.match(rejected.coverage,/未登记反例/);
  }
});

test('each evidence prompt gives a single example with a usable ID, including theoretical interpretation and drafts',async()=>{
  const {send,model}=setup();
  const requests=[];
  const adapter=createResearchAssistantModel({ai:{complete:async request=>{
    requests.push(request);
    const example=JSON.parse(request.system.trim().split('\n').at(-1));
    if(example.claims)example.claims[0].text='理论推断仍需核实。';
    else example.message='仅供讨论。';
    return {text:JSON.stringify(example)};
  }}});
  model.answer=p=>adapter.explainWorkflow(p,{assistant:'qualitative'});
  const first=await send(questions[2]);
  assert.match(first.message,/理论推断/);
  assert.equal(first.citations.length,1);
  assert.doesNotMatch(requests[0].system,/needsMaterials|界面导航/);
  const draft=await send(questions[8],{followUp:first.followUp});
  assert.match(draft.message,/草稿.*\n仅供讨论/);
  assert.equal(requests.length,2);
});

test('a missing claim citation triggers a targeted retry and a precise fallback if still missing',async()=>{
  const {send,model,calls}=setup();
  model.answer=()=>({claims:[{text:'只有理论断言',citations:[]}]});
  const answer=await send(questions[2]);
  assert.equal(calls.length,2);
  assert.match(calls[1].citationRepair,/引文/);
  assert.doesNotMatch(answer.message,/只有理论断言/);
  assert.match(answer.message,/标题来自报告/);
  assert.match(answer.message,/反例见/);
  assert.equal(answer.citations.length,23); // Twelve support slots, eleven registered counterexamples.
  for(const match of answer.message.matchAll(/〔([\d、]+)〕/gu)){
    for(const n of match[1].split('、'))assert.ok(answer.citations[Number(n)-1]);
  }
});

test('task-wide analysis distinguishes an inventory from an explicit corpus review',async()=>{
  const {send,model,calls,reads}=setup();
  const original=model.answer;
  model.answer=()=>({message:'文件名清单'});
  await send('所有资料的文件名有哪些？');
  assert.equal(calls[0].materials,undefined);
  assert.equal(reads.length,0);
  model.answer=original;
  await send('在全部纳入资料中比较不同观点');
  assert.equal(calls[1].materials.sources.length,14);
  await send('审查报告第十项研究发现是否出现因果推断问题，有什么证据？');
  assert.deepEqual(calls[2].currentTask.findings.map(f=>f.number),[10]);
  assert.equal(calls[2].materials.sources.length,17);
  assert.equal(calls.length,3);
});

test('long interview comparison uses verified reading excerpts and never treats notes as source quotations',async()=>{
  const {send,model,docs,calls}=setup();
  const inspections=[];
  docs[0].text+='Background context. '.repeat(1450)+'Final different opinion.';
  model.inspectMaterial=async p=>{
    inspections.push(p);
    const quote=p.text?.includes('Final different opinion.')?'Final different opinion.':'I chose the bus after work.';
    return {summary:'summary only',quotes:[quote],counterQuotes:[]};
  };
  model.answer=({materials,citationRepair})=>{
    const end=materials.sources.find(s=>s.text==='Final different opinion.');
    assert.ok(end);
    return citationRepair?{message:'末段有限定。',citations:[end.id]}:
      {message:'不应显示的概括',citations:[{id:end.id,quote:'summary only'}]};
  };
  const result=await send(questions[0]);
  assert.ok(inspections.length>14);
  assert.equal(calls.length,2);
  assert.equal(calls[0].materials.notes.length,14);
  assert.match(result.message,/末段/);
  assert.equal(result.citations[0].end,docs[0].text.length);
});

test('a new named research request supersedes any previous report in the same thread',async()=>{
  const {send,calls}=setup();
  const {followUp}=await send(questions[3]);
  const reply=await send('找反例，仅限Sample1',{followUp});
  assert.match(reply.coverage,/Sample1.txt/);
  assert.deepEqual(calls.at(-1).materials.sources.map(s=>s.name),['Sample1.txt']);
  assert.equal(calls.at(-1).currentTask.findings,undefined);
});

test('an oversized set of independent claims retains whole supported points, never half of a point',async()=>{
  const {send,model,calls}=setup();
  model.answer=()=>({claims:[
    ...Array.from({length:11},(_,i)=>({text:'可查判断'+i,citations:['S'+(i+1)]})),
    {text:'超出限额的双重断言',citations:['S12','S13']},
  ]});
  const result=await send(questions[0]);
  assert.equal(calls.length,2);
  assert.equal(result.citations.length,11);
  assert.match(result.message,/可查判断10/);
  assert.doesNotMatch(result.message,/双重断言/);
  assert.match(result.message,/引文总数/);
});

test('never label an unsuccessful evidence check as a finished draft',async()=>{
  const {send,model}=setup();
  const {followUp}=await send(questions[5]);
  model.answer=()=>({message:'未核实改稿',citations:[]});
  const answer=await send(questions[8],{followUp});
  assert.match(answer.message,/重试后/);
  assert.doesNotMatch(answer.message,/草稿|未核实改稿/);
});
