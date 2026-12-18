import assert from 'node:assert/strict';
import test from 'node:test';
import {EditorState,TextSelection} from 'prosemirror-state';
import {closeHistory,history,redo,undo} from 'prosemirror-history';
import {splitBlock} from 'prosemirror-commands';
import {createDocumentDraft,editorText} from '../src/ui/document-draft.mjs';
import {plainRichText,richDoc} from '../src/ui/rich-document.mjs';
import {prepareDocumentEdit} from '../src/server/document-edits.mjs';

function fixture(text){
  let state=EditorState.create({doc:richDoc({text}),plugins:[history()]});
  const draft=createDocumentDraft(state.doc);
  return {
    state:()=>state,
    dispatch(transaction){
      const next=state.apply(transaction);
      draft.apply(transaction,state,next);
      state=next;
    },
    edits:()=>draft.edits(text),
  };
}

test('undo of an adjacent edit restores evidence anchors while keeping the preceding edit',()=>{
  const original='甲乙丙丁';
  const {state,dispatch,edits}=fixture(original);
  dispatch(state().tr.insertText('新',1,2));
  dispatch(closeHistory(state().tr).insertText('另',2,3));
  assert.equal(undo(state(),dispatch),true);
  assert.equal(plainRichText(state().doc),'新乙丙丁');
  assert.deepEqual(edits(),[{start:0,end:1,text:'新'}]);
  assert.deepEqual(prepareDocumentEdit(original,edits()).remap({start:1,end:2}),{start:1,end:2,touched:false});
  assert.equal(redo(state(),dispatch),true);
  assert.deepEqual(edits(),[{start:0,end:2,text:'新另'}]);
});

test('saving Enter or deleting text next to a lone CR preserves the displayed paragraph breaks',()=>{
  const original='甲\r乙\r\n丙';
  const {state,dispatch,edits}=fixture(original);
  dispatch(state().tr.setSelection(TextSelection.create(state().doc,4)));
  assert.equal(splitBlock(state(),dispatch),true);
  const {text,remap}=prepareDocumentEdit(original,edits());
  assert.equal(plainRichText(state().doc),'甲\n\n乙\n丙');
  assert.equal(editorText(text),plainRichText(state().doc));
  assert.equal(text.slice(remap({start:2,end:3}).start,remap({start:2,end:3}).end),'乙');

  const pasted='甲\r删\n乙';
  const other=fixture(pasted);
  other.dispatch(other.state().tr.delete(4,5));
  assert.equal(editorText(prepareDocumentEdit(pasted,other.edits()).text),'甲\n\n乙');
});
