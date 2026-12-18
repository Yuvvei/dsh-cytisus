// A single model request. Keep the bridge and UI deadlines outside the host deadline.
export const RESEARCH_MS=25*60_000;
export const CHAT_MS=10*60_000;
export const BRIDGE_GRACE_MS=20_000;
const efforts=new Map([
  ['reading','medium'],['comparison','high'],['coding','medium'],['pilot','medium'],
  ['synthesis','session'],['report','session']
]);
export function researchStage({researchPhase,codebookReading,codebookSynthesis}){
  if(efforts.has(researchPhase))return researchPhase;
  if(codebookReading)return 'reading';
  if(codebookSynthesis)return 'synthesis';
}
export function preferredEffort(stage){return efforts.get(stage);}

// Fixed per-request budgets. Never size a request from advertised model metadata.
export function outputBudget(stage,repair=false){
  if(stage==='synthesis'||stage==='report')return 128000;
  if(stage==='coding'&&repair)return 32000;
  if(['coding','pilot','reading','comparison'].includes(stage))return 64000;
  return 32000;
}

export const CODING_PAGE_SIZE=500;
