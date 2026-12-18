// Scan complete top-level values only. Never harvest an inner object from a
// truncated array, concatenate answers or rewrite the wording of evidence.
export function parseCleanJSON(source){
  let out='',quoted=false;
  for(let i=0;i<source.length;i++){
    const c=source[i];
    if(quoted&&c==='\\'){out+=source.slice(i,i+2);i++;continue;}
    if(c==='"')quoted=!quoted;
    if(quoted&&c<' '){out+=JSON.stringify(c).slice(1,-1);continue;}
    if(!quoted&&c===','){
      let j=i+1;
      while(j<source.length&&/\s/u.test(source[j]))j++;
      if(source[j]===']'||source[j]==='}'){
        if(/[\[{,]$/u.test(out.trimEnd()))throw new SyntaxError();
        continue;
      }
    }
    out+=c;
  }
  return JSON.parse(out);
}

export function parseModelJSON(text,code){
  const raw=typeof text==='string'?text.trim():'';
  if(!raw)throw Object.assign(Error('DSH 模型没有返回文本。'),{code,status:502});
  try{return JSON.parse(raw);}catch{/* optional wrapping or layout mistakes */}
  const invalid=()=>Object.assign(Error('模型返回的 JSON 格式不完整或存在多个结果。'),
    {code,status:502,diagnostic:'invalid-json'});
  let start=0,depth=0,quoted=false,answer;
  for(let i=0;i<raw.length;i++){
    const c=raw[i];
    if(depth===0){
      if(c!=='['&&c!=='{')continue;
      start=i;
    }
    if(quoted&&c==='\\'){i++;continue;}
    if(c==='"')quoted=!quoted;
    if(quoted)continue;
    if(c==='['||c==='{')depth++;
    if((c==='}'||c===']')&&--depth===0){
      const chunk=raw.slice(start,i+1);
      if(/^\[\d+\]$/u.test(chunk))continue; // source label, never a research result
      if(answer!==undefined)throw invalid();
      try{answer=parseCleanJSON(chunk);}catch{throw invalid();}
    }
  }
  if(depth||answer===undefined)throw invalid();
  return answer;
}

// Only accept a format repair that can be accounted for character by character.
// Spaces outside strings and missing escapes before literal quotes are allowed.
export function sameReading(raw,parsed){
  const source=raw.trim();
  let i=0,quoted=false;
  for(const token of JSON.stringify(parsed).matchAll(/\\.|./gs)){
    const s=token[0];
    if(!quoted)while(i<source.length&&/\s/u.test(source[i]))i++;
    if(quoted&&s==='\\"'&&source[i]==='"'){i++;continue;}
    if(!source.startsWith(s,i))return false;
    i+=s.length;
    if(s==='"')quoted=!quoted;
  }
  return i===source.length;
}
