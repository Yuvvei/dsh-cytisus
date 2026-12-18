import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {parseDocument} from '../src/server/imports.mjs';
import {createDomain,PROJECT_IMPORT_LIMIT} from '../src/server/domain.mjs';
import {createStore} from '../src/server/store.mjs';

test('合法 5 MB base64 上传在正文边界内导入，禁止正则爆栈和非规范填充',async()=>{
  const text='a'.repeat(5_000_000);
  const parsed=await parseDocument({name:'large.txt',base64:Buffer.from(text).toString('base64')},{dataDir:tmpdir()});
  assert.equal(parsed.length,5_000_000);assert.equal(parsed.text,text);
  for(const base64 of ['AA=A','====','A===','Zh==','YWJj\n','YQ=']) await assert.rejects(parseDocument({name:'bad.txt',base64},{dataDir:tmpdir()}),{code:'INVALID_BASE64'});
});

test('撤销一个批次后，后续新操作和再次撤销保留已有编码及其原文',async(t)=>{
  const dataDir=mkdtempSync(join(tmpdir(),'cytisus-review-'));const d=createDomain({dataDir});
  t.after(()=>{d.close();rmSync(dataDir,{recursive:true,force:true});});
  const ui={channel:'ui',actor:'审查测试'},ai={channel:'agent',actor:'审查 AI'};
  const doc=(await d.dispatch('import_document',{name:'资料.txt',text:'甲😀乙丙'},ui)).result;
  const code=(await d.dispatch('create_code',{name:'主题'},ui)).result;
  const one=(await d.dispatch('apply_coding',{documentId:doc.id,codeId:code.id,start:1,end:3,quote:'😀'},ui)).result;
  const suggestion=(await d.dispatch('propose_coding',{documentId:doc.id,codeId:code.id,start:3,end:4,quote:'乙'},ai)).result;
  await d.dispatch('accept_suggestions',{ids:[suggestion.id]},ui);
  await d.dispatch('undo',{},ui);
  assert.deepEqual(d.getState().codings.map(x=>x.id),[one.id]);
  await d.dispatch('update_code',{id:code.id,name:'新主题'},ai);
  await d.dispatch('undo',{},ui);
  assert.equal(d.getState().codes[0].name,'主题');assert.deepEqual(d.getState().codings.map(x=>x.text),['😀']);
  assert.match(d.getAudit().items.find(entry=>entry.action==='update_code').summary,/新主题.*名称/);
});

test('纠正建议原子写入人工判断，拒绝已处理建议时不留下新引用',async(t)=>{
  const dataDir=mkdtempSync(join(tmpdir(),'cytisus-correct-'));const d=createDomain({dataDir});
  t.after(()=>{d.close();rmSync(dataDir,{recursive:true,force:true});});
  const ui={channel:'ui',actor:'审核测试'},agent={channel:'agent',actor:'建议测试'};
  const act=async(action,payload,context=ui)=>(await d.dispatch(action,payload,context)).result;
  const doc=await act('import_document',{name:'合成访谈.txt',text:'小林：不离开食堂。'});
  const code=await act('create_code',{name:'用餐选择'});
  const other=await act('create_code',{name:'留在食堂'});
  const suggestion=await act('propose_coding',{documentId:doc.id,codeId:code.id,start:3,end:5,quote:'不离',rationale:'候选归类'},agent);
  const payload={documentId:doc.id,codeId:other.id,start:3,end:9,quote:'不离开食堂。',memo:'修正理由：保留否定和地点。'};
  const correction={actions:[{action:'apply_coding',payload},{action:'reject_suggestion',payload:{id:suggestion.id}}]};
  await act('reject_suggestion',{id:suggestion.id});
  await assert.rejects(act('transaction',correction),{code:'SUGGESTION_ALREADY_REVIEWED'});
  assert.equal(d.getState().codings.length,0);
  await act('undo',{});
  await act('transaction',correction);
  const project=d.exportProject();
  assert.equal(project.suggestions[0].status,'rejected');
  assert.equal(project.suggestions[0].rationale,'候选归类');
  assert.equal(project.codings[0].text,'不离开食堂。');
  assert.equal(project.codings[0].origin,'manual');
  assert.match(project.audit.at(-1).summary,/保存人工编码并拒绝原建议/);
  await act('undo',{});
  assert.equal(d.getState().suggestions[0].status,'pending');
  assert.equal(d.getState().codings.length,0);
});

test('便携备份预算拒绝累计正文超限，保留状态、请求重试和完整导出恢复',async(t)=>{
  const dataDir=mkdtempSync(join(tmpdir(),'cytisus-budget-'));
  const destinationDir=mkdtempSync(join(tmpdir(),'cytisus-budget-restore-'));
  // v3 budgets include retained original bytes as base64 in addition to extracted text.
  const budget=16384;
  const d=createDomain({dataDir,testPortableBudgetBytes:budget});
  const restored=createDomain({dataDir:destinationDir});
  t.after(()=>{d.close();restored.close();rmSync(dataDir,{recursive:true,force:true});rmSync(destinationDir,{recursive:true,force:true});});
  const ui={channel:'ui',actor:'预算回归'};
  const first=(await d.dispatch('import_document',{name:'第一份.txt',text:'甲'.repeat(1500)},ui)).result;
  const before=d.getState();
  const auditBefore=d.exportProject().audit.length;
  const retry={...ui,requestId:'retry-after-budget-rejection'};
  await assert.rejects(d.dispatch('import_document',{name:'第二份.txt',text:'乙'.repeat(1500)},retry),{code:'PROJECT_TOO_LARGE'});
  assert.deepEqual(d.getState(),before);
  assert.equal(d.exportProject().audit.length,auditBefore);
  const exported=d.exportProject();
  assert.ok(Buffer.byteLength(JSON.stringify(exported))<=budget);
  await restored.dispatch('import_project',{project:exported},ui);
  assert.equal(restored.getDocument(first.id).text,'甲'.repeat(1500));
  // A rejected request must not persist an idempotency result or consume undo.
  const second=await d.dispatch('import_document',{name:'第二份.txt',text:'短文'},retry);
  assert.equal(second.replayed,undefined);
  await d.dispatch('undo',{},ui);
  assert.equal(d.getState().documents.length,1);
  assert.equal(d.getDocument(first.id).text,'甲'.repeat(1500));
});

test('预算包含即将追加的审计事件，拒绝后不增加版本或审计',async(t)=>{
  const dataDir=mkdtempSync(join(tmpdir(),'cytisus-audit-budget-'));
  let d=createDomain({dataDir});
  t.after(()=>{d.close();rmSync(dataDir,{recursive:true,force:true});});
  const ui={channel:'ui',actor:'预算回归'};
  await d.dispatch('import_document',{name:'资料.txt',text:'甲乙'},ui);
  const exported=d.exportProject();
  const budget=Buffer.byteLength(JSON.stringify(exported))+1;
  d.close();d=createDomain({dataDir,testPortableBudgetBytes:budget});
  const before=d.getState();
  await assert.rejects(d.dispatch('rename_project',{name:before.project.name},ui),{code:'PROJECT_TOO_LARGE'});
  assert.deepEqual(d.getState(),before);
  assert.equal(d.exportProject().audit.length,exported.audit.length);
});

test('旧工作区导出同样检查预算，生产上限不能被测试参数提高',async(t)=>{
  const dataDir=mkdtempSync(join(tmpdir(),'cytisus-export-budget-'));
  let d=createDomain({dataDir});
  t.after(()=>{d.close();rmSync(dataDir,{recursive:true,force:true});});
  const doc=(await d.dispatch('import_document',{name:'资料.txt',text:'甲'.repeat(1500)},{channel:'ui'})).result;
  d.close();d=createDomain({dataDir,testPortableBudgetBytes:1024});
  assert.throws(()=>d.exportProject(),{code:'PROJECT_TOO_LARGE'});
  assert.equal(d.getDocument(doc.id).text,'甲'.repeat(1500));
  assert.equal(PROJECT_IMPORT_LIMIT,64*1024*1024);
  assert.throws(()=>createDomain({dataDir,testPortableBudgetBytes:PROJECT_IMPORT_LIMIT+1}));
});

test('紧凑JSON预算精确计入中文、emoji及转义字符的字节数',async(t)=>{
  const dataDir=mkdtempSync(join(tmpdir(),'cytisus-json-byte-budget-'));
  let d=createDomain({dataDir});
  t.after(()=>{d.close();rmSync(dataDir,{recursive:true,force:true});});
  await d.dispatch('import_document',{name:'引文.txt',text:'甲😀"\\\u0001\r\n乙'},{channel:'ui',actor:'审查者'});
  const exactBytes=Buffer.byteLength(JSON.stringify(d.exportProject()),'utf8');
  d.close();d=createDomain({dataDir,testPortableBudgetBytes:exactBytes});
  assert.equal(Buffer.byteLength(JSON.stringify(d.exportProject()),'utf8'),exactBytes);
  d.close();d=createDomain({dataDir,testPortableBudgetBytes:exactBytes-1});
  assert.throws(()=>d.exportProject(),{code:'PROJECT_TOO_LARGE'});
});

test('新增实体遵守便携导入数量上限，拒绝后原工作区仍可导出',async(t)=>{
  const dataDir=mkdtempSync(join(tmpdir(),'cytisus-count-budget-'));
  const initial=createDomain({dataDir});initial.close();
  const store=createStore(dataDir);
  const state=store.load();
  state.codes=Array.from({length:10000},(_,index)=>({id:randomUUID(),name:`主题${index}`,parentId:null,color:'#368b7e',description:'',createdAt:'2026-10-25T00:00:00.000Z'}));
  store.commit(state);store.close();
  const d=createDomain({dataDir});
  t.after(()=>{d.close();rmSync(dataDir,{recursive:true,force:true});});
  await assert.rejects(d.dispatch('create_code',{name:'超出上限的主题'},{channel:'ui'}),{code:'PROJECT_ENTITY_LIMIT'});
  assert.equal(d.getState().project.revision,0);
  assert.equal(d.getState().codes.length,10000);
  assert.equal(d.exportProject().codes.length,10000);
  assert.equal(d.exportProject().audit.length,0);
});
