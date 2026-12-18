// Fold layout whitespace only. The offset table uses UTF-16 units just like
// String.slice and the editor. A blank line or speaker label is never elided.
const han=/\p{Script=Han}/u;
function fold(text){
  const offsets=[];
  let value='',at=0;
  for(const match of text.matchAll(/[ \t\u00a0\u3000\r\n]+/gu)){
    const end=match.index+match[0].length;
    value+=text.slice(at,match.index);
    for(;at<match.index;at++)offsets.push(at);
    const count=match[0].match(/\r\n?|\n/g)?.length??0;
    const barrier=count>1||count&&/^[^\r\n:：]{1,40}[:：]/u.test(text.slice(end,end+41));
    if(barrier||!han.test(text[at-1])||!han.test(text[end])){
      value+=barrier?'\n\n':' ';
      offsets.push(at);
      if(barrier)offsets.push(end-1);
    }
    at=end;
  }
  value+=text.slice(at);
  for(;at<text.length;at++)offsets.push(at);
  return {value,offsets};
}

export function locateEvidence(text,quote,hint){
  if(typeof quote!=='string'||!quote.trim()||!quote.isWellFormed())return null;
  if(Number.isSafeInteger(hint)&&hint>=0&&text.startsWith(quote,hint))return {start:hint,quote};
  const exact=text.indexOf(quote);
  if(exact>=0)return text.indexOf(quote,exact+1)<0?{start:exact,quote}:null;
  const key=fold(quote.trim()).value;
  if(!key||key.includes('\n'))return null;
  const {value,offsets}=fold(text);
  const i=value.indexOf(key);
  if(i<0||value.indexOf(key,i+1)>=0)return null;
  const start=offsets[i],end=offsets[i+key.length-1]+1;
  return {start,quote:text.slice(start,end)};
}
