import test from 'node:test';
import assert from 'node:assert/strict';
import {researchProtocolSchema,createResearchRunSchema} from '../src/server/research-schema.mjs';
import {generateResearchBatch} from '../src/server/incremental-coding.mjs';
import {createResearchAssistantModel} from '../src/server/research-assistants/runner.mjs';

const base={assistant:'qualitative',studyMode:'global',method:'content-analysis',question:'如何理解工作压力？',sourceIds:['a'],analysisUnit:'意义单元'};
const theoryFramework='只把任务量和时间压力计入工作要求。';
const deductive={...base,approach:'deductive',theoryFramework};
const inductive={...base,approach:'inductive'};
test('仅新建演绎任务需要有效框架，历史任务仍能读取',()=>{
  const valid=protocol=>createResearchRunSchema.safeParse({title:'合成访谈',protocol}).success;
  assert.ok(valid(deductive)&&valid(inductive));
  for(const protocol of [{...inductive,theoryFramework},{...deductive,theoryFramework:' '},{...deductive,theoryFramework:'甲'.repeat(4001)}])assert.equal(valid(protocol),false);
  for(const approach of ['hybrid','deductive']){
    const old={...base,approach};
    assert.equal(valid(old),false);
    assert.deepEqual(researchProtocolSchema.parse(old),old);
  }
});
test('连续处理演绎、归纳和修复请求，框架不进入独立阅读或归纳',async()=>{
  const payload={windows:[{windowId:'1',text:'最近工作量很大。'}],responseRules:[]};
  const requests=[];
  const adapter={inspectMaterial:async input=>{assert.ok(!JSON.stringify(input).includes(theoryFramework));return {quotes:[],summary:'概述'};},
    generateBatch:async input=>{requests.push(input);return [];}};
  for(const protocol of [{...deductive,studyMode:'incremental'},inductive]){
    for(const input of [payload,{...payload,repair:true}])await generateResearchBatch(adapter,{protocol},input,{});
  }
  assert.deepEqual(requests.map(r=>r.theoryFramework),[theoryFramework,theoryFramework,undefined,undefined]);
  assert.ok(!JSON.stringify(payload).includes(theoryFramework));
});
test('模型请求只在演绎码本、试编、正式编码中携带理论参考',async()=>{
  const calls=[];
  const model=createResearchAssistantModel({ai:{complete:async request=>{
    calls.push(request);
    return {text:request.codebookSynthesis?'{"items":[{"key":"a"}],"gaps":[]}':'[]'};
  }}});
  for(const protocol of [deductive,inductive]){
    await model.generateCodebook(protocol,{});
    await model.generateBatch({...protocol,mode:'pilot',windows:[]},{});
    await model.generateBatch({...protocol,windows:[]},{});
  }
  assert.deepEqual(calls.map(c=>c.prompt.includes(theoryFramework)),[true,true,true,false,false,false]);
  assert.match(calls[2].system,/正式编码只用批准的码本/);
  assert.ok(calls.slice(3).every(c=>!c.system.includes('theoryFramework')));
});
