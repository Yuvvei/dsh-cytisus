// Changes only the model-facing representation, never the checkpoint fingerprint.
export function codingPayload(payload,assistant){
  const {windows,codes,methodRules,responseRules,...other}=payload;
  const pilot=payload.mode==='pilot';
  const columns=pilot?['key','name','definition','inclusion','exclusion','parentKey']:['key','name','definition','parent'];
  const compact=codes?.length>=3&&codes.every(c=>Object.keys(c).every(k=>columns.includes(k)));
  const result={...other};
  if(methodRules&&assistant!=='literature')result.methodRules=methodRules;
  if(responseRules)result.responseRules=responseRules;
  if(compact){
    result.codeColumns=columns;
    result.codes=codes.map(c=>columns.map(k=>c[k]??null));
  }else result.codes=codes;
  result.windows=windows;
  return result;
}

const aliases={k:'codeKey',q:'quote',c:'cue',r:'basis'};
export function expandCandidate(item){
  if(!item||typeof item!=='object')return item;
  if(!Object.keys(aliases).some(key=>Object.hasOwn(item,key)))return item;
  const result={...item};
  for(const [key,name] of Object.entries(aliases)){
    if(!Object.hasOwn(result,key))continue;
    if(Object.hasOwn(result,name)&&result[name]!==result[key])return null;
    result[name]=result[key];
    delete result[key];
  }
  return result;
}
