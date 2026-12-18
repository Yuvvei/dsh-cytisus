import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDomain} from '../src/server/domain.mjs';
import {createResearchManager} from '../src/server/research.mjs';
import {researchInputsHash} from '../src/server/research.mjs';
import {editorText,inputChange,originalEdits,revisePieces} from '../src/ui/document-draft.mjs';

test('draft anchors repeated text and preserves untouched CRLF and emoji', () => {
  const original = '甲甲甲\r\n🙂保留\r\n最后一行';
  const initial = editorText(original);
  const afterDelete = initial.slice(1);
  let pieces = revisePieces([{start:0,end:initial.length}], inputChange(initial,afterDelete,{type:'deleteContentForward',start:0,end:0}));
  const afterAppend = afterDelete+'。';
  pieces = revisePieces(pieces,inputChange(afterDelete,afterAppend,{type:'insertText',start:afterDelete.length,end:afterDelete.length}));
  assert.deepEqual(originalEdits(original,pieces),[
    {start:0,end:1,text:''},
    {start:original.length,end:original.length,text:'。'},
  ]);
});

test('research evidence remains navigable after a prefix edit and is removed on source deletion',async t=>{
  const root=await mkdtemp(join(tmpdir(),'cytisus-document-report-test-'));
  const domain=createDomain({dataDir:root});
  t.after(async()=>{domain.close();await rm(root,{recursive:true,force:true});});
  const ui={channel:'ui'};
  const act=async(action,payload)=>(await domain.dispatch(action,payload,ui)).result;
  const text='合成例：愿意独立研究。',quote='愿意独立研究';
  const source=await act('import_document',{name:'来源甲.txt',text});
  const retained=await act('import_document',{name:'来源乙.txt',text:'另一个独立例子。'});
  const research=createResearchManager({domain,workflow:{runMutation:domain.dispatch}});
  const run=await research.create({title:'复核任务',protocol:{question:'比较两个合成案例',method:'content-analysis',approach:'inductive',sourceIds:[source.id,retained.id],analysisUnit:'句子'}},ui);
  const start=text.indexOf(quote),evidence={documentId:source.id,start,end:start+quote.length,quote,sha256:source.sha256};
  await research.update({id:run.id,stage:'synthesizing',report:{overview:'合成案例',methodDescription:'核对原文',findings:[{id:'F1',title:'合成判断',interpretation:'仅供测试',evidence:[evidence]}]}},ui);
  const payload={documentId:source.id,expectedSha256:source.sha256,edits:[{start:0,end:0,text:'标题\n'}]};
  assert.equal(domain.previewDocumentEdit(payload).impact.affectedResearchRuns,1);
  await act('edit_document_text',{...payload,confirmImpact:true});
  const edited=research.read(run.id);
  assert.equal(edited.stale,true);
  assert.deepEqual(edited.report.findings[0].evidence[0],{...evidence,start:start+3,end:evidence.end+3,sha256:domain.getDocument(source.id).sha256});
  await act('delete_document',{id:source.id});
  assert.ok(!JSON.stringify(domain.exportProject()).includes(quote));
  assert.equal(research.read(run.id).report.unresolved[0].id,'F1');
  await act('undo',{expectedAction:'delete_document'});
  assert.equal(research.read(run.id).report.findings[0].evidence[0].quote,quote);
});

test('saving edited text keeps original bytes, rebases evidence, and round-trips with undo', async () => {
  const root = await mkdtemp(join(tmpdir(),'cytisus-edit-test-'));
  const domain = createDomain({dataDir:join(root,'one')});
  const reopened = createDomain({dataDir:join(root,'two')});
  const act = async(action,payload) => (await domain.dispatch(action,payload,{channel:'ui'})).result;
  try {
    const original = Buffer.from('起头。甲乙。🙂远处。');
    const doc = await act('import_document',{name:'访谈.txt',base64:original.toString('base64')});
    const code = await act('create_code',{name:'测试编码'});
    const payload = {documentId:doc.id,codeId:code.id,start:3,end:5,quote:'甲乙'};
    const first = await act('apply_coding',payload);
    const far = await act('apply_coding',{...payload,start:8,end:10,quote:'远处'});
    const proposal = await act('propose_coding',payload);
    const evidence = {...payload,sha256:doc.sha256};
    delete evidence.codeId;
    await act('create_memo',{title:'备忘录',body:'保留正文',citations:[evidence]});
    const edit = {documentId:doc.id,expectedSha256:doc.sha256,edits:[{start:0,end:0,text:'前缀'},{start:4,end:5,text:'丙丁'}]};
    const preview = domain.previewDocumentEdit(edit);
    assert.deepEqual(preview.impact,{updatedCodings:1,removedCodings:0,removedSuggestions:1,removedCitations:1,affectedResearchRuns:0});
    await assert.rejects(act('edit_document_text',edit),{code:'CONFIRMATION_REQUIRED'});
    await assert.rejects(domain.dispatch('edit_document_text',edit,{channel:'agent'}),{code:'HUMAN_CONFIRMATION_REQUIRED'});
    assert.equal(domain.getDocument(doc.id).sha256,doc.sha256);
    await act('edit_document_text',{...edit,confirmImpact:true});
    const next = domain.getDocument(doc.id);
    assert.equal(next.text,'前缀起头。甲丙丁。🙂远处。');
    assert.notEqual(next.sha256,doc.sha256);
    assert.equal(next.importedTextSha256,doc.sha256);
    assert.equal(next.extraction.mapping,'text-only');
    assert.deepEqual(domain.getOriginalDocument(doc.id).bytes,original);
    const result = domain.getState();
    assert.equal(result.codings.find(x=>x.id===first.id),undefined);
    const review = result.suggestions.find(x=>x.status==='pending');
    assert.equal(review.text,'甲丙丁');
    assert.equal(review.previousEvidence.quote,'甲乙');
    const reference = result.codings.find(x=>x.id===far.id);
    assert.equal(next.text.slice(reference.start,reference.end),'远处');
    assert.ok(!result.suggestions.some(x=>x.id===proposal.id));
    assert.ok(!Object.hasOwn(result,'caseReferences')&&!Object.hasOwn(result,'caseReferenceReviews'));
    assert.deepEqual(result.memos[0].citations,[]);
    await assert.rejects(act('edit_document_text',{...edit,confirmImpact:true}),{code:'DOCUMENT_CHANGED'});
    await reopened.dispatch('import_project',{project:domain.exportProject()},{channel:'ui'});
    assert.equal(reopened.getDocument(doc.id).text,next.text);
    assert.deepEqual(reopened.getOriginalDocument(doc.id).bytes,original);
    await act('undo',{expectedAction:'edit_document_text'});
    assert.equal(domain.getDocument(doc.id).sha256,doc.sha256);
    assert.equal(domain.getState().suggestions[0].id,proposal.id);
  } finally {
    domain.close();
    reopened.close();
    await rm(root,{recursive:true,force:true});
  }
});


test('format-only saves preserve evidence and portable text, with optimistic locking and undo',async()=>{
  const root=await mkdtemp(join(tmpdir(),'cytisus-format-test-'));
  const domain=createDomain({dataDir:join(root,'active')});
  const reopened=createDomain({dataDir:join(root,'reopened')});
  const act=async(action,payload)=>(await domain.dispatch(action,payload,{channel:'ui'})).result;
  try{
    const original=Buffer.from('甲🙂乙\r\n第二段。');
    const doc=await act('import_document',{name:'例.txt',base64:original.toString('base64')});
    const code=await act('create_code',{name:'研究主题'});
    await act('apply_coding',{documentId:doc.id,codeId:code.id,start:0,end:3,quote:'甲🙂'});
    const before=domain.getState();
    const formatting={runs:[{start:0,end:3,style:{font:'song',size:20,color:'#175977',bold:true,italic:true,underline:true,strike:true,highlight:'yellow'}},
      {start:6,end:9,style:{highlight:'green'}}],
      paragraphs:[{start:0,style:{align:'center',spacing:2,indent:1}},{start:6,style:{spacing:1.5}}]};
    const edit={documentId:doc.id,expectedSha256:doc.sha256,expectedFormattingHash:null,edits:[],formatting};
    await assert.rejects(act('edit_document_text',{...edit,formatting:{runs:[{start:1,end:2,style:{bold:true}}],paragraphs:[]}}),{code:'INVALID_DOCUMENT_FORMATTING'});
    assert.ok(Object.values(domain.previewDocumentEdit(edit).impact).every(value=>value===0));
    await act('edit_document_text',edit);
    const saved=domain.getDocument(doc.id);
    assert.equal(saved.sha256,doc.sha256);
    assert.deepEqual(saved.formatting,formatting);
    assert.equal(domain.getState().documents[0].formatting,undefined);
    assert.deepEqual(domain.getState().codings,before.codings);
    assert.equal(researchInputsHash(domain.getState()),researchInputsHash(before));
    assert.deepEqual(domain.getOriginalDocument(doc.id).bytes,original);
    await assert.rejects(act('edit_document_text',edit),{code:'DOCUMENT_CHANGED'});
    await reopened.dispatch('import_project',{project:domain.exportProject()},{channel:'ui'});
    assert.deepEqual(reopened.getDocument(doc.id).formatting,formatting);
    assert.equal(reopened.getDocument(doc.id).sha256,doc.sha256);
    await act('undo',{expectedAction:'edit_document_text'});
    assert.equal(domain.getDocument(doc.id).formatting,undefined);
  }finally{
    domain.close();
    reopened.close();
    await rm(root,{recursive:true,force:true});
  }
});
