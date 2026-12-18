import React,{useEffect,useRef,useState} from 'react';
import {createDocumentDraft,editorText} from './document-draft.mjs';
import {errorMessage,request} from './api.js';
import {EditorState} from 'prosemirror-state';
import {EditorView} from 'prosemirror-view';
import {baseKeymap,splitBlock,toggleMark} from 'prosemirror-commands';
import {history,undo,redo} from 'prosemirror-history';
import {keymap} from 'prosemirror-keymap';
import 'prosemirror-view/style/prosemirror.css';
import {DocumentFormatToolbar} from './DocumentFormatToolbar.jsx';
import {richDoc,richFormatting,plainRichText,richSchema} from './rich-document.mjs';


const impactLabels = {
  updatedCodings:'条正式编码将转入待确认',
  removedCodings:'条编码引用将移除',
  removedSuggestions:'条编码建议将移除',
  removedCitations:'条备忘录引证将移除（含历史版本）',
  affectedResearchRuns:'个研究任务需要重新阅读和复核',
  affectedScenes:'个访谈场景需要复核',
  affectedSceneComparisons:'条证据对读需要复核',
};

export function DocumentEditor({document,changed,onClose,onSave}) {
  const [initialDoc]=useState(()=>richDoc(document));
  const draft=useRef(null);
  const host=useRef(null), editor=useRef(null);
  const [editorState,setEditorState]=useState(null);
  const [pending,setPending]=useState(false);
  const [preview,setPreview]=useState(null);
  const [error,setError]=useState('');
  const dirty=Boolean(editorState&&!editorState.doc.eq(initialDoc));

  useEffect(()=>{
    const plugins = [
      history(),
      keymap({'Mod-z':undo,'Shift-Mod-z':redo,'Mod-y':redo,'Shift-Enter':splitBlock,
        'Mod-b':toggleMark(richSchema.marks.bold),'Mod-i':toggleMark(richSchema.marks.italic),
        'Mod-u':toggleMark(richSchema.marks.underline)}),
      keymap(baseKeymap),
    ];
    const state=EditorState.create({doc:initialDoc,plugins});
    draft.current=createDocumentDraft(initialDoc);
    const view=new EditorView(host.current,{
      state,
      attributes:{role:'textbox','aria-label':'工作区正文','aria-multiline':'true',spellcheck:'false'},
      dispatchTransaction(transaction){
        const before=editor.current.state;
        const next=before.apply(transaction);
        draft.current.apply(transaction,before,next);
        view.updateState(next);
        setEditorState(next);
        setError('');
      },
    });
    editor.current=view;
    setEditorState(state);
    view.focus();
    return ()=>{view.destroy();editor.current=null;};
  },[initialDoc]);

  useEffect(()=>{
    editor.current?.setProps({editable:()=>!pending&&!preview});
  },[pending,preview]);

  const close = () => {
    if (!pending && (!dirty || window.confirm('放弃尚未保存的正文修改？'))) onClose();
  };
  const save = async (confirmed) => {
    if (pending || changed) return;
    setPending(true);
    setError('');
    try {
      const edits=draft.current.edits(document.text);
      let offset=0;
      const raw=[];
      for(const edit of edits){
        raw.push(document.text.slice(offset,edit.start),edit.text);
        offset=edit.end;
      }
      raw.push(document.text.slice(offset));
      const editedText=raw.join('');
      const editedDoc=editor.current.state.doc;
      if (editorText(editedText)!==plainRichText(editedDoc)) throw Error('正文段落与保存内容不一致。当前编辑内容已保留。');
      const payload = {documentId:document.id,expectedSha256:document.sha256,
        expectedFormattingHash:document.formattingHash??null,edits,
        formatting:richFormatting(editedDoc,editedText)};
      const review = confirmed ? preview : (await request('/api/document-edit/preview',{method:'POST',body:JSON.stringify(payload)})).result;
      if (!confirmed && Object.values(review.impact).some(Boolean)) {setPreview(review);return;}
      setPreview(null);
      if (!await onSave({...payload,confirmImpact:confirmed},review.revision)) {
        setError('正文未保存。请核对提示后重试，当前编辑内容仍在。');
      }
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {setPending(false);}
  };

  return <>
    <div className="document-tabs edit-tabs" role="tablist" aria-label="资料视图">
      <button type="button" className="document-tab" role="tab" aria-selected={false} onClick={close} disabled={pending}>阅读</button>
      <button type="button" className="document-tab" role="tab" aria-selected={true}>编辑</button>
    </div>
    <section className="document-editor" role="tabpanel" aria-label="编辑资料正文" data-unsaved-project-form={dirty?'true':undefined}>
      <header>
        <div><h1>{document.name}</h1><p className="muted small">修改保存到 Cytisus 项目，原件保持原样。</p></div>
        <div className="document-editor-actions">
          <button type="button" className="button" onClick={close} disabled={pending}>取消</button>
          <button type="button" className="button primary" onClick={()=>save(false)} disabled={!dirty||pending||changed||Boolean(preview)}>保存正文</button>
        </div>
      </header>
      {changed?<p className="analysis-warning" role="alert">工作台资料已变化。请复制未保存的文字，再退出编辑并重新打开资料。</p>:null}
      {error?<p className="analysis-error" role="alert">{error}</p>:null}
      {preview?<div className="document-edit-impact" role="group" aria-label="修改影响">
        <p>保存会改变以下记录。请核对受影响的编码，研究报告也可能需要重新复核。</p>
        <ul>{Object.entries(impactLabels).filter(([key])=>preview.impact[key]).map(([key,label])=><li key={key}>{preview.impact[key]} {label}</li>)}</ul>
        <div className="document-editor-actions">
          <button type="button" className="button" onClick={()=>setPreview(null)} disabled={pending}>返回编辑</button>
          <button type="button" className="button primary" onClick={()=>save(true)} disabled={pending||changed}>确认保存</button>
        </div>
      </div>:null}
      <DocumentFormatToolbar view={editor.current} disabled={pending||Boolean(preview)}/>
      <div ref={host} className="document-rich-editor" />
    </section>
  </>;
}
