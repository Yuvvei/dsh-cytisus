import {Schema} from 'prosemirror-model';
import {inlineFields,paragraphFields,cleanInline,cleanParagraph,inlineCss,paragraphCss,textLines} from '../shared/document-formatting.mjs';

const attrs = keys => Object.fromEntries(keys.map(key=>[key,{default:null}]));
const toStyle = properties => Object.entries(properties)
  .map(([key,value])=>key.replace(/[A-Z]/g,letter=>'-'+letter.toLowerCase())+':'+value).join(';');
const dataStyle = (key,style,css) => ({[key]:JSON.stringify(style),style:toStyle(css)});
const readStyle = (dom,key,clean) => {
  try {return clean(JSON.parse(dom.getAttribute(key)??'{}'));}
  catch {return {};}
};

export const richSchema = new Schema({
  nodes:{
    doc:{content:'paragraph+'},
    paragraph:{
      content:'text*',attrs:attrs(paragraphFields),
      toDOM:node=>{const style=cleanParagraph(node.attrs);return ['p',dataStyle('data-paragraph-format',style,paragraphCss(style)),0];},
      parseDOM:[{tag:'p',preserveWhitespace:'full',getAttrs:dom=>readStyle(dom,'data-paragraph-format',cleanParagraph)}],
    },
    text:{group:'inline'},
  },
  marks:Object.fromEntries(inlineFields.map(field=>[field,{
    attrs:{value:{default:true}},
    toDOM:mark=>['span',dataStyle('data-format-'+field,mark.attrs.value,inlineCss({[field]:mark.attrs.value})),0],
    parseDOM:[{tag:'span[data-format-'+field+']',getAttrs:dom=>{
      try {
        const value=JSON.parse(dom.getAttribute('data-format-'+field));
        return cleanInline({[field]:value})[field]===value?{value}:false;
      } catch {return false;}
    }}],
  }])),
});

export function richDoc(document) {
  const {runs=[],paragraphs=[]}=document.formatting??{};
  const styles=new Map(paragraphs.map(item=>[item.start,item.style]));
  let index=0;
  const nodes=textLines(document.text).map(line=>{
    const children=[];
    let cursor=line.start;
    const push=(start,end,marks=[])=>{
      if(end>start)children.push(richSchema.text(document.text.slice(start,end),marks));
    };
    while(index<runs.length&&runs[index].start<line.end){
      const run=runs[index++];
      push(cursor,run.start);
      push(run.start,run.end,Object.entries(run.style).map(([key,value])=>richSchema.marks[key].create({value})));
      cursor=run.end;
    }
    push(cursor,line.end);
    return richSchema.nodes.paragraph.create(styles.get(line.start),children);
  });
  return richSchema.nodes.doc.create(null,nodes);
}

export function plainRichText(doc) {
  const paragraphs=[];
  doc.forEach(node=>paragraphs.push(node.textContent));
  return paragraphs.join('\n');
}

export function plainOffset(doc,position) {
  const resolved=doc.resolve(position);
  if(!resolved.depth) return position===0?0:position-resolved.index(0)-1;
  return position-resolved.index(0)-1;
}

export function richFormatting(doc,rawText) {
  const lines=textLines(rawText),runs=[],paragraphs=[];
  doc.forEach((paragraph,_,index)=>{
    const line=lines[index];
    const style=cleanParagraph(paragraph.attrs);
    if(Object.keys(style).length)paragraphs.push({start:line.start,style});
    paragraph.forEach((node,offset)=>{
      const style=cleanInline(Object.fromEntries(node.marks.map(mark=>[mark.type.name,mark.attrs.value])));
      if(Object.keys(style).length)runs.push({start:line.start+offset,end:line.start+offset+node.text.length,style});
    });
  });
  return {runs,paragraphs};
}
