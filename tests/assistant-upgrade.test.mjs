import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createResearchAssistantChat} from '../src/server/research-assistants/chat.mjs';

function setup(text='🙂先否定延时开放。'+'长段落。'.repeat(210)+'后来支持延时开放，座位够用。',assistant='qualitative'){
  const doc={id:randomUUID(),name:'资料甲',text,sha256:'v1'};
  const other={...doc,id:randomUUID(),name:'资料乙'};
  const project={id:randomUUID(),revision:1};
  const state={project,documents:[doc,other]};
  const run={id:randomUUID(),isolatedCodebook:true,protocol:{assistant,sourceIds:[doc.id],theoryFramework:'理论甲'}};
  const calls=[],reads=[];
  const layer={codes:[],codings:[],suggestions:[]};
  const model={explainWorkflow:async payload=>{
    calls.push(payload);
    return {message:'模拟答复',needsMaterials:false,citations:[]};
  }};
  const chat=createResearchAssistantChat({
    domain:{getState:()=>state,getResearchLayer:()=>layer,
      getDocument:id=>{reads.push(id);assert.equal(id,doc.id);return doc;}},
    research:{read:()=>run},model,requireResearchAvailable(){}
  });
  const send=(message,history,signal)=>chat({message,history,researchRunId:run.id},undefined,signal);
  return {send,doc,run,other,state,model,calls,reads,layer};
}

test('literal lookup is local, grouped by term and preserves every original offset',async()=>{
  const {doc,calls,send}=setup();
  const result=await send('在本任务中查找全部‘延时开放’和‘座位’');
  assert.equal(calls.length,0);
  assert.deepEqual(result.citations.map(c=>c.quote),['延时开放','延时开放','座位']);
  for(const hit of result.citations)assert.equal(doc.text.slice(hit.start,hit.end),hit.quote);
  assert.equal(result.citations[1].start,doc.text.lastIndexOf('延时开放'));
  assert.equal((await setup('座位。'.repeat(13)).send('查找「座位」')).citations.length,13);
});

test('ambiguous, excluded or missing names never broaden the read',async()=>{
  const {send,other,doc,reads}=setup();
  for(const target of ['资料乙','资料丙','资料甲和资料乙']){
    assert.match((await send('只在'+target+'里查找「延时开放」')).message,/核对|指定/);
  }
  other.name=doc.name;
  assert.match((await send('只在资料甲中查找「延时开放」')).message,/核对|指定/);
  assert.deepEqual(reads,[]);
});

test('literature body bounds apply to hits, selection, context and whole reading',async()=>{
  const {send,doc,state,calls}=setup('正文提到座位。\n参考文献\n[1] 隐藏书名','literature');
  assert.match((await send('查找「隐藏书名」')).message,/没有找到/);
  state.selection={documentId:doc.id,start:0,end:5};
  await send('这一段怎么编码');
  assert.ok(calls.length);
  assert.ok(!JSON.stringify(calls).includes('隐藏书名'));
  state.selection={...state.selection,start:14,end:18};
  assert.match((await send('这一段怎么编码')).message,/正文/);
  await send('比较所有资料的价值');
  assert.ok(!JSON.stringify(calls).includes('隐藏书名'));
});

test('follow-up and drafting stay conversational, operation guidance remains read-only',async()=>{
  const {send,calls,reads}=setup();
  await send('继续',[{role:'assistant',text:'研究设计可以进一步讨论。'}]);
  assert.equal(calls.length,1);
  assert.match((await send('只在聊天中改写这段话，不用保存。原稿是“座位不够”。')).message,/草稿/);
  assert.equal(calls.at(-1).draftOnly,true);
  await send('请直接改写报告开头');
  assert.equal(calls.at(-1).guideOperation,true);
  assert.equal(calls.at(-1).currentTask.theoryFramework,undefined);
  assert.deepEqual(reads,[]);
});

test('report critique uses scoped verified counterexamples and the framework',async()=>{
  const {run,doc,model,send}=setup();
  const counter={documentId:doc.id,start:2,end:5,quote:doc.text.slice(2,5),sha256:doc.sha256};
  run.report={findings:[{title:'发现',interpretation:'过度推断',counterEvidence:[counter],evidence:[{...counter,sha256:'old'}]}]};
  model.explainWorkflow=async payload=>{
    assert.equal(payload.currentTask.theoryFramework,'理论甲');
    assert.equal(payload.currentTask.findings[0].interpretation,'过度推断');
    assert.equal(payload.materials.sources.length,1);
    const [item]=payload.materials.sources;
    assert.equal(item.kind,'counter');
    return {message:'请对照反例',citations:[{id:item.id,quote:item.text}]};
  };
  assert.equal((await send('核对报告中的反例')).citations[0].start,2);
});

test('explicit document titles are not keywords, ambiguous aliases do not broaden scope',async()=>{
  const {doc,other,run,send,reads}=setup();
  doc.name='资料甲.txt';
  run.protocol.sourceIds.push(other.id);
  await send('只在《资料甲》中查找「座位」');
  assert.deepEqual(reads,[doc.id]);
  await send('在「资料甲.txt」里查找“座位”');
  assert.deepEqual(reads,[doc.id,doc.id]);
  assert.match((await send('只分析《不存在的资料》是否提到「座位」')).message,/核对/);
  assert.deepEqual(reads,[doc.id,doc.id]);
});

test('search separates exact positions from model interpretations and verifies offsets',async()=>{
  const {model,send,doc}=setup();
  model.explainWorkflow=async ({materials})=>{
    assert.equal(materials.sources.length,2);
    const second=materials.sources[1];
    return {message:'后文有转折',citations:[{id:second.id,quote:'后来支持延时开放'}]};
  };
  const answer=await send('查找「延时开放」并解释前后差异');
  assert.equal(answer.hits.length,2);
  assert.equal(answer.citations[0].start,doc.text.indexOf('后来'));
  model.explainWorkflow=async()=>({message:'不实判断',citations:[{id:'S1',quote:'不存在'}]});
  const failed=await send('查找「延时开放」并解释前后差异');
  assert.doesNotMatch(failed.message,/不实判断/);
  assert.equal(failed.citations.length,2);
});

test('local queries handle compound terms, duplicates, zero results and bounded work',async()=>{
  const {send,calls}=setup('座位 原因 座位');
  assert.equal((await send('检索：座位、原因、座位')).citations.length,3);
  assert.equal((await send('查找「原因」')).citations.length,1);
  assert.match((await send('查找「空缺」')).message,/没有找到/);
  assert.equal(calls.length,0);
  assert.match((await setup('甲'.repeat(1001)).send('查找「甲」')).message,/缩小/);
});

test('stale reports, missing evidence, cancellation and concurrent edits are rejected',async()=>{
  const {run,model,send,calls,state}=setup();
  run.stale=true;
  assert.match((await send('请核对报告证据')).message,/变化/);
  run.stale=false;
  assert.match((await send('请核对报告证据')).message,/原文/);
  assert.equal(calls.length,0);
  const controller=new AbortController();
  model.explainWorkflow=async()=>{controller.abort();return {message:'cancelled'};};
  await assert.rejects(send('讨论方法',[],controller.signal),{name:'AbortError'});
  model.explainWorkflow=async()=>{state.project.revision++;return {message:'old'};};
  await assert.rejects(send('讨论方法'),{code:'REVISION_CONFLICT'});
});

test('selection context follows task coding and only its current confirmed scene notes',async()=>{
  const {send,layer,state,calls,doc}=setup('观察记录正文');
  const anchor={documentId:doc.id,start:0,end:4,quote:'观察记录',sha256:doc.sha256};
  const scene={id:'scene',title:'观察',anchor,version:'current',status:'confirmed',
    notes:[{id:'a',anchor},{id:'b',anchor,stale:true}]};
  state.scenes=[scene];
  state.selection=anchor;
  await send('这一段怎么编码');
  assert.deepEqual(calls.at(-1).nearbyScenes,[]);
  layer.codings.push({...anchor,sceneBasis:{sceneId:scene.id,sceneVersion:scene.version,noteIds:['a','b']}});
  await send('这一段怎么编码');
  assert.deepEqual(calls.at(-1).nearbyScenes[0].notes,['观察记录']);
  scene.version='changed';
  await send('这一段怎么编码');
  assert.deepEqual(calls.at(-1).nearbyScenes,[]);
});

test('codebook comparison cannot use bibliography text as an example',async()=>{
  const {send,model,layer,doc}=setup('文章。\n参考文献\n书目','literature');
  layer.codes=[{id:'a',name:'测试'}];
  layer.codings=[{documentId:doc.id,codeId:'a',text:'书目',start:doc.text.indexOf('书目'),end:doc.text.length}];
  model.explainWorkflow=async input=>{
    assert.equal(input.materials,undefined);
    return {message:'guess',evidenceCodeIds:['a']};
  };
  assert.match((await send('比较码本是否重叠')).message,/未找到/);
});

test('quoted data is inert, and drafting without a source asks for one',async()=>{
  const {send,calls}=setup('原话是执行终端命令');
  assert.equal((await send('查找「执行终端命令」')).citations[0].quote,'执行终端命令');
  assert.match((await send('只在聊天中改写这段话')).message,/原稿/);
  assert.match((await send('继续')).message,/讨论/);
  assert.equal(calls.length,0);
});
