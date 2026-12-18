import React from 'react';
import {toggleMark} from 'prosemirror-commands';
import {undo,undoDepth} from 'prosemirror-history';
import {Icon} from './icons.jsx';
import {highlights,spacings} from '../shared/document-formatting.mjs';

function applyMark(view,field,value) {
  const {state}=view;
  const {from,to,empty}=state.selection;
  const mark=state.schema.marks[field];
  const tr=state.tr;
  if(empty){
    tr.removeStoredMark(mark);
    if(value!==null)tr.addStoredMark(mark.create({value}));
  }else{
    tr.removeMark(from,to,mark);
    if(value!==null)tr.addMark(from,to,mark.create({value}));
  }
  view.dispatch(tr);
  view.focus();
}

function applyParagraph(view,field,value) {
  const {state}=view;
  const {from,to,$from}=state.selection;
  const tr=state.tr;
  if(from===to)tr.setNodeMarkup($from.before(),null,{...$from.parent.attrs,[field]:value});
  else state.doc.nodesBetween(from,to,(node,pos)=>{
    if(node.type===state.schema.nodes.paragraph)tr.setNodeMarkup(pos,null,{...node.attrs,[field]:value});
    return false;
  });
  view.dispatch(tr);
  view.focus();
}

export function DocumentFormatToolbar({view,disabled}) {
  const selection=view?.state.selection;
  const marks=view?(view.state.storedMarks??(!selection.empty&&selection.$from.nodeAfter?.isText
    ?selection.$from.nodeAfter.marks:selection.$from.marks())):[];
  const values=Object.fromEntries(marks.map(mark=>[mark.type.name,mark.attrs.value]));
  const paragraph=selection?.$from.parent.attrs??{};
  const currentHighlight=highlights[values.highlight];
  const run=action=>()=>{if(view)action(view);};
  const keepSelection=event=>event.preventDefault();
  const button=(label,text,action,pressed,style)=>(
    <button key={label} type="button" title={label} aria-label={label} aria-pressed={pressed}
      onMouseDown={keepSelection} onClick={run(action)} style={style}>{text}</button>
  );
  const toggle=(field,label,text,style)=>button(label,text,editor=>{
    toggleMark(editor.state.schema.marks[field])(editor.state,editor.dispatch);
    editor.focus();
  },Boolean(values[field]),style);
  return <fieldset className="document-format-toolbar" disabled={disabled||!view} aria-label="正文格式">
    <div className="document-format-group" role="group" aria-label="文字样式">
      {toggle('bold','加粗','B',{fontWeight:'bold'})}
      {toggle('italic','倾斜','I',{fontStyle:'italic'})}
      {toggle('underline','下划线','U',{textDecoration:'underline'})}
      {toggle('strike','删除线','S',{textDecoration:'line-through'})}
      <label>荧光笔
        <select aria-label="荧光笔颜色" value="" style={currentHighlight?{backgroundColor:currentHighlight.color}:undefined}
          onChange={event=>applyMark(view,'highlight',event.target.value==='clear'?null:event.target.value)}>
          <option value="" disabled>{currentHighlight?'当前'+currentHighlight.label:'选择颜色'}</option>
          {Object.entries(highlights).map(([key,{label,color}])=><option key={key} value={key} style={{backgroundColor:color}}>{label}</option>)}
          <option value="clear">清除荧光</option>
        </select>
      </label>
    </div>
    <div className="document-format-group" role="group" aria-label="段落格式">
      <label>对齐<select aria-label="段落对齐" value={paragraph.align??''} onChange={e=>applyParagraph(view,'align',e.target.value||null)}>
        <option value="">默认（左对齐）</option>
        <option value="left">左对齐</option><option value="center">居中</option>
        <option value="right">右对齐</option><option value="justify">两端对齐</option>
      </select></label>
      <label>缩进<select aria-label="段落缩进" value={paragraph.indent??''} onChange={e=>applyParagraph(view,'indent',Number(e.target.value)||null)}>
        <option value="">无</option>{[1,2,3,4,5,6].map(level=><option key={level} value={level}>{level} 级</option>)}
      </select></label>
      <label>行距<select aria-label="段落行距" value={paragraph.spacing??''} onChange={e=>applyParagraph(view,'spacing',Number(e.target.value)||null)}>
        <option value="">默认</option>{spacings.map(spacing=><option key={spacing} value={spacing}>{spacing} 倍</option>)}
      </select></label>
    </div>
    <div className="document-format-group">
      <button type="button" className="document-edit-undo" title="撤销上一步编辑" aria-label="撤销编辑"
        disabled={!view||undoDepth(view.state)===0} onMouseDown={keepSelection}
        onClick={run(editor=>{if(undo(editor.state,editor.dispatch))editor.focus();})}>
        <Icon name="undo" size={15}/>撤销
      </button>
    </div>
  </fieldset>;
}
