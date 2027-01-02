import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createResearchAssistantChat} from '../src/server/research-assistants/chat.mjs';

function fixture(assistant='qualitative'){
  const document=(name,text)=>({id:randomUUID(),name,text,sha256:randomUUID()});
  const first=document('访谈甲.txt','🙂座位不够。\r\n后来座位够了。');
  const second=document('访谈乙.txt','我也提到了座位。');
  const excluded=document('访谈丙.txt','后来也有座位。');
  const state={project:{id:randomUUID(),revision:1},documents:[first,second,excluded]};
  const run={id:randomUUID(),isolatedCodebook:true,protocol:{assistant,sourceIds:[first.id,second.id]}};
  const layer={codes:[],codings:[],suggestions:[]};
  const reads=[],calls=[];
  const model={answer:({materials})=>{
    const [source]=materials?.sources??[];
    return source?{message:'已核对',citations:[{id:source.id,quote:source.text}]}:{message:'请说明问题'};
  },explainWorkflow:async payload=>{calls.push(payload);return model.answer(payload);}};
  const chat=createResearchAssistantChat({
    domain:{getState:()=>state,getResearchLayer:()=>layer,getDocument:id=>{
      reads.push(id);
      return state.documents.find(doc=>doc.id===id);
    }},
    research:{read:()=>run},model,requireResearchAvailable(){},
  });
  return {first,second,excluded,run,state,layer,model,reads,calls,send:message=>chat({researchRunId:run.id,message})};
}

function anchor(doc,quote){
  const start=doc.text.indexOf(quote);
  assert.notEqual(start,-1);
  return {documentId:doc.id,sha256:doc.sha256,start,end:start+quote.length,quote};
}

for(const assistant of ['qualitative','literature']){
  test(assistant+' resolves explicit document scopes before reading or calling a model',async()=>{
    const {first,reads,calls,send}=fixture(assistant);
    for(const question of ['请查找“座位”，仅限访谈甲','请查找「座位」，只在访谈甲里','只查访谈甲里的「座位」','只查访谈甲的“座位”',
      '在「访谈甲」里查找“座位”','仅限《访谈甲.txt》，查找「座位」','检索：座位，仅限访谈甲']){
      const result=await send(question);
      assert.deepEqual(reads.splice(0),[first.id],question);
      assert.deepEqual(result.citations.map(c=>c.quote),['座位','座位'],question);
    }
    assert.equal(calls.length,0);
    await send('查找「座位」并解释，仅限访谈甲');
    assert.deepEqual(reads,[first.id]);
    assert.deepEqual(calls[0].currentTask.sources.map(s=>s.name),[first.name]);
  });

  test(assistant+' fails closed on unavailable, conflicting or ambiguous document scopes',async()=>{
    const {reads,calls,excluded,send}=fixture(assistant);
    for(const question of ['请查找“座位”，仅限访谈丙','只查访谈丙里的「座位」','查找「座位」，仅限不存在',
      '查找「座位」，仅限访谈甲和访谈丙','在访谈乙中查找「座位」，仅限访谈甲','请查找「座位」，仅限']){
      assert.match((await send(question)).message,/指定|核对|范围/,question);
    }
    excluded.name='访谈甲.pdf';
    assert.match((await send('查找「座位」，仅限访谈甲')).message,/指定|核对/);
    assert.deepEqual(reads,[]);
    assert.equal(calls.length,0);
    await send('查找「座位」，仅限访谈甲.txt');
    assert.equal(reads.length,1);
  });

  test(assistant+' reviews the named finding before sampling a report',async()=>{
    const {run,first,second,send,calls}=fixture(assistant);
    run.report={findings:Array.from({length:12},(_,i)=>({title:'论点'+(i+1),evidence:[anchor(first,'座位不够')],
      counterEvidence:[anchor(second,'我也提到')]}))};
    for(const [target,n] of [['第 7 项研究发现',7],['第七项',7],['第十二条发现',12],['论点12',12],['「论点12」',12],['《论点12》',12]]){
      const result=await send('请核对报告中'+target+'的证据');
      const {currentTask,materials}=calls.at(-1);
      assert.deepEqual(currentTask.findings.map(f=>f.title),['论点'+n],target);
      assert.deepEqual(currentTask.reportFindings,['论点'+n]);
      assert.deepEqual(materials.sources.map(s=>s.kind),['support','counter']);
      assert.match(result.coverage,new RegExp('第'+n+'项'));
    }
    await send('核对报告中的证据');
    assert.equal(calls.at(-1).currentTask.findings.length,6);
  });

  test(assistant+' keeps independent, same-document and same-paragraph searches distinct',async()=>{
    const {first,second,calls,send}=fixture(assistant);
    assert.equal((await send('查找「座位」和「后来」')).citations.length,4);
    const doc=await send('哪些资料同时提到「座位」和「后来」？');
    assert.deepEqual(doc.citations.map(c=>c.documentId),[first.id,first.id,first.id]);
    assert.match(doc.message,/访谈甲/);
    assert.doesNotMatch(doc.message,/访谈乙/);
    const para=await send('同一段落中同时出现“座位”和“后来”的有哪些？');
    assert.deepEqual(para.citations.map(c=>c.start),[first.text.lastIndexOf('座位'),first.text.indexOf('后来')]);
    assert.match(para.coverage,/段/);
    for(const hit of para.citations)assert.equal(first.text.slice(hit.start,hit.end),hit.quote);
    const empty=await send('哪些资料同时提到「不够」和「我也」？');
    assert.match(empty.message,/没有.*同时/);
    assert.equal(empty.citations,undefined);
    assert.equal(calls.length,0);
    const answer=await send('请解释同一段中同时提到「座位」与「后来」的内容');
    assert.equal(answer.hits.length,2);
    assert.deepEqual(calls[0].materials.sources.map(s=>s.text),['后来座位够了。']);
    assert.ok(!JSON.stringify(calls[0].materials.sources).includes(second.text));
  });

  test(assistant+' blocks fabricated prose quotations even with a valid selection citation',async()=>{
    const {first,state,model,send,calls}=fixture(assistant);
    first.text='采访者：大家都支持延时开放，对吧？';
    state.selection=anchor(first,first.text);
    const output=message=>({message,citations:[{id:'S1'}]});
    model.answer=()=>output('提问者“大家都支持，对吧”是引导性提问。');
    const rejected=await send('这段如何编码？');
    assert.doesNotMatch(rejected.message,/大家都支持，对吧/);
    assert.equal(rejected.citations[0].quote,first.text);
    assert.equal(calls.length,2);
    model.answer=({selectionCitationRepair})=>output(selectionCitationRepair?
      '原话“大家都支持延时开放，对吧？”有引导性。建议编码为「访谈者引导」。':'原话「大家都支持，对吧」。');
    assert.match((await send('这段如何编码？')).message,/建议编码/);
  });
}

test('explicit invalid finding requests never fall back to an overview',async()=>{
  const {first,run,calls,reads,send}=fixture();
  run.report={findings:['论点1','同名','同名'].map(title=>({title,evidence:[anchor(first,'座位不够')]}))};
  for(const target of ['第0项','第4项','第1至3项','第五十项','「同名」','「不存在」','第2项「论点1」','论点12']){
    const result=await send('核对报告中'+target+'的证据');
    assert.match(result.message,/标题|序号|第.*项|指定/,target);
  }
  assert.match((await send('核对报告证据，论点12')).message,/标题/);
  assert.match((await send('核对报告《访谈甲》的证据')).message,/限定资料/);
  assert.equal(calls.length,0);
  assert.deepEqual(reads,[]);
  await send('核对报告第3项的证据');
  assert.equal(calls[0].currentTask.findings[0].title,'同名');
});

test('scope grammar keeps literal commands and title punctuation intact',async()=>{
  const {first,second,reads,calls,send}=fixture();
  first.name='阅读与写作(1).markdown';
  first.text='范围：甲。仅限访谈丙。阅读与写作(1)。';
  for(const question of ['仅在阅读与写作(1)查找「仅限访谈丙」','查找「范围：甲」（仅限阅读与写作(1)）',
    '查找「阅读与写作(1)」， 只在“阅读与写作(1)”里','在《阅读与写作(1)》里查找「范围：甲」','查找报告《阅读与写作(1)》中的「范围：甲」']){
    const result=await send(question);
    assert.deepEqual(reads.splice(0),[first.id],question);
    assert.equal(result.citations.length,1,question);
  }
  await send('在《阅读与写作(1)》和《访谈乙》中查找「座位」');
  assert.deepEqual(reads,[first.id,second.id]);
  assert.equal(calls.length,0);
});

test('report numbers remain scoped and never substitute a neighboring finding for stale evidence',async()=>{
  const {first,second,run,send,reads,calls}=fixture();
  run.report={findings:Array.from({length:12},(_,i)=>({title:'发现'+(i+1),
    evidence:[anchor(first,'座位不够')],counterEvidence:[anchor(second,'我也提到')]}))};
  await send('请核对第七项发现的证据，仅限访谈乙');
  assert.deepEqual(reads,[second.id]);
  assert.deepEqual(calls[0].currentTask.findings.map(f=>f.number),[7]);
  assert.equal(calls[0].materials.sources[0].kind,'counter');
  await send('核对报告第七项和第12项的证据');
  assert.deepEqual(calls[1].currentTask.findings.map(f=>f.number),[7,12]);
  run.report.findings[6].evidence[0].sha256='old';
  assert.match((await send('核对报告第7项的证据，仅限访谈甲')).message,/原文/);
  assert.equal(calls.length,2);
});

test('intersection filters before the result limit and never crosses line or literature boundaries',async()=>{
  const {first,second,send,calls}=fixture('literature');
  first.text='座位'.repeat(1001)+'\r另起一段后来。🙂\u2028后来座位\u2029座位\n参考文献\n[1] 后来座位';
  second.text='座位'.repeat(1001);
  const result=await send('找出同一段中包含「座位」与「后来」的原文');
  assert.equal(result.citations.length,2);
  assert.equal(result.citations[1].start,first.text.indexOf('后来座位'));
  assert.match((await send('哪些资料同时提到「座位」和「后来」')).message,/缩小/);
  first.text='座位\n参考文献\n[1] 后来座位';
  assert.match((await send('哪些资料同时提到「座位」和「后来」')).message,/没有.*同时/);
  assert.match((await send('哪些资料同时提到座位和后来？')).message,/引号|原词/);
  assert.equal(calls.length,0);
});

test('a fabricated quote is rejected across search, report and confirmed coding answers',async()=>{
  const {run,layer,send,model,first}=fixture();
  const evidence=anchor(first,'座位不够');
  run.report={findings:[{title:'座位不足',evidence:[evidence]}]};
  layer.codes=[{id:'code',name:'空间需求'}];
  layer.codings=[{...evidence,codeId:'code'}];
  model.answer=({materials})=>materials?{
    message:'受访者说「后来座位够了」',citations:[{id:materials.sources[0].id,quote:evidence.quote}]
  }:{message:'需要核对',evidenceCodeIds:['code']};
  for(const question of ['解释查找「座位」的结果','核对报告第1项证据','比较码本的重叠']){
    const reply=await send(question);
    assert.doesNotMatch(reply.message,/受访者说/);
    assert.match(reply.message,/核实|核对/);
  }
});

test('prose quotes must come from one verified citation, not stitched fragments or history',async()=>{
  const {first,model,send}=fixture();
  first.text='大家都支持延时开放，对吧？';
  const citations=[{id:'S1',quote:'大家都支持'},{id:'S1',quote:'，对吧？'}];
  for(const text of ['“大家都支持，对吧？”','「大家都支持……，对吧？」','『大家都支持延时开放』',
    '‘支持延时’','"大家都支持对吧"',"'大家都支持对吧'"]){
    model.answer=()=>({message:'提问者说'+text,citations});
    assert.match((await send('查找「支持」并分析')).message,/未能核实/);
  }
  model.answer=()=>({message:'提问者说“大家都支持”。概括为「预设立场」。',citations});
  assert.match((await send('查找「支持」并分析')).message,/预设立场/);
});
