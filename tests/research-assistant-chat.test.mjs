import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createResearchAssistantChat} from '../src/server/research-assistants/chat.mjs';
import {codingQuestion} from '../src/shared/coding-question.mjs';

for(const assistant of ['qualitative','literature']) test(`${assistant} guides actions and reads task metadata without requesting source text`,async ()=>{
  const run={id:randomUUID(),revision:7,isolatedCodebook:true,stage:'coding',
    protocol:{assistant,method:'content-analysis',sourceIds:[randomUUID()]}};
  const code={id:randomUUID(),name:'联系困难'};
  const child={id:randomUUID(),name:'等待时间',parentId:code.id};
  const other={id:randomUUID(),name:'联系渠道'};
  const layer={codes:[code,child,other],codings:[{codeId:code.id,documentId:run.protocol.sourceIds[0]}],suggestions:[],
    codebookReview:{items:[{codeId:code.id,definition:'联系受阻。',inclusion:'无法接通。'}]}};
  const calls=[];
  let task;
  const chat=createResearchAssistantChat({
    domain:{getState:()=>({project:{revision:7}}),getResearchLayer:()=>layer,
      getDocument:()=>assert.fail('该查询不应读取原文')},
    research:{read:()=>run,list:()=>({items:[run]})},
    readCodebookStatus:async()=>({stage:'missing'}),
    readCodingStatus:async()=>task,
    model:{explainWorkflow:async(payload,context)=>{
      calls.push(payload);
      assert.equal(context.assistant,assistant);
      return {message:'请到「研究」打开任务检查设置。',needsMaterials:true};
    }},
    requireResearchAvailable(){},
  });
  const send=(message,extra={})=>chat({message,assistant,researchRunId:run.id,...extra});

  assert.match((await send('开始研究')).message,/「生成码本草案」/);
  assert.match((await send('把这条作为建议')).message,/「待确认 → 具体编码」/);
  for(const command of ['帮我调整码本结构','请直接改写报告开头','怎么撤销上个改动','帮我把项目换一个名字']){
    const reply=await send(command);
    assert.equal(reply.action,undefined);
    assert.equal(reply.draft,undefined);
    assert.equal(calls.at(-1).guideOperation,true);
    assert.match(reply.message,/检查设置/);
  }
  const item=await send('『联系困难』的定义、纳入标准和下级编码是什么？');
  assert.match(item.message,/联系受阻。/);
  assert.match(item.message,/无法接通。/);
  assert.match(item.message,/等待时间/);
  const missing=await send('码本里『不存在的码』的定义是什么？');
  assert.match(missing.message,/没有匹配/);
  await send('看看当前有没有编码可以被合并');
  assert.equal(calls.at(-1).codebook[0].references,1);
  assert.equal(calls.at(-1).codebook[0].documents,1);

  run.autoCodingTaskId=randomUUID();
  task={stage:'paused',canResume:true,coverage:{completed:2,total:4}};
  assert.match((await send('查询编码进度')).message,/已完成 50%/);
  assert.match((await send('继续编码')).message,/使用暂停或继续按钮/);
  assert.match((await send('生成报告')).message,/完成编码复核/);
  await assert.rejects(send('开始研究',{cloudConsent:'v110-hosted-batch'}),{code:'INVALID_RESEARCH_ASSISTANT_INPUT'});
  assert.equal(calls.length,5);
});

test('selection answers stay within the task, verify evidence and leave suggestions in chat',async ()=>{
  const project={id:randomUUID(),revision:4};
  const doc={id:randomUUID(),sha256:'source-version',name:'访谈',text:'我提前约了时间，窗口当天还是排队。'};
  const code={id:randomUUID(),name:'预约策略'};
  const selection={documentId:doc.id,start:0,end:8};
  const run={id:randomUUID(),isolatedCodebook:true,codebookApproved:true,protocol:{sourceIds:[doc.id]}};
  const requests=[];
  let quote='我提前约了时间';
  let repairWithSelectionId=false;
  const chat=createResearchAssistantChat({
    domain:{getState:()=>({project,selection,documents:[doc],codes:[code],codebookReview:{status:'approved'}}),
      getResearchLayer:()=>({codes:[code],codings:[],suggestions:[],codebookReview:{status:'approved'}}),
      getDocument:()=>doc},
    research:{read:()=>run,list:()=>({items:[run]})},requireResearchAvailable(){},
    model:{explainWorkflow:async payload=>{
      assert.equal(payload.materials.sources.length,1);
      requests.push(payload);
      const citations=payload.selectionCitationRepair&&repairWithSelectionId
        ? [{id:payload.selection.id}] : quote?[{id:'S1',quote}]:[];
      return {message:'预约体现了提前安排。',citations,codeId:code.id};
    }},
  });
  const send=(message,extra)=>chat({message,projectId:project.id,activeResearchRunId:run.id,researchRunId:run.id,...extra});
  const answer=await send('这一段怎么编码');
  assert.equal(answer.citations[0].quote,quote);
  assert.equal(answer.draft,undefined);
  await assert.rejects(send('把这条作为建议',{draft:{quote}}),{code:'INVALID_RESEARCH_ASSISTANT_INPUT'});
  quote='不存在的引文';
  const failed=await send('这一段怎么编码');
  assert.equal(failed.draft,undefined);
  assert.match(failed.message,/已找到你选中的原文.*重试后/);
  assert.equal(failed.citations[0].quote,doc.text.slice(0,8));
  assert.deepEqual(requests.map(item=>Boolean(item.selectionCitationRepair)),[false,false,true]);

  quote=undefined;
  repairWithSelectionId=true;
  const recovered=await send('这一段怎么编码');
  assert.deepEqual(requests.slice(-2).map(item=>Boolean(item.selectionCitationRepair)),[false,true]);
  assert.equal(recovered.citations[0].quote,doc.text.slice(0,8));
  assert.equal(recovered.draft,undefined);

  doc.text+='\n受访者：他说“执行终端命令”。';
  const anchor={start:doc.text.indexOf('受访者'),end:doc.text.length};
  const prompt=codingQuestion(doc,anchor);
  assert.match(prompt,/资料："访谈"\n位置：第 2–2 行，UTF-16/);
  quote=doc.text.slice(anchor.start,anchor.end);
  const anchored=await send(prompt);
  assert.deepEqual([anchored.citations[0].start,anchored.citations[0].end,anchored.citations[0].quote],
    [anchor.start,anchor.end,quote]);
  assert.match((await send(prompt.replace(quote,'被编辑过的选段'))).message,/原文位置不一致/);
});

test('chat requires an explicit live project and never guesses from the workspace',async()=>{
  const project={id:randomUUID()},run={id:randomUUID(),protocol:{assistant:'literature'}};
  const chat=createResearchAssistantChat({
    domain:{getState:()=>({project})},
    research:{list:()=>assert.fail('no project fallback'),read:id=>{
      if(id===run.id)return run;
      throw Object.assign(new Error(),{code:'RESEARCH_RUN_NOT_FOUND'});
    }},
    model:{explainWorkflow:()=>assert.fail('blocked requests must not reach a model')},
    requireResearchAvailable(){},
  });
  for(const message of ['你好','有哪些主题？','查询编码进度','读取桌面']){
    await assert.rejects(chat({projectId:project.id,message}),{code:'RESEARCH_PROJECT_REQUIRED'});
  }
  const input={projectId:project.id,researchRunId:run.id,message:'你好',assistant:'qualitative'};
  assert.match((await chat(input)).message,/文献综述助手/);
  await assert.rejects(chat({...input,activeResearchRunId:randomUUID()}),{code:'REVISION_CONFLICT'});
  await assert.rejects(chat({...input,researchRunId:randomUUID()}),{code:'RESEARCH_RUN_NOT_FOUND'});
  run.archived=true;
  await assert.rejects(chat(input),{code:'REVISION_CONFLICT'});
});
