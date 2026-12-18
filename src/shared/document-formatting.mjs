export const fonts = {
  system:'系统默认',
  'pingfang':'苹方',
  'song':'宋体',
  'kai':'楷体',
  'serif':'衬线',
  'mono':'等宽',
};
const fontFamily = {
  system:'inherit',pingfang:'"PingFang SC","Microsoft YaHei",sans-serif',
  song:'"Songti SC","SimSun",serif',kai:'"Kaiti SC","KaiTi",serif',
  serif:'Georgia,"Times New Roman",serif',mono:'"SF Mono",Menlo,monospace',
};
export const highlights = {
  yellow:{label:'浅黄色',color:'#fff3a8'},
  orange:{label:'橙色',color:'#ffbd80'},
  green:{label:'浅绿色',color:'#c8efad'},
  blue:{label:'浅蓝色',color:'#bae4fa'},
  pink:{label:'粉色',color:'#f9c7dd'},
  purple:{label:'浅紫色',color:'#ddccfa'},
};
export const aligns = ['left','center','right','justify'];
export const spacings = [1,1.25,1.5,1.75,2,2.25,2.5,3];

export function textLines(text) {
  const lines = [];
  let start = 0;
  for (const match of text.matchAll(/\r\n|\r|\n/g)) {
    lines.push({start,end:match.index,next:match.index+match[0].length});
    start = lines.at(-1).next;
  }
  lines.push({start,end:text.length,next:text.length});
  return lines;
}

const fields = {
  font:value=>typeof value==='string'&&Object.hasOwn(fonts,value),
  size:value=>Number.isInteger(value)&&value>=8&&value<=96,
  color:value=>typeof value==='string'&&/^#[0-9a-f]{6}$/u.test(value),
  bold:value=>value===true, italic:value=>value===true,
  underline:value=>value===true, strike:value=>value===true,
  highlight:value=>typeof value==='string'&&Object.hasOwn(highlights,value),
  align:value=>aligns.includes(value), spacing:value=>spacings.includes(value),
  indent:value=>Number.isInteger(value)&&value>=1&&value<=6,
};
export const inlineFields = ['font','size','color','bold','italic','underline','strike','highlight'];
export const paragraphFields = ['align','spacing','indent'];
const clean = (raw,allowed) => Object.fromEntries(allowed.filter(key=>fields[key](raw?.[key])).map(key=>[key,raw[key]]));
export const cleanInline = raw => clean(raw,inlineFields);
export const cleanParagraph = raw => clean(raw,paragraphFields);

export function inlineCss(style={}) {
  return {
    ...(style.font?{fontFamily:fontFamily[style.font]}:{}),
    ...(style.size?{fontSize:style.size+'pt'}:{}),
    ...(style.color?{color:style.color}:{}),
    ...(style.bold?{fontWeight:'bold'}:{}),
    ...(style.italic?{fontStyle:'italic'}:{}),
    ...(style.underline||style.strike?{textDecorationLine:[style.underline?'underline':'',style.strike?'line-through':''].filter(Boolean).join(' ')}:{}),
    ...(style.highlight?{backgroundColor:highlights[style.highlight]?.color}:{}),
  };
}
export function paragraphCss(style={}) {
  return {
    ...(style.align?{textAlign:style.align}:{}),
    ...(style.spacing?{lineHeight:String(style.spacing)}:{}),
    ...(style.indent?{paddingInlineStart:(style.indent*1.5)+'em'}:{}),
  };
}

export function validateFormatting(raw,text) {
  if (raw == null) return undefined;
  const invalid = () => {throw Object.assign(new Error('正文格式记录无效或过多，请检查后重新保存。'),{code:'INVALID_DOCUMENT_FORMATTING',status:422});};
  if (typeof raw!=='object'||Object.keys(raw).some(key=>!['runs','paragraphs'].includes(key))||
      !Array.isArray(raw.runs)||!Array.isArray(raw.paragraphs)||raw.runs.length+raw.paragraphs.length>20000) invalid();
  const lines = textLines(text), runs = [], paragraphs = [];
  let lastEnd = 0, line = 0;
  const splitPair = offset => /[\uD800-\uDBFF]/u.test(text.charAt(offset-1))&&/[\uDC00-\uDFFF]/u.test(text.charAt(offset));
  for (const run of raw.runs) {
    const style = cleanInline(run?.style);
    if (!run||Object.keys(run).length!==3||!Number.isSafeInteger(run.start)||!Number.isSafeInteger(run.end)||
        run.start<lastEnd||run.end<=run.start||splitPair(run.start)||splitPair(run.end)||
        !Object.keys(style).length||Object.keys(run.style).length!==Object.keys(style).length) invalid();
    while (line+1<lines.length&&lines[line+1].start<=run.start) line++;
    if (run.end>lines[line].end) invalid();
    runs.push({start:run.start,end:run.end,style});
    lastEnd = run.end;
  }
  let lastStart = -1;
  line = 0;
  for (const item of raw.paragraphs) {
    const style = cleanParagraph(item?.style);
    if (!item||Object.keys(item).length!==2||!Number.isSafeInteger(item.start)||item.start<=lastStart||
        !Object.keys(style).length||Object.keys(item.style).length!==Object.keys(style).length) invalid();
    while (line+1<lines.length&&lines[line].start<item.start) line++;
    if (lines[line].start!==item.start) invalid();
    paragraphs.push({start:item.start,style});
    lastStart = item.start;
  }
  return runs.length||paragraphs.length ? {runs,paragraphs} : undefined;
}
