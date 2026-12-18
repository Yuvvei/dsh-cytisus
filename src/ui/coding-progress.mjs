// The approval panel also polls while it is visible. Only take over when
// those updates stop, e.g. when the researcher switches to the source text.
const eventName='cytisus:task-status';
export function reportCodingStatus(projectId,runId,status){
  if(status?.taskId)window.dispatchEvent(new CustomEvent(eventName,{detail:{projectId,runId,status}}));
}

export function followCodingProgress(projectId,request,host=window){
  const jobs=new Map();
  function stop(id){
    const job=jobs.get(id);
    if(!job)return;
    clearTimeout(job.timer);
    job.controller.abort();
    jobs.delete(id);
  }
  function update(runId,status){
    stop(runId);
    const {taskId,stage,materialPercent:percent,pausing,activity,failedDocuments:failed}=status;
    const message={type:'cytisus:expert-coding-progress',projectId,runId,stage,percent,pausing,activity,failed};
    const send=data=>host.parent.postMessage(data,'*');
    send(message);
    if(stage!=='running')return;
    const job={controller:new AbortController()};
    jobs.set(runId,job);
    const poll=async()=>{
      const {signal}=job.controller;
      try{
        const {result}=await request('/api/auto-coding/tasks/'+encodeURIComponent(taskId)+'?'+new URLSearchParams({researchRunId:runId}),
          {signal:AbortSignal.any([signal,AbortSignal.timeout(10000)])});
        if(!signal.aborted)update(runId,result??{stage:'missing'});
      }catch(error){
        if(signal.aborted)return;
        if(error.code==='AUTO_CODING_TASK_NOT_FOUND'){
          send({...message,stage:'missing'});
          stop(runId);
          return;
        }
        send({...message,stage:'offline',activity:'暂时无法获取进度，正在重新连接。'});
        job.timer=setTimeout(poll,5000);
      }
    };
    job.timer=setTimeout(poll,2400);
  }
  const listener=({detail})=>{if(detail?.projectId===projectId)update(detail.runId,detail.status);};
  host.addEventListener(eventName,listener);
  return ()=>{
    host.removeEventListener(eventName,listener);
    for(const id of jobs.keys())stop(id);
  };
}
