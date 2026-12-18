import {FRAME_ANCESTORS} from './frame-policy.mjs';
import {createWorkbenchFiles} from './workbench-files.mjs';
import {createAIMonitor} from './ai-monitor.mjs';
import {AsyncLocalStorage} from 'node:async_hooks';
import {createAIResearchReport} from './ai-research-report.mjs';
import {isMainModule} from './entrypoint.mjs';
import {createServer} from 'node:http';
import {randomBytes, timingSafeEqual} from 'node:crypto';
import {readFile, writeFile, mkdir, stat, realpath, unlink, rename} from 'node:fs/promises';
import {resolve, dirname, extname, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createDomain} from './domain.mjs';
import {createTaskCoding} from './task-coding.mjs';
import {createWorkflow} from './workflow.mjs';
import {createResearchManager} from './research.mjs';
import {createAutoCodingCheckpointStore} from './auto-coding-checkpoint.mjs';
import {createAutoCodingBatchRunner} from './auto-coding-batch-runner.mjs';
import {createAutoCodebookWorkflow} from './auto-codebook-workflow.mjs';
import {createAutoCodingWorkbench} from './auto-coding-workbench.mjs';
import {createSceneApi} from './scene-api.mjs';
import {createDshAI} from './dsh-ai.mjs';
import {IPC_URL} from './dsh-ipc.mjs';
import {createResearchAssistantModel} from './research-assistants/runner.mjs';
import {readResearchExports} from './research-assistants/exports.mjs';
import {createResearchAssistantChat} from './research-assistants/chat.mjs';
import {createChatResearch,deliverResearchDesktop} from './chat-research.mjs';
import {researchQuality} from './research-quality.mjs';
import {estimateCoding} from './research-estimate.mjs';
import {exportToolkitSchema,batchSourcesChanged,currentBatchSourceIds} from './research-schema.mjs';
import {visualizationSchema} from './visualization-schema.mjs';
import {buildWordVisualization} from '../analysis/word-visualizations.mjs';
import {buildStructureVisualization} from '../analysis/structure-visualizations.mjs';
import {buildClusterVisualization} from '../analysis/cluster-visualizations.mjs';
import {buildMapVisualization} from '../analysis/map-visualizations.mjs';
import {analyzeSnapshot,searchSnapshot,renderBarChart,renderHeatmap,reportToCsv,codeCoverage} from '../analysis/index.mjs';
import {PRODUCT,VERSION,DEFAULT_DATA_DIR} from './identity.mjs';

export {PRODUCT,VERSION,DEFAULT_DATA_DIR} from './identity.mjs';
const MAX_BODY = 30 * 1024 * 1024;
const MIME = {'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon','.woff2':'font/woff2'};
const fail = (code, message, status=400) => Object.assign(new Error(message), {code,status});

export function parseArgs(argv) {
  const values = {};
  for (let i=0;i<argv.length;i++) {
    const arg=argv[i];
    if (arg==='--headless') {values.headless=true;continue;}
    if (!['--data-dir','--port','--ui-dir'].includes(arg) || !argv[i+1] || argv[i+1].startsWith('--')) throw fail('INVALID_ARGUMENT',`未知参数或缺少值：${arg}`);
    values[{'--data-dir':'dataDir','--port':'port','--ui-dir':'uiDir'}[arg]]=argv[++i];
  }
  if(values.port!==undefined) {
    if(!/^\d+$/.test(values.port)||Number(values.port)>65535) throw fail('INVALID_PORT','端口必须为 0 到 65535 的整数');
    values.port=Number(values.port);
  }
  return values;
}
function sameToken(candidate, expected) {
  if(typeof candidate!=='string'||typeof expected!=='string')return false;
  const a=Buffer.from(candidate), b=Buffer.from(expected);
  return a.length===b.length&&timingSafeEqual(a,b);
}
function json(res,status,body){
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
  res.end(JSON.stringify(body));
}
function summarizeCodebookReview(review,includeDetails=false){
  if(!review)return {status:'none'};
  const {id,title,status,items}=review;
  return {id,title,status,itemCount:items.length,
    ...(status==='approved'?{approvedCodes:items.filter(item=>item.codeId).map(({key,codeId,name})=>({key,codeId,name}))}:{}),
    ...(includeDetails?{items:items.map(({existingFingerprint,approvedFingerprint,...item})=>item)}:{})};
}
function livePid(pid) {try {if(!Number.isInteger(pid)||pid<=0)return false;process.kill(pid,0);return true;}catch(e){return e.code==='EPERM';}}
async function readJson(req,limit=MAX_BODY) {
  if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||''))throw fail('JSON_REQUIRED','请求必须使用 application/json',415);
  if(Number(req.headers['content-length']||0)>limit)throw fail('PAYLOAD_TOO_LARGE',`请求超过 ${limit/1024/1024} MiB 上限`,413);
  let size=0;const chunks=[];
  for await(const chunk of req){size+=chunk.length;if(size>limit)throw fail('PAYLOAD_TOO_LARGE',`请求超过 ${limit/1024/1024} MiB 上限`,413);chunks.push(chunk);}
  try {const value=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(!value||typeof value!=='object'||Array.isArray(value))throw Error();return value;}catch{throw fail('INVALID_JSON','请求必须是合法 JSON 对象');}
}

export async function startServer({dataDir=DEFAULT_DATA_DIR,port=0,uiDir=resolve(dirname(fileURLToPath(import.meta.url)),'../../dist'),aiTransport,build,offlineTrial=false,autoCodingTestModel,chatDesktopDir}={}) {
  dataDir=resolve(dataDir);uiDir=resolve(uiDir);
  if(build!==undefined&&!/^\d+$/.test(build))throw fail('INVALID_APP_BUILD','安装包构建号无效。');
  await mkdir(dataDir,{recursive:true,mode:0o700});
  const runtimePath=resolve(dataDir,'runtime.json');
  let oldRuntime;
  try{oldRuntime=JSON.parse(await readFile(runtimePath,'utf8'));}catch(e){if(e.code!=='ENOENT'&&!(e instanceof SyntaxError))throw e;}
  if(oldRuntime&&livePid(oldRuntime.pid)){
    if(oldRuntime.product!==PRODUCT||oldRuntime.version!==VERSION||(build!==undefined&&(oldRuntime.build!==build||oldRuntime.launcherProtocol!==2)))throw fail('APP_VERSION_MISMATCH',`此工作区正在由其他构建使用。请先关闭旧应用，再打开 ${PRODUCT} ${VERSION}。`,409);
    throw fail('SERVER_ALREADY_RUNNING',`${PRODUCT} 此工作区服务已运行，请复用现有应用。`,409);
  }
  let workflow,autoCodebook;
  const sourceMutations=new Set(['edit_document_text','delete_document','import_document','new_project','import_project','load_demo','undo']);
  function assertMutationAllowed(action,payload) {
    if (autoCodebook?.isGenerating()&&(sourceMutations.has(action)||
        (action==='transaction'&&Array.isArray(payload?.actions)&&payload.actions.some(item=>sourceMutations.has(item?.action))))) {
      throw fail('AI_CODEBOOK_SOURCES_LOCKED','正在生成码本草案。生成结束或暂停后即可更改资料。',409);
    }
  }
  const domain=createDomain({dataDir,assertMutationAllowed});
  try{workflow=await createWorkflow({dataDir,domain});}catch(error){domain.close();throw error;}
  const research=createResearchManager({domain,workflow});
  const checkpoints=createAutoCodingCheckpointStore(dataDir);
  const workbenchFiles=createWorkbenchFiles(dataDir);
  const monitor=await createAIMonitor(dataDir,{version:process.env.CYTISUS_DSH_PLUGIN_VERSION});
  const autoCoding=createAutoCodingBatchRunner({domain,workflow,checkpoints,research,monitor});
  const scenes=createSceneApi(domain);
  const dshSession=new AsyncLocalStorage();
  const dshAI=createDshAI({url:process.env.CYTISUS_DSH_AI_URL,token:process.env.CYTISUS_DSH_AI_TOKEN,transport:aiTransport,getContext:()=>dshSession.getStore()});
  const scopedWorkbench=Boolean(chatDesktopDir&&dshAI.available);
  const projectCodingActions=new Set(['create_code','update_code','delete_code','merge_codes','apply_coding','propose_coding',
    'accept_suggestions','reject_suggestion','remove_coding','remove_codings']);
  const dshModel=dshAI.available?createResearchAssistantModel({ai:dshAI,monitor}):null;
  const model=offlineTrial?autoCodingTestModel:dshModel;
  autoCodebook=createAutoCodebookWorkflow({dataDir,domain,research,workflow,model,monitor});
  const aiReport=createAIResearchReport({dataDir,domain,research,autoCoding,model,monitor});
  const taskCoding=createTaskCoding({domain,research,autoCoding,workflow});
  async function purgeResearchArtifacts(projectId,runId,linkedTaskId) {
    await autoCodebook.removeArtifacts(projectId,runId);
    await aiReport.removeArtifacts(projectId,runId);
    await checkpoints.removeArtifacts(projectId,runId,linkedTaskId);
  }
  const autoWorkbench=createAutoCodingWorkbench({domain,research,autoCoding,workflow,model,monitor,purgeResearchArtifacts,readMaterialContexts:autoCodebook.materialContexts,
    canDeleteResearch:runId=>!autoCodebook.isActive(runId)&&!aiReport.isActive(domain.getProject().id,runId)});
  const requireResearchAvailable=runId=>{
    if (autoWorkbench.isRemovingResearchRun(runId)) throw fail('RESEARCH_RUN_BUSY','研究任务正在变更，请刷新后再试。',409);
  };
  // Optional task-scoped reads for analysis: an isolated research layer supplies
  // the codebook and codings; unknown runs and project-history tasks are rejected
  // instead of silently falling back to the project layer.
  const researchScope=value=>{
    if(value===undefined||value===null||value==='')return undefined;
    if(typeof value!=='string'||value.length>200)throw fail('INVALID_RESEARCH_SCOPE','研究任务范围无效。');
    const run=research.read(value);
    if(!run.isolatedCodebook)throw fail('RESEARCH_SCOPE_INVALID','此研究任务使用项目历史编码，不能作为独立分析范围。',409);
    return value;
  };
  const requireAssistantCodingReview=async run=>{
    if (batchSourcesChanged(run,domain.getState().documents)) throw fail('STALE_AUTO_CODING_PLAN','批次中的原文已变化，请建立新版码本回查。',409);
    if (run.protocol.assistant&&(!run.autoCodingTaskId||(await autoWorkbench.status(run.autoCodingTaskId,run.id))?.stage!=='windows-complete')) {
      throw fail('RESEARCH_REVIEW_REQUIRED','请先完成本任务的全量编码，并处理全部待确认建议。',409);
    }
  };
  const assistantChat=createResearchAssistantChat({domain,research,model,monitor,readCodebookStatus:autoCodebook.status,
    readCodingStatus:autoWorkbench.status,requireResearchAvailable,
    readExports:(projectId,runId)=>readResearchExports(dataDir,projectId,runId)});
  const chatResearch=chatDesktopDir ? createChatResearch({dataDir,desktopDir:chatDesktopDir}) : null;
  const exportsInFlight=new Map(),desktopInFlight=new Map();
  const runtime={port:0,pid:process.pid,uiToken:randomBytes(32).toString('hex'),agentToken:randomBytes(32).toString('hex'),product:PRODUCT,version:VERSION,launcherProtocol:2,
    ...(build===undefined?{}:{build})};
  let closePromise;
  const server=createServer((req,res)=>dshSession.run({sessionId:req.headers['x-cytisus-dsh-session']},async()=>{
    try{
      const expectedHost=`127.0.0.1:${runtime.port}`;
      if(req.headers.host!==expectedHost)throw fail('UNTRUSTED_HOST','仅允许本机回环地址访问。',403);
      const origin=req.headers.origin;
      if(origin!==undefined&&origin!==`http://${expectedHost}`)throw fail('UNTRUSTED_ORIGIN','拒绝非同源请求。',403);
      let pathname;
      try{pathname=decodeURIComponent(new URL(req.url,`http://${expectedHost}`).pathname);}catch{throw fail('INVALID_PATH','路径格式无效。');}
      if(pathname.startsWith('/api/')){
        const bearer=/^Bearer (\S+)$/.exec(req.headers.authorization||'')?.[1];
        const ui=sameToken(bearer,runtime.uiToken),agent=sameToken(bearer,runtime.agentToken);
        if(!ui&&!agent)throw fail('UNAUTHORIZED','需要当前应用的本机访问令牌。',401);
        const requireUi=()=>{if(!ui)throw fail('FORBIDDEN_CHANNEL','此操作只能由用户在Cytisus界面批准。',403);};
        const send=(result,revision=domain.getProject().revision)=>json(res,200,{ok:true,result,revision});
        const requestSignal=()=>{
          const controller=new AbortController();
          const cancel=()=>controller.abort(fail('AI_CANCELLED','已暂停本次模型任务。',499));
          if(res.destroyed)cancel();
          else res.once('close',()=>{if(!res.writableFinished)cancel();});
          return controller.signal;
        };
        const streamProgress=async(run,failureMessage)=>{
          const signal=requestSignal();
          if(req.headers.accept!=='application/x-ndjson')return send(await run(undefined,signal));
          res.writeHead(200,{'Content-Type':'application/x-ndjson; charset=utf-8','Cache-Control':'no-store'});
          const event=value=>{if(!res.destroyed)res.write(JSON.stringify(value)+'\n');};
          try{event({ok:true,result:await run(progress=>event({progress}),signal)});}
          catch(error){
            if(signal.aborted)return;
            if(!error.status)process.stderr.write(`[progress] ${error.stack||error}\n`);
            event({ok:false,error:{code:error.code,message:error.status?error.message:failureMessage}});
          }
          return res.end();
        };
        if(pathname==='/api/workbench-files'){
          requireUi();
          if(req.method==='GET')return send({directory:dataDir});
          if(req.method==='POST')return send(await workbenchFiles.open());
        }
        if(pathname==='/api/workbench-chats'){
          requireUi();
          const id=domain.getProject().id;
          if(req.method==='GET')return send(await workbenchFiles.load(id));
          if(req.method==='POST')return send(await workbenchFiles.save(id,await readJson(req)));
        }
        if(req.method==='GET'&&pathname==='/api/ai-receipts'){
          requireUi();
          return send({...monitor.snapshot(),bridge:dshAI.bridge});
        }
        if(req.method==='POST'&&pathname==='/api/research-assistant/chat'){
          requireUi();
          const input=await readJson(req,24*1024);
          return await streamProgress((progress,signal)=>monitor.measure('chat',{runId:input.researchRunId,assistant:input.assistant},
            ()=>assistantChat(input,progress,signal)),'研究助手未能完成请求。');
        }
        if (chatResearch && pathname.startsWith('/api/chat-research')) {

          if (pathname==='/api/chat-research' && req.method==='GET') {
            requireUi();
            return send(await chatResearch.list());
          }
          if (pathname==='/api/chat-research/intake' && req.method==='POST') {
            const result = await chatResearch.stage(await readJson(req));
            return send(result,result.revision);
          }
          const chat = /^\/api\/chat-research\/([a-f0-9]{64})\/([a-z-]+)$/.exec(pathname);
          if (chat && req.method==='POST') {
            const result = await chatResearch.handle(chat[1],chat[2],await readJson(req,1024*1024),{ui});
            return send(result,result.revision);
          }
          throw fail('CHAT_ACTION_NOT_FOUND','聊天研究接口不存在。',404);
        }
        if(req.method==='POST'&&pathname==='/api/scene-query'){
          const {operation,...input}=await readJson(req,512*1024);
          const runId=researchScope(input.researchRunId);
          if(runId)input.researchRunId=runId;else delete input.researchRunId;
          const result=scenes.query(operation,input);
          return send(result.result,result.revision);
        }
        const query=new URL(req.url,`http://${expectedHost}`).searchParams;
        const codingReview=/^\/api\/research-runs\/([a-f0-9-]{36})\/coding-review$/.exec(pathname);
        if(req.method==='POST'&&codingReview){
          requireUi();
          const body=await readJson(req,24*1024);
          requireResearchAvailable(codingReview[1]);
          return send(await autoWorkbench.reviewResearchRun(codingReview[1],body));
        }
        if(req.method==='POST'&&['/api/session/prepare','/api/session/cancel','/api/session/finish','/api/session/saved'].includes(pathname)){
          requireUi();
          const body=await readJson(req,16384);
          let result;
          if(pathname==='/api/session/saved'){
            if(Object.keys(body).some(k=>!['projectId','revision'].includes(k))||typeof body.projectId!=='string'||!Number.isSafeInteger(body.revision)||body.revision<0)throw fail('INVALID_REQUEST','保存记录须包含项目 ID 和版本。');
            result=await workflow.markSessionSaved(body);
          }else{
            const finishing=pathname.endsWith('/finish');
            if(Object.keys(body).some(key=>key!=='sessionId'&&!(finishing&&key==='keepProject'&&typeof body.keepProject==='boolean'))||typeof body.sessionId!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(body.sessionId))throw fail('INVALID_REQUEST','关闭工作台请求必须包含有效的 sessionId。');
            result=finishing?await workflow.finishSession(body.sessionId,{keepProject:body.keepProject}):pathname.endsWith('/prepare')?await workflow.prepareSession(body.sessionId):await workflow.cancelSession(body.sessionId);
          }
          if(pathname==='/api/session/finish')res.once('finish',()=>setImmediate(()=>close().catch(error=>process.stderr.write(`[shutdown] ${error.message}\n`))));
          return json(res,200,{ok:true,result,revision:result.revision});
        }
        const pageNumber=(key,fallback,max)=>{const raw=query.get(key);if(raw===null)return fallback;if(!/^\d+$/.test(raw)||Number(raw)>max)throw fail('INVALID_PAGE','分页或范围参数无效。');return Number(raw);};
        if(req.method==='GET'&&pathname==='/api/codebook-review'){
          const {review,revision}=domain.getCodebookReview();
          return json(res,200,{ok:true,result:summarizeCodebookReview(review,query.get('includeDetails')==='true'),revision});
        }
        if(req.method==='GET'&&pathname==='/api/capabilities')return json(res,200,{ok:true,result:{product:PRODUCT,version:VERSION,approvalPolicy:'ui_approves_exact_operations',portableSchema:4,scenePortableSchema:5,projectExtension:'.cytis',researchWorkflow:1,toolkitExport:1,codebookReview:1,sceneAnalysis:1,cloudAccount:false,aiModel:dshAI.modelLabel,offlineTrial},revision:domain.getProject().revision});
        if(req.method==='GET'&&pathname==='/api/research-runs'){
          const state=domain.getState();
          const result=research.list({offset:pageNumber('offset',0,10000),limit:pageNumber('limit',30,100)},state);
          return json(res,200,{ok:true,result,revision:state.project.revision});
        }
        const autoCodingTask=/^\/api\/auto-coding\/tasks\/([a-f0-9-]{36})$/.exec(pathname);
        const autoCodingReceipts=/^\/api\/auto-coding\/tasks\/([a-f0-9-]{36})\/receipts$/.exec(pathname);
        const autoCodingAction=/^\/api\/auto-coding\/tasks\/([a-f0-9-]{36})\/(resume|pause|recover|retry-failed|redo|report|review|review-all)$/.exec(pathname);
        if(req.method==='GET'&&pathname==='/api/auto-coding/capabilities'){
          requireUi();
          return send(autoWorkbench.capabilities);
        }
        if(req.method==='POST'&&autoCodingReceipts){
          requireUi();
          throw fail('AUTO_CODING_PROVIDER_UNAVAILABLE','当前构建不提供云端回执查询。',503);
        }
        if(req.method==='POST'&&(pathname==='/api/auto-coding/tasks'||autoCodingAction)){
          requireUi();
          const action=autoCodingAction?.[2]??'start';
          const signal=['start','recover'].includes(action)?requestSignal():undefined;
          const result=await autoWorkbench.execute(action,autoCodingAction?.[1],await readJson(req,24*1024),signal);
          return send(result,result.revision);
        }
        if(req.method==='GET'&&autoCodingTask){
          requireUi();
          const result=await autoWorkbench.status(autoCodingTask[1],query.get('researchRunId')??undefined);
          if(!result)throw fail('AUTO_CODING_TASK_NOT_FOUND','当前项目没有这项自动编码进度。',404);
          return send(result,result.revision);
        }
        const prepareCoding=/^\/api\/research-runs\/([a-f0-9-]{36})\/prepare-coding$/.exec(pathname);
        if (req.method==='POST'&&prepareCoding) {
          if (!chatResearch || !agent) throw fail('FORBIDDEN_CHANNEL','此入口面向 DSH 插件的研究工具。',403);
          const body=await readJson(req,4096);
          if (!Number.isSafeInteger(body.expectedRevision) || ![undefined,1,2,3].includes(body.targetDepth)) throw fail('INVALID_RESEARCH_INPUT','需要当前任务版本和 1 至 3 级码本。');
          requireResearchAvailable(prepareCoding[1]);
          if (research.read(prepareCoding[1]).protocol.assistant) {
            throw fail('FORBIDDEN_CHANNEL','此任务使用专用研究助手，请在工作台左侧发起。',403);
          }
          const result=await monitor.measure('codebook.prepare',{runId:prepareCoding[1]},()=>autoCodebook.prepareFromChat(prepareCoding[1],body));
          return send({stage:result.stage,reviewId:result.reviewId,itemCount:result.draft?.items.length??0},result.projectRevision);
        }
        const estimatePath=/^\/api\/research-runs\/([a-f0-9-]{36})\/estimate$/.exec(pathname);
        if(req.method==='POST'&&estimatePath){
          requireUi();
          const id=estimatePath[1];
          const {phase,action,reference='',resume}=await readJson(req,64*1024)??{};
          const run=research.read(id);
          if(!run.protocol.assistant||typeof reference!=='string'||reference.length>10000||!['report','coding'].includes(phase))
            throw fail('INVALID_AI_REQUEST','无法预估本次任务。',422);
          if(phase==='report')return send(await aiReport.estimate(id,reference,resume===true));
          const documents=currentBatchSourceIds(run).map(sourceId=>domain.getDocument(sourceId));
          const items=domain.getState(id).codebookReview?.items;
          const contexts=await autoCodebook.materialContexts(id);
          const status=run.autoCodingTaskId&&['resume','retry-failed'].includes(action)?
            await autoCoding.readStatus(run.autoCodingTaskId,{researchRunId:id}):null;
          return send(estimateCoding(documents,run,{contexts,items,status,action}));
        }
        const codebookPath=/^\/api\/research-runs\/([a-f0-9-]{36})\/auto-codebook(\/preview)?$/.exec(pathname);
        if (codebookPath) {
          requireUi();
          const [,runId,preview]=codebookPath;
          if (req.method==='GET'&&!preview) return send(await autoCodebook.status(runId));
          if (req.method==='POST') {
            const input=await readJson(req,1024*1024);
            requireResearchAvailable(runId);
            if(preview)return send(await autoCodebook.preview(runId,input));
            return await streamProgress((progress,signal)=>{
              const execute=()=>autoCodebook.execute(runId,input,progress,signal);
              return input.action==='generate'?monitor.measure('codebook',{runId,mode:input.resumeReading?'resume':undefined},execute):execute();
            },'码本操作未能完成。');
          }
        }
        const versionPath=/^\/api\/research-runs\/([a-f0-9-]{36})\/codebook-version$/.exec(pathname);
        if (req.method==='POST'&&versionPath) {
          requireUi();
          return send(await autoWorkbench.switchVersion(versionPath[1],await readJson(req,4096),autoCodebook.hasOutstanding));
        }
        const historyPath=/^\/api\/research-runs\/([a-f0-9-]{36})\/coding-history$/.exec(pathname);
        if (req.method==='GET'&&historyPath) {
          requireUi();
          const {result,revision}=await taskCoding.history(historyPath[1],query.get('documentId'),pageNumber('offset',0,100000));
          return send(result,revision);
        }
        const layerPath=/^\/api\/research-runs\/([a-f0-9-]{36})\/coding-layer$/.exec(pathname);
        if (layerPath) {
          requireUi();
          const id=layerPath[1];
          if (req.method==='GET') {
            const {result,revision}=taskCoding.read(id);
            return send(result,revision);
          }
          if (req.method==='POST') {
            const {result,state}=await taskCoding.write(id,await readJson(req,24*1024));
            return send(result,state.project.revision);
          }
        }
        const coveragePath=/^\/api\/research-runs\/([a-f0-9-]{36})\/coverage$/.exec(pathname);
        if(req.method==='GET'&&coveragePath){
          const run=research.read(coveragePath[1]),state=domain.getState(coveragePath[1]);
          const known=new Set(state.documents.map(doc=>doc.id));
          if(run.protocol.sourceIds.some(id=>!known.has(id)))throw fail('RESEARCH_SCOPE_CHANGED','研究范围内有资料已从项目移除。',409);
          const offset=pageNumber('offset',0,10000),limit=pageNumber('limit',30,100);
          if(!limit)throw fail('INVALID_PAGE','每页至少一个编码。');
          const result=codeCoverage(state,run.protocol.sourceIds,{offset,limit});
          return json(res,200,{ok:true,result,revision:state.project.revision});
        }
        const runPath=/^\/api\/research-runs\/([a-f0-9-]{36})$/.exec(pathname);
        if(req.method==='GET'&&runPath){
          const result=research.read(runPath[1]);
          return json(res,200,{ok:true,result,revision:result.revision});
        }
        if(req.method==='DELETE'&&runPath){
          requireUi();
          return send(await autoWorkbench.removeResearchRun(runPath[1],await readJson(req,4096)));
        }
        const aiReportPath=/^\/api\/research-runs\/([a-f0-9-]{36})\/ai-report(?:\/(export|receipt|pause|resume|discard))?$/.exec(pathname);
        if(aiReportPath){
          requireUi();
          const [,id,operation]=aiReportPath;
          if(req.method==='GET'&&!operation) return send(await aiReport.get(id));
          if(req.method==='POST'&&(!operation||operation==='resume')) {
            const body=await readJson(req,operation==='resume'?160*1024:64*1024);
            requireResearchAvailable(id);
            await requireAssistantCodingReview(research.read(id));
            return send(await monitor.measure('report',{runId:id,mode:operation??'start'},()=>aiReport.generate(id,body,undefined,operation==='resume')));
          }
          if(req.method==='POST'&&operation==='pause')return send(await aiReport.pause(id));
          if(req.method==='POST'&&operation==='discard')return send(await aiReport.discard(id));
          if(req.method==='POST'&&operation==='receipt') {
            requireResearchAvailable(id);
            return send(await aiReport.reconcile(id));
          }
          if(req.method==='POST'&&operation==='export'){
            const {draftId,expectedRevision,format}=await readJson(req,4096);
            if(!['docx','zip'].includes(format)){
              throw fail('INVALID_EXPORT_SELECTION','请选择 Word 或 ZIP。');
            }
            const captured=await aiReport.capture(id,draftId,expectedRevision);
            const {exportResearchToolkit}=await import('./toolkit.mjs');
            const result=await exportResearchToolkit({dataDir,...captured,packageScope:'reader'});
            const files=['研究分析报告.docx','报告引文索引.csv'];
            const bytes=format==='zip'?await import('./auto-coding-zip.mjs').then(m=>m.zipReaderToolkit(result,files)):
              await readFile(result.files.find(item=>item.name===files[0]).path);
            res.writeHead(200,{'Content-Type':format==='zip'?'application/zip':
              'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
              'Content-Length':bytes.byteLength,'Cache-Control':'no-store'});
            return res.end(bytes);
          }
        }
        const desktopPath=/^\/api\/research-runs\/([a-f0-9-]{36})\/desktop-delivery$/.exec(pathname);
        if(req.method==='POST'&&desktopPath){
          requireUi();
          const {expectedRevision}=await readJson(req,4096);
          const run=research.read(desktopPath[1]);
          if(!chatDesktopDir||!run.protocol.desktopDelivery||run.stage!=='ready') throw fail('DESKTOP_UNAVAILABLE','请先确认启用桌面交付的研究报告。',403);
          const captured=research.capture(run.id,expectedRevision);
          const directory=resolve(dataDir,'research-delivery',domain.getProject().id+'-'+run.id+'-'+expectedRevision);
          if (!desktopInFlight.has(directory)) {
            const job=mkdir(directory,{recursive:true,mode:0o700}).then(()=>
              deliverResearchDesktop({directory,captured,projectName:run.title,desktopDir:chatDesktopDir}));
            desktopInFlight.set(directory,job);
            job.finally(()=>desktopInFlight.delete(directory)).catch(()=>{});
          }
          return send(await desktopInFlight.get(directory),expectedRevision);
        }
        const qualityPath=/^\/api\/research-runs\/([a-f0-9-]{36})\/quality$/.exec(pathname);
        if(req.method==='GET'&&qualityPath){
          requireUi();
          const id=qualityPath[1],state=domain.getState(id),run=research.read(id,state);
          if(!run.isolatedCodebook||!run.protocol.assistant)throw fail('RESEARCH_SCOPE_INVALID','请选择独立助手任务。',409);
          const result=await researchQuality({run,state,domain,autoCoding});
          const coding=result.retryable&&run.autoCodingTaskId?await autoWorkbench.status(run.autoCodingTaskId,id):null;
          const current=domain.getProject();
          if(current.id!==state.project.id||current.revision!==state.project.revision)throw fail('REVISION_CONFLICT','资料已变化，请刷新复核。',409);
          return send({...result,retryable:result.retryable&&['windows-complete','awaiting-review'].includes(coding?.stage)&&!run.archived&&run.stage!=='ready'&&!aiReport.isActive(current.id,id)},current.revision);
        }
        const appendPath=/^\/api\/research-runs\/([a-f0-9-]{36})\/append-sources$/.exec(pathname);
        if(req.method==='POST'&&appendPath){
          requireUi();
          requireResearchAvailable(appendPath[1]);
          if(aiReport.isActive(domain.getProject().id,appendPath[1]))throw fail('RESEARCH_RUN_BUSY','请等报告分析结束后再追加。',409);
          const body=await readJson(req,32*1024);
          if(Object.keys(body).some(key=>!['expectedRevision','requestId','sourceIds'].includes(key)))throw fail('INVALID_RESEARCH_INPUT','追加资料请求含未知字段。');
          const result=await research.appendSources({...body,id:appendPath[1]},{channel:'ui',actor:'本机用户'},async run=>{
            const progress=await autoCoding.readProgress(run.autoCodingTaskId);
            const status=await autoWorkbench.status(run.autoCodingTaskId,run.id);
            return status?.stage==='windows-complete'&&!['running','reconcile'].includes(status.reportStatus)?progress:null;
          });
          return json(res,200,{ok:true,result,revision:result.revision});
        }
        const scopePath=/^\/api\/research-runs\/([a-f0-9-]{36})\/scope$/.exec(pathname);
        if(req.method==='POST'&&scopePath){
          requireUi();
          const body=await readJson(req,4096);
          if(Object.keys(body).some(key=>!['expectedRevision','requestId'].includes(key)))throw fail('INVALID_RESEARCH_INPUT','修订资料范围请求含未知字段。');
          const result=await research.repairScope({...body,id:scopePath[1]},{channel:'ui',actor:'本机用户'});
          return json(res,200,{ok:true,result,revision:result.revision});
        }
        if(req.method==='POST'&&(pathname==='/api/research-runs'||runPath)){
          const body=await readJson(req,1024*1024);
          const context={channel:ui?'ui':'agent',actor:ui?'本机用户':'DSH AI'};
          if(runPath&&body.id!==undefined&&body.id!==runPath[1])throw fail('INVALID_RESEARCH_INPUT','任务ID与URL不一致。');
          if (ui&&runPath&&body.stage==='ready') {
            const previous=research.read(runPath[1]);
            if (previous.stage!=='ready') await requireAssistantCodingReview(previous);
          }
          const result=runPath?await research.update({...body,id:runPath[1]},context):await research.create(body,context);
          return send(result);
        }
        if(req.method==='POST'&&pathname==='/api/toolkits/choose-directory'){
          requireUi();
          const {chooseExportDirectory}=await import('./toolkit-directory.mjs');
          return send({directory:await chooseExportDirectory()});
        }
        if(req.method==='POST'&&(pathname==='/api/toolkits/export'||pathname==='/api/toolkits/zip')){
          const zip=pathname==='/api/toolkits/zip';
          if(zip)requireUi();
          const body=await readJson(req,512*1024);
          const {outputDirectory,...options}=body;
          const {names,...inputs}=body;
          if(outputDirectory!==undefined)requireUi();
          if(ui&&!zip&&(typeof outputDirectory!=='string'||!outputDirectory.trim())){
            throw fail('INVALID_TOOLKIT_DIRECTORY','请先选择研究包的保存位置。');
          }
          const parsed=exportToolkitSchema.safeParse(zip?inputs:options);
          if(!parsed.success)throw fail('INVALID_RESEARCH_INPUT','导出须提供runId与当前expectedRevision。');
          const {runId,expectedRevision,visualizations,reportStyle,packageScope}=parsed.data;
          if(zip && (packageScope!=='reader'||!Array.isArray(names)||names.length!==2||
              !names.includes('研究分析报告.docx')||!names.includes('报告引文索引.csv'))){
            throw fail('INVALID_EXPORT_SELECTION','请选择研究报告和引文索引。');
          }
          if(outputDirectory!==undefined&&typeof outputDirectory!=='string')throw fail('INVALID_TOOLKIT_DIRECTORY','请填写文件夹路径。');
          const captured=research.capture(runId,expectedRevision),key=JSON.stringify([captured.portable.project.id,runId,expectedRevision,visualizations??[],reportStyle,packageScope,outputDirectory]);
          if(!exportsInFlight.has(key)){
            const promise=import('./toolkit.mjs').then(({exportResearchToolkit})=>exportResearchToolkit({dataDir,...captured,visualizations,reportStyle,packageScope,outputDirectory}));
            exportsInFlight.set(key,promise);promise.finally(()=>exportsInFlight.delete(key)).catch(()=>{});
          }
          const result=await exportsInFlight.get(key);
          if(zip){
            const {zipReaderToolkit}=await import('./auto-coding-zip.mjs');
            const bytes=await zipReaderToolkit(result,names).catch(error=>{
              throw fail(error.code||'INVALID_EXPORT_SELECTION',error.message,
                error.code==='AUTO_CODING_EXPORT_TOO_LARGE'?413:409);
            });
            res.writeHead(200,{'Content-Type':'application/zip','Content-Length':bytes.byteLength,'Cache-Control':'no-store'});
            return res.end(bytes);
          }
          return json(res,200,{ok:true,result,revision:expectedRevision});
        }
        if(req.method==='GET'&&pathname==='/api/approvals')return json(res,200,{ok:true,result:{items:workflow.list()},revision:domain.getProject().revision});
        if(req.method==='GET'&&pathname==='/api/undo-info')return json(res,200,{ok:true,result:domain.getUndoInfo(),revision:domain.getProject().revision});
        if(req.method==='GET'&&pathname==='/api/audit')return json(res,200,{ok:true,result:domain.getAudit({offset:pageNumber('offset',0,1000000),limit:pageNumber('limit',30,100)}),revision:domain.getProject().revision});
        if(req.method==='GET'&&pathname==='/api/review'){
          const current=domain.getState(researchScope(query.get('researchRunId'))),codeId=query.get('codeId'),scope=query.get('scope')??'configured',term=(query.get('text')??'').toLocaleLowerCase();
          if(!['direct','aggregate','configured'].includes(scope))throw fail('INVALID_SCOPE','编码范围无效。');
          const offset=pageNumber('offset',0,100000),limit=pageNumber('limit',30,100),included=new Set();
          if(limit<1)throw fail('INVALID_PAGE','每页至少返回一条。');
          if(codeId){
            const code=current.codes.find(c=>c.id===codeId);if(!code)throw fail('CODE_NOT_FOUND','找不到编码。',404);included.add(codeId);
            if(scope==='aggregate'||(scope==='configured'&&code.aggregate)){let changed=true;while(changed){changed=false;for(const item of current.codes)if(included.has(item.parentId)&&!included.has(item.id)){included.add(item.id);changed=true;}}}
          }
          const docs=new Map(),codes=new Map(current.codes.map(c=>[c.id,c]));
          const items=current.codings.filter(c=>!codeId||included.has(c.codeId)).map(c=>{
            let doc=docs.get(c.documentId);if(!doc){doc=domain.getDocument(c.documentId);docs.set(doc.id,doc);}
            const quote=doc.text.slice(c.start,c.end),before=doc.text.slice(Math.max(0,c.start-100),c.start),after=doc.text.slice(c.end,c.end+100);
            return {...c,documentName:doc.name,codeName:codes.get(c.codeId)?.name??'',quote,before,after,contextBefore:before,contextAfter:after,sha256:doc.sha256};
          }).filter(c=>!term||(c.quote+' '+c.memo+' '+c.documentName).toLocaleLowerCase().includes(term));
          return json(res,200,{ok:true,result:{items:items.slice(offset,offset+limit),total:items.length,offset,limit,hasMore:offset+limit<items.length,nextOffset:offset+limit<items.length?offset+limit:null},revision:current.project.revision});
        }
        if(req.method==='GET'&&pathname==='/api/evidence'){
          const doc=domain.getDocument(query.get('documentId')),start=pageNumber('start',0,doc.length),end=pageNumber('end',doc.length,doc.length);
          if(start>=end||end-start>100000)throw fail('INVALID_RANGE','证据范围须非空且不超过100000 UTF-16单元。');
          for(const pos of [start,end])if(pos>0&&pos<doc.text.length&&/[\uD800-\uDBFF]/.test(doc.text[pos-1])&&/[\uDC00-\uDFFF]/.test(doc.text[pos]))throw fail('SPLIT_SURROGATE','证据范围不能拆开Unicode代理对。');
          if(query.has('expectedSha256')&&query.get('expectedSha256')!==doc.sha256)throw fail('DOCUMENT_CHANGED','原文版本不一致。',409);
          return json(res,200,{ok:true,result:{documentId:doc.id,name:doc.name,start,end,quote:doc.text.slice(start,end),sha256:doc.sha256,originalSha256:doc.originalSha256??null,...(doc.importedTextSha256?{importedTextSha256:doc.importedTextSha256}:{}),extraction:doc.extraction??null},revision:domain.getProject().revision});
        }
        if(req.method==='POST'&&pathname==='/api/document-edit/preview'){
          requireUi();
          const result=domain.previewDocumentEdit(await readJson(req,MAX_BODY));
          return json(res,200,{ok:true,result,revision:result.revision});
        }
        if(req.method==='GET'&&pathname.startsWith('/api/originals/')){
          requireUi();const id=pathname.slice('/api/originals/'.length);if(!id||id.includes('/'))throw fail('INVALID_ID','文档ID无效。');
          const original=domain.getOriginalDocument(id);
          res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':original.bytes.length,'Content-Disposition':`attachment; filename*=UTF-8''${encodeURIComponent(original.name)}`,'X-Content-Type-Options':'nosniff','Cache-Control':'no-store','X-Content-SHA256':original.sha256});return res.end(original.bytes);
        }
        if(req.method==='GET'&&pathname==='/api/export/file'){
          requireUi();
          const bytes=Buffer.from(JSON.stringify(domain.exportProject()),'utf8');
          res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Content-Length':bytes.length,'X-Content-Type-Options':'nosniff','Cache-Control':'no-store'});
          return res.end(bytes);
        }
        if(req.method==='POST'&&pathname==='/api/approvals'){
          if(!agent)throw fail('FORBIDDEN_CHANNEL','仅Agent通道可提交操作申请。',403);
          const body=await readJson(req,4*1024*1024+16384);
          if(Object.keys(body).some(k=>!['operations','title','requestId','expectedRevision'].includes(k)))throw fail('INVALID_REQUEST','申请含未知字段。');
          const result=await workflow.request(body);return send(result);
        }
        const approvalRecordPath=/^\/api\/approvals\/([a-f0-9-]{36})(\/renew)?$/.exec(pathname);
        if(approvalRecordPath){
          const [,id,renew]=approvalRecordPath;
          if(req.method==='GET'&&!renew)return json(res,200,{ok:true,result:workflow.getApproval(id),revision:domain.getProject().revision});
          if(req.method==='POST'&&renew){
            if(!agent)throw fail('FORBIDDEN_CHANNEL','仅 Agent 可提交续期申请。',403);
            const body=await readJson(req,16384);
            if(Object.keys(body).length!==1||!Number.isSafeInteger(body.expectedRevision)||body.expectedRevision<0)throw fail('INVALID_REQUEST','续期必须提供当前 expectedRevision。');
            const result=await workflow.renew(id,body.expectedRevision);
            return send(result);
          }
        }
        const approvalPath=/^\/api\/approvals\/([a-f0-9-]{36})\/(approve|reject|execute)$/.exec(pathname);
        if(req.method==='POST'&&approvalPath){
          const [,id,action]=approvalPath,body=await readJson(req,16384);
          if(Object.keys(body).some(k=>!['expectedRevision'].includes(k)))throw fail('INVALID_REQUEST','审核请求含未知字段。');
          let result;
          if(action==='execute'){if(!agent)throw fail('FORBIDDEN_CHANNEL','获批操作由Agent执行通道提交。',403);result=await workflow.execute(id);}
          else {requireUi();result=action==='approve'?await workflow.approve(id,body.expectedRevision):await workflow.reject(id);}
          const state=domain.getState();
          return json(res,200,{ok:true,result,revision:state.project.revision,state});
        }
        if(req.method==='GET'){
          let result;
          if(pathname==='/api/state'){
            const snapshot=domain.getState();
            return send(snapshot,snapshot.project.revision);
          }
          else if(pathname==='/api/project-identity')result=workflow.projectIdentity();
          else if(pathname==='/api/analysis-snapshot')result=domain.getAnalysisSnapshot(researchScope(query.get('researchRunId')));
          else if(pathname.startsWith('/api/documents/')){
            const id=pathname.slice('/api/documents/'.length);if(!id||id.includes('/'))throw fail('INVALID_ID','文档 ID 无效。');
            result=domain.getDocument(id);
            if(!ui){delete result.formatting;delete result.formattingHash;}
          } else if(pathname==='/api/export')result=domain.exportProject();
          else throw fail('NOT_FOUND','接口不存在。',404);
          return send(result);
        }
        if(req.method==='POST'&&pathname==='/api/visualizations'){
          const body=await readJson(req,512*1024);
          const runId=researchScope(body.researchRunId);
          const {researchRunId:_scope,...optionsInput}=body;
          const parsed=visualizationSchema.safeParse(optionsInput);
          if(!parsed.success)throw fail('INVALID_QUERY',parsed.error.issues.map(i=>`${i.path.join('.')}: ${i.message}`).join('; '));
          const options=parsed.data,snapshot=domain.getAnalysisSnapshot(runId);
          const build=['wordcloud','wordtree'].includes(options.kind)?buildWordVisualization:['treemap','sunburst','comparison','explore'].includes(options.kind)?buildStructureVisualization:options.kind==='cluster'?buildClusterVisualization:buildMapVisualization;
          const result=build(snapshot,options);
          if(Buffer.byteLength(JSON.stringify(result),'utf8')>4*1024*1024)throw fail('VISUALIZATION_TOO_LARGE','图示及证据超过 4 MiB；请缩小资料或编码范围后重试。',413);
          return json(res,200,{ok:true,result,revision:snapshot.project.version});
        }
        if(req.method==='POST'&&pathname==='/api/search'){
          const body=await readJson(req,512*1024);
          if(Object.keys(body).some(key=>!['text','sourceIds','caseSensitive'].includes(key)))throw fail('INVALID_QUERY','全文检索请求含未知字段。');
          const {matches,...search}=searchSnapshot(domain.getAnalysisSnapshot(),body);
          return json(res,200,{ok:true,result:{...search,matches:matches.slice(0,200),matchesTotal:matches.length},revision:search.project.version});
        }
        if(req.method==='POST'&&pathname==='/api/analysis'){
          const body=await readJson(req,MAX_BODY);
          if(Object.keys(body).some(k=>!['query','table','chart','metric','title','includeCsv','csvTable','researchRunId'].includes(k)))throw fail('INVALID_REQUEST','分析请求含未知字段。');
          if(body.query!==undefined&&(!body.query||typeof body.query!=='object'||Array.isArray(body.query)))throw fail('INVALID_QUERY','query 必须是对象。');
          const tableName=body.table??'sourceCode';if(!['sourceCode','caseCode','cooccurrence'].includes(tableName))throw fail('INVALID_TABLE','table 仅支持 sourceCode、caseCode 或 cooccurrence。');
          const report=analyzeSnapshot(domain.getAnalysisSnapshot(researchScope(body.researchRunId)),body.query??{});
          const exportCsv=()=>{
            const csv=reportToCsv(report,{table:body.csvTable??'codeStats'});
            if(Buffer.byteLength(csv,'utf8')>16*1024*1024)throw fail('CSV_TOO_LARGE','CSV 超过 16 MiB，请缩小资料/编码范围后重试。',413);
            return '\ufeff'+csv;
          };
          if(body.includeCsv&&body.chart===null){
            return json(res,200,{ok:true,result:{csv:exportCsv()},revision:report.manifest.project.version});
          }
          const table=report[tableName];
          if(table.rows.length>100||table.columns.length>50)throw fail('MATRIX_TOO_LARGE','矩阵超过 100 行或 50 列；请用 CSV 导出完整表。',413);
          const counts=(cell)=>({referenceCount:cell.referenceCount,sourceCount:cell.sourceCount,caseCount:cell.caseCount,coveredUnits:cell.coveredUnits,eligibleUnits:cell.eligibleUnits,coverage:cell.coverage});
          const result={manifest:{analysisVersion:report.manifest.analysisVersion,project:report.manifest.project,snapshotSha256:report.manifest.snapshotSha256,querySha256:report.manifest.querySha256,resultSha256:report.manifest.resultSha256,query:report.manifest.query,rules:report.manifest.rules,warnings:report.manifest.warnings},totals:{...report.totals,referenceCount:report.manifest.includedReferenceIds.length},codeStats:report.codeStats.slice(0,200).map(item=>({codeId:item.codeId,name:item.name,scope:item.scope,includedCodeCount:item.includedCodeIds.length,direct:counts(item.direct),aggregate:counts(item.aggregate),selected:counts(item.selected)})),codeStatsTotal:report.codeStats.length,table:{name:tableName,metric:table.metric??null,mode:table.mode??null,rows:table.rows,columns:table.columns,cells:table.cells.map(row=>row.map(cell=>tableName==='cooccurrence'?{value:cell.value,overlapUnits:cell.overlapUnits}:counts(cell)))},matches:report.matches.slice(0,200),matchesTotal:report.matches.length,charts:{}};
          if(body.chart==='bar'||body.chart==='both')result.charts.bar=renderBarChart(report,{metric:body.metric??'sourceCount',...(body.title?{title:body.title}:{})});
          if(body.chart==='heatmap'||body.chart==='both')result.charts.heatmap=renderHeatmap(report,{table:tableName,metric:body.metric,title:body.title??'编码矩阵'});
          if(body.includeCsv)result.csv=exportCsv();
          return json(res,200,{ok:true,result,revision:report.manifest.project.version});
        }
        if(req.method==='POST'&&['/api/action','/api/agent-action','/api/import-project'].includes(pathname)){
          const channel=pathname==='/api/agent-action'?'agent':'ui';
          if((channel==='ui'&&!ui)||(channel==='agent'&&!agent))throw fail('FORBIDDEN_CHANNEL','此令牌不能使用该操作通道。',403);
          let body=await readJson(req,pathname==='/api/import-project'?65*1024*1024:MAX_BODY);
          let sourceFileSha256;
          if(pathname==='/api/import-project'){
            if(Object.keys(body).some(k=>!['project','expectedRevision','requestId','sourceFileSha256'].includes(k)))throw fail('INVALID_REQUEST','项目导入请求含未知字段。');
            if(!body.project||typeof body.project!=='object'||Array.isArray(body.project))throw fail('INVALID_PROJECT','project 必须是导出的项目对象。');
            sourceFileSha256=body.sourceFileSha256;
            if(sourceFileSha256!==undefined&&(typeof sourceFileSha256!=='string'||!(/^[a-f0-9]{64}$/).test(sourceFileSha256)))throw fail('INVALID_REQUEST','项目文件指纹无效。');
            body={action:'import_project',payload:{project:body.project},expectedRevision:body.expectedRevision,requestId:body.requestId};
          }
          if(Object.keys(body).some(k=>!['action','payload','expectedRevision','requestId'].includes(k)))throw fail('INVALID_REQUEST','请求含未知字段。');
          if(typeof body.action!=='string'||!body.action||body.action.length>64)throw fail('INVALID_ACTION','action 必须为有效动作名。');
          if(body.payload!==undefined&&(!body.payload||typeof body.payload!=='object'||Array.isArray(body.payload)))throw fail('INVALID_PAYLOAD','payload 必须是对象。');
          if(body.expectedRevision!==undefined&&(!Number.isInteger(body.expectedRevision)||body.expectedRevision<0))throw fail('INVALID_REVISION','expectedRevision 必须是非负整数。');
          if(body.requestId!==undefined&&(typeof body.requestId!=='string'||body.requestId.length<1||body.requestId.length>200))throw fail('INVALID_REQUEST_ID','requestId 必须为 1 到 200 字符。');
          if(scopedWorkbench&&channel==='ui'&&(projectCodingActions.has(body.action)||
            (body.action==='transaction'&&Array.isArray(body.payload?.actions)&&body.payload.actions.some(item=>projectCodingActions.has(item?.action))))){
            throw fail('RESEARCH_SCOPE_REQUIRED','请先创建研究项目',409);
          }
          const dispatched=await workflow.runMutation(body.action,body.payload||{},{channel,actor:channel==='ui'?'本机用户':'DSH AI',expectedRevision:body.expectedRevision,requestId:body.requestId,sourceFileSha256});
          const state=dispatched.state||domain.getState();
          if(channel==='agent'&&body.action==='submit_codebook_review')return json(res,200,{ok:true,result:summarizeCodebookReview(dispatched.result),revision:state.project.revision});
          return json(res,200,{ok:true,result:dispatched.result,revision:state.project.revision,state});
        }
        throw fail('METHOD_NOT_ALLOWED','该接口不支持此方法。',405);
      }
      if(req.method!=='GET'&&req.method!=='HEAD')throw fail('METHOD_NOT_ALLOWED','静态资源仅支持 GET/HEAD。',405);
      if(pathname.includes('\0')||pathname.includes('\\')||pathname.split('/').includes('..'))throw fail('INVALID_PATH','禁止访问应用目录之外的路径。',403);
      const requested=pathname==='/'?'index.html':pathname.replace(/^\/+/, '');
      const target=resolve(uiDir,requested);
      if(target!==uiDir&&!target.startsWith(uiDir+sep))throw fail('INVALID_PATH','禁止访问应用目录之外的路径。',403);
      let canonical,rootCanonical;
      try{[canonical,rootCanonical]=await Promise.all([realpath(target),realpath(uiDir)]);}catch{throw fail('NOT_FOUND','资源不存在，请先构建界面。',404);}
      if(canonical!==rootCanonical&&!canonical.startsWith(rootCanonical+sep))throw fail('INVALID_PATH','禁止访问应用目录之外的路径。',403);
      if(!(await stat(canonical)).isFile())throw fail('NOT_FOUND','资源不存在。',404);
      const content=await readFile(canonical);
      res.writeHead(200,{'Content-Type':MIME[extname(canonical)]||'application/octet-stream','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors ${FRAME_ANCESTORS}; base-uri 'none'`,'Referrer-Policy':'no-referrer'});
      res.end(req.method==='HEAD'?undefined:content);
    }catch(error){
      const clientError=typeof error.code==='string'&&/^(INVALID_|UNSUPPORTED_|ANALYSIS_|STALE_|SNAPSHOT_|CHART_|CSV_|MATRIX_)/.test(error.code);
      const status=Number.isInteger(error.status)&&error.status>=400&&error.status<600?error.status:(clientError?400:500);
      if(status===500)process.stderr.write(`[server] ${error.stack||error}\n`);
      if(!res.headersSent)json(res,status,{ok:false,error:{code:error.code||'INTERNAL_ERROR',message:status===500?'内部服务错误，请查看本机服务日志。':error.message}});
      else res.end();
    }
  }));
  server.requestTimeout=30000;server.headersTimeout=15000;
  try{
    await new Promise((resolveListen,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolveListen);});
    runtime.port=server.address().port;
    const temp=runtimePath+`.${process.pid}.${randomBytes(12).toString('hex')}.tmp`;
    await writeFile(temp,JSON.stringify(runtime,null,2),{mode:0o600,flag:'wx'});await rename(temp,runtimePath);
  }catch(error){server.close();domain.close();throw error;}
  const close=()=>{
    if(closePromise)return closePromise;
    closePromise=(async()=>{
    const stopAutoCoding=Promise.all([autoWorkbench.close(),aiReport.close()]);
    await new Promise(resolveClose=>{server.close(resolveClose);server.closeIdleConnections?.();});
    await stopAutoCoding;
    await chatResearch?.close();
    await monitor.flush();
    await workflow.close();domain.close();
    try{const current=JSON.parse(await readFile(runtimePath,'utf8'));if(current.pid===process.pid&&sameToken(current.agentToken,runtime.agentToken))await unlink(runtimePath);}catch(e){if(e.code!=='ENOENT')process.stderr.write(`[shutdown] ${e.message}\n`);}
    })();return closePromise;
  };
  return {server,domain,workflow,research,autoCoding,autoCodebook,runtime,port:runtime.port,url:`http://127.0.0.1:${runtime.port}/`,close};
}

if(isMainModule(import.meta.url)) {
  try{
    if (!process.connected || process.env.CYTISUS_DSH_AI_URL!==IPC_URL) throw fail('DSH_REQUIRED','请通过 DSH 插件启动工作台。',403);
    const args=parseArgs(process.argv.slice(2));
    const app=await startServer({...args,chatDesktopDir:process.env.CYTISUS_DSH_DESKTOP_DIR});
    process.stdout.write(JSON.stringify({url:app.url,port:app.port})+'\n');
    const shutdown=()=>app.close().then(()=>process.exit(0),e=>{process.stderr.write(e.message+'\n');process.exit(1);});
    for(const signal of ['SIGINT','SIGTERM'])process.once(signal,shutdown);
    if(process.env.CYTISUS_DSH_AI_URL===IPC_URL){
      if(process.connected)process.once('disconnect',shutdown);
      else await shutdown();
    }
  }catch(error){
    process.stderr.write(`${error.code||'START_FAILED'}: ${error.message}\n`);process.exitCode=1;
    if(process.connected&&process.env.CYTISUS_DSH_AI_URL===IPC_URL)process.disconnect();
  }
}
