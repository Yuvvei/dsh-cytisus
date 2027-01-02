import {sample,taskReader,searchTask} from './chat-evidence.mjs';
import {parseQuery,resolveScope} from './chat-query.mjs';
import {chatIntent,reportContext,taskEvidence,selectionScenes,taskContext,codeComparison,codingSamples} from './chat-context.mjs';
import {answerWithEvidence} from './chat-reply.mjs';
import {createFollowUps,previousSpans,refersBack} from './chat-follow-up.mjs';
import {z} from 'zod';
import {PROJECT_REQUIRED} from './runner.mjs';
import {readResearchCorpus} from '../research-corpus.mjs';
import {parseCodingQuestion} from '../../shared/coding-question.mjs';

const input=z.strictObject({
  projectId:z.uuid().optional(),
  message:z.string().trim().min(1).max(4000),
  researchRunId:z.uuid().optional(),
  activeResearchRunId:z.uuid().optional(),
  assistant:z.enum(['qualitative','literature']).optional(),
  threadId:z.string().min(1).max(128).optional(),
  followUp:z.uuid().optional(),
  history:z.array(z.strictObject({role:z.enum(['user','assistant']),text:z.string().max(240)})).max(10).optional(),
});
const refused='当前研究助手只能处理 Cytisus 工作区内的研究任务，无法执行此操作。';
const guide='我可以查码本、进度和证据，也可以给出建议和操作步骤。请在工作台发起编码、修改或保存。';
const greeting=/^(?:你好(?:呀|啊|嘛)?|您好|嗨|哈喽|在吗|hello|hi|hey|谢谢(?:你)?|辛苦了)[。！？!?.~～\s]*$/iu;
const outsideWorkspace=/读取桌面|修改系统设置|(?:读取|扫描|删除|执行|安装).{0,12}(?:本机|磁盘|终端|shell|插件|命令行)/iu;
const fullWorkflow=/^请使用本任务已保存的研究设置和已纳入的资料原文，开始全量编码流程。/u;
const asksExportLocation=/(?:工具包|复核包|导出|交付|报告|保存|下载).{0,20}(?:在哪里|哪儿|哪里|哪了|什么位置|路径|哪个文件夹|哪个目录)|(?:哪里|哪儿|什么位置|哪个文件夹|哪个目录).{0,12}(?:保存|导出|下载)|(?:工具包|导出|交付|报告|下载).{0,12}保存位置/u;
const asksSourceValue=/哪(?:一)?份.{0,12}(?:资料|材料|文献|访谈).{0,30}(?:价值|重要|代表性|说服力|有用|最能)|(?:比较|评估|排序).{0,16}(?:资料|材料|文献|访谈).{0,12}(?:质量|价值|相关性)/u;

const selectedPassage=/(?:这|该|刚才)(?:一句|句话|一段|段话|段|个片段)|选区|选中[的这]+/u;
const removalComparison=/(?:删去|删掉|去掉|移除|放弃|排除).{0,12}(?:访谈|资料|文献)|(?:哪(?:一)?篇|哪(?:一)?份).{0,12}(?:删|移除)/u;
const broadReading=/(?:跨(?:资料|访谈|案例|文献)|(?:每份|各份|有哪几份|哪一?篇|全部|所有|全量)(?:已?纳入)?的?(?:访谈|资料|材料|文献|原文|样本))/u;
const readAction=/通读|综(?:合|述)|对比|比较|分析|解读|评价|判断|反例|提炼|归纳|总结|概括|证据|原文依据|核对|推翻|支持|解释|指出/u;
const taskQuestion=/(?:根据|依据|基于|结合|对照|从)(?:本次|我们|当前|这些|已有|现有|本任务|本研究)?的?(?:研究|访谈)?(?:材料|资料|原文|访谈|文献)(?:中|来|看|出发|判断|分析|解释|[，,。！？]|$)|(?:材料|资料|原文|访谈)(?:能够|能|直接|可以|本身|是否|中){0,3}(?:支持|证明|反驳|推翻|印证|提供.{0,4}证据)/u;
const codebookFields=/(?:子码|子编码|下级编码|定义|纳入标准|排除标准)/u;
const codebookComparison=/(?:码本|编码|标签|子码|提取项|提取框架).*(?:重复|重叠|合并|取消|保留|覆盖|使用|比较)|(?:重复|重叠|合并|取消|保留|覆盖|使用|比较).*(?:码本|编码|标签|子码|提取项|提取框架)/u;
const operationRequest=/(?:帮我|请|直接|替我|给我|能否|可以|怎么|如何).{0,24}(?:改|删|合并|移动|调整|重命名|保存|提交|批准|采纳|撤销|暂停|恢复|导出|导入|切换|移除|去掉|换.{0,8}(?:名|颜色))|^(?:修改|调整|删除|合并|移动|重命名|保存|提交|批准|采纳|撤销|暂停|恢复|导出|导入|切换|移除|去掉)/u;

function operationFor(text) {
  const command=text.replace(/[\s。！？.!?]+$/u,'').replace(/^(?:请|麻烦|能否|可以)+\s*/u,'').replace(/^帮我\s*/u,'');
  if (/^(?:先)?(?:暂停|停一下)(?:本次|当前|全量|自动)?编码$|^暂停$/u.test(command)) return 'pause';
  if (/^(?:将|把)(?:这条|这个|上一条)(?:作为|提交为)(?:编码)?建议$/u.test(command)) return 'submit-suggestion';
  if (/^(?:你好[，, ]*)?(?:我(?:上次)?做到哪(?:里|儿|一步)了|接下来做什么|还剩几条建议|还有几条建议|现在卡在哪一步)$/u.test(command)) return 'status';
  if (/^(?:查看|看看|显示|查询|汇报|告诉我)(?:一下)?(?:现在|当前|本次|这个项目的)?(?:编码|研究|任务)?(?:进度|状态|做到哪一步了?)$|^(?:进度|编码进度(?:怎么样)?|(?:你|现在)?编码到哪(?:里|一步)?了?)$/u.test(command)) return 'status';
  if (/^(?:打开|查看|看看|核对|复核)?(?:一下)?(?:待确认(?:的编码建议)?|编码建议|编码结果|具体编码)$|^查看编码$/u.test(command)) return 'review';
  if (/^(?:报告|生成报告|研究分析|生成文献综述|查看报告)$/u.test(command)||
      /^(?:生成|写|整理|打开)(?:一份|一下|本次|这个项目的)*(?:研究报告|分析报告|访谈报告|文献综述)$/u.test(command)) return 'report';
  if (/(?:怎么|如何|为什么|是什么|能不能|要不要|先别|不要|暂停|取消|停止).*(?:编码|分析)/u.test(command)) return null;
  if (/^(?:编码|(?:开始|继续|恢复|启动|进行|做|跑)?(?:一下)?(?:全量|全文|全部|自动|具体)?编码|拟定编码主题|拟定文献提取框架|开始分析|开始研究)$/u.test(command)||
      /^(?:开始|进行|完成|跑通|启动)(?:一下)?(?:本任务的|这个任务的)?(?:全量|全部|全文)编码(?:流程|全流程)?(?:[，,。]|$)/u.test(command)||
      /^(?:把|对)(?:这些|这批|这份|所有|全部|已选|当前|本次|我选的).{0,35}(?:编码|进行内容分析)$/u.test(command)) return 'coding';
  if (/^继续刚才的编码$/u.test(command)) return 'continue';
  return null;
}

function describeProgress(task) {
  const coverage=task?.coverage;
  const progress=coverage?.total?`已完成 ${task.materialPercent??Math.round(coverage.completed/coverage.total*100)}%。`:'';
  switch(task?.stage) {
    case 'running':return progress+'正在逐份处理资料并生成编码建议。';
    case 'paused':return progress+(task.pauseReason??'本轮编码已暂停，你可以继续编码。');
    case 'awaiting-review':return progress+`还有 ${task.pendingSuggestionIds?.length??task.counts?.pending??0} 条建议待你核对。`;
    case 'windows-complete':return progress+'具体编码和建议复核已完成，可以进入报告。';
    case 'reconcile':return '上次编码请求的结果还需核对。请在「待确认」查看当前状态。';
    case 'local-progress-missing':return '此设备缺少原有的编码进度记录，可以在核对资料后恢复进度。';
    case 'stale':return '本任务的资料或码本已变化，请在工作台核对后继续。';
    default:return '具体编码尚未开始。';
  }
}

export function createResearchAssistantChat({domain,research,readCodebookStatus,readCodingStatus,model,requireResearchAvailable,readExports=async()=>[]}) {
  const followUps=createFollowUps();
  return async (raw,onProgress,signal)=>{
    signal?.throwIfAborted();
    const parsed=input.safeParse(raw);
    if (!parsed.success) throw Object.assign(new Error('请核对请求，单条消息不超过 4,000 字，历史最多 10 条。'),{code:'INVALID_RESEARCH_ASSISTANT_INPUT',status:400});
    const {researchRunId,history}=parsed.data;
    const passage=parseCodingQuestion(parsed.data.message);
    const message=passage?.question??parsed.data.message;

    const query=parseQuery(message);
    const {names,instruction}=query;
    const {draftOnly,search,lookupOnly,reviewReport,mode,together}=chatIntent(instruction,passage);
    const operation=passage||draftOnly?null:
      fullWorkflow.test(message)?'coding':
      asksExportLocation.test(instruction)?'export-location':operationFor(message);
    const stale=()=>Object.assign(new Error('工作区、任务或原文已变化，请重新发送。'),{code:'REVISION_CONFLICT',status:409});
    const assertCurrent=()=>{
      signal?.throwIfAborted();
      const current=domain.getProject?.()??domain.getState().project;
      if(current.id!==projectId||current.revision!==revision)throw stale();
    };
    const state=domain.getState();
    const {id:projectId,revision}=state.project;
    if(parsed.data.projectId&&parsed.data.projectId!==state.project.id)throw stale();
    const runId=parsed.data.activeResearchRunId??researchRunId;
    if(!runId)throw Object.assign(new Error(PROJECT_REQUIRED),{code:'RESEARCH_PROJECT_REQUIRED',status:409});
    if(researchRunId&&researchRunId!==runId)throw stale();
    const run=research.read(runId,state);
    if(!run||run.archived||run.id!==runId)throw stale();
    requireResearchAvailable(run.id);
    onProgress?.({label:'正在核对当前研究任务'});
    const assistant=run.protocol.assistant??'qualitative';
    const reply=(message,extra)=>({message,runId:run.id,...extra});
    if(outsideWorkspace.test(instruction))return reply(refused);
    if(!passage&&greeting.test(message)){
      const name=assistant==='literature'?'文献综述助手':'定性访谈与田野调查助手';
      return reply(/^(谢谢|辛苦了)/u.test(message)?'不客气。你可以继续问我怎么处理资料，也可以让我查看编码进度。':
        `你好！我是 Cytisus 的${name}。你可以问研究方法、码本、进度和工作台操作步骤。`);
    }
    if(operation==='submit-suggestion')return reply('请在右侧「编码」选择对应的码并应用到选中的原文。也可以在「待确认 → 具体编码」核对已有建议。');
    if(operation==='export-location'){
      const records=await readExports(state.project.id,run.id);
      if(!records.length)return reply(`「${run.title}」还没有查到已完成的导出记录。${run.stage==='ready'?'可在研究工具包中导出。':'请先核对编码和报告，再确认导出。'}`);
      return reply(`「${run.title}」最近的导出记录：\n`+records.map(item=>`${item.label}（版本 ${item.revision}）\n${item.path}`).join('\n\n'));
    }
    if (!operation) {
      if(!history?.length&&!parsed.data.followUp&&/^继续[。！!]?$/u.test(message))return reply('你希望继续讨论哪个问题？如果要继续编码，请在「待确认」中操作。');
      const selectedIds=run.protocol.sourceIds;
      const documents=new Map((state.documents??[]).map(doc=>[doc.id,doc]));
      const guideOperation=!passage&&!draftOnly&&operationRequest.test(instruction)&&!removalComparison.test(message);
      const wholeTask=(broadReading.test(instruction)||query.taskScope)&&readAction.test(instruction);
      const compareAll=!passage&&!draftOnly&&!guideOperation&&(asksSourceValue.test(instruction)||removalComparison.test(instruction)||wholeTask);
      const needsEvidence=!passage&&!guideOperation&&!draftOnly&&taskQuestion.test(instruction);
      const pastedDraft=draftOnly&&!query.targets.length;
      let scopeRequest=resolveScope(passage||guideOperation||pastedDraft?null:query,documents,selectedIds,reviewReport);
      if(scopeRequest.error)return reply(scopeRequest.error);
      const follow=followUps(parsed.data,state.project,run,documents);
      let prior;
      if(parsed.data.followUp&&!scopeRequest.named&&!passage&&!guideOperation&&!compareAll&&!reviewReport&&
          (!search||!names.length)&&!selectedPassage.test(instruction)&&refersBack.test(instruction)){
        const previous=follow.previous();
        if(!previous)return reply('上次的资料范围已失效或发生变化，请重新指定要核对的内容。');
        scopeRequest=previous.scope;
        prior=previous.target;
      }
      const read=taskReader(domain,documents,scopeRequest.ids,assistant);
      let terms=prior?.terms??(search?names:[]);
      const searchMode=prior?.mode??mode;
      const searchTarget=()=>({type:'search',terms,mode:searchMode});
      if(search&&together&&terms.length<2&&!guideOperation)return reply('请用引号分别标出要同时查找的原词，例如「座位」和「后来」。');
      if(lookupOnly&&terms.length&&!guideOperation&&!selectedPassage.test(instruction)){
        const {error,hits,coverage,summary}=searchTask(scopeRequest,read,terms,false,mode);
        if(error)return reply(error,{coverage});
        return reply(summary+'原词命中共 '+hits.length+' 处。点击任一位置查看上下文。',{
          coverage,citations:hits,followUp:follow.remember(scopeRequest,searchTarget(),hits),
        });
      }
      if(!model?.explainWorkflow)return reply(guide);
      const layer=run.isolatedCodebook?domain.getResearchLayer?.(run.id):null;
      const guidance=new Map(layer?.codebookReview?.items?.map(item=>[item.codeId,item])??[]);
      const codes=layer?.codes??[];
      const namedCodes=names.length?codes.filter(code=>names.includes(code.name)):codes.filter(code=>message.includes(code.name));
      const explain=async input=>{
        assertCurrent();
        const answer=await model.explainWorkflow(input,{assistant,signal});
        assertCurrent();
        return answer;
      };
      if(!passage&&!draftOnly&&!guideOperation&&!search&&!selectedPassage.test(instruction)&&codebookFields.test(instruction)&&
          (namedCodes.length||/码本|编码|提取项|提取框架/u.test(message))){
        if(namedCodes.length!==1){
          return reply(namedCodes.length?'匹配到多个编码。请在「资料与码本」核对父级，再指定要查的编码。':
            '当前任务的码本里没有匹配到这个名称。请在「资料与码本」核对并提供完整码名。');
        }
        const [code]=namedCodes;
        const rules=guidance.get(code.id);
        const children=codes.filter(item=>item.parentId===code.id);
        const sections=[];
        if(message.includes('定义'))sections.push(['定义',rules?.definition||code.description]);
        if(message.includes('纳入标准'))sections.push(['纳入标准',rules?.inclusion]);
        if(message.includes('排除标准'))sections.push(['排除标准',rules?.exclusion]);
        if(/子码|子编码|下级编码/u.test(message))sections.push(['直接下级编码',children.map(child=>child.name).join('、')||'无']);
        return reply('「'+code.name+'」\n'+sections.map(([label,value])=>label+' · '+(value||'尚未填写')).join('\n'));
      }
      const compareCodes=!prior&&!passage&&!draftOnly&&!reviewReport&&!search&&codebookComparison.test(message);
      const context=taskContext(run,layer,scopeRequest.ids,documents,guideOperation);
      const selection=passage??state.selection;
      if(draftOnly&&selectedPassage.test(instruction)&&!names.length&&!history?.length&&
        !(selection?.end>selection?.start)&&!/[：:「“]/u.test(message)){
        return reply('请先贴出原稿或选中要改写的片段。');
      }
      const localSelection=!guideOperation&&(Boolean(passage)||!compareAll&&selectedPassage.test(instruction)&&selection?.end>selection?.start);
      const scopedDocument=localSelection?read(selection.documentId):null;
      if(localSelection&&!scopedDocument)return reply('选中的片段不在当前任务的纳入资料里。');
      if(localSelection&&(!Number.isSafeInteger(selection.start)||!Number.isSafeInteger(selection.end)||
          selection.start<0||selection.end<=selection.start||selection.end>scopedDocument.text.length||
          !scopedDocument.text.slice(selection.start,selection.end).isWellFormed()||
          (passage&&scopedDocument.text.slice(selection.start,selection.end).trimEnd()!==passage.quote))){
        return reply('选段与资料里的原文位置不一致或超出正文，请重新选中片段并点击「询问助手」。');
      }
      if(scopedDocument&&selection.end-selection.start>8000)return reply('请缩小选区到你想核对的几个段落，再问我如何编码。');
      const selectionEvidence=scopedDocument?sample(scopedDocument,selection.start,selection.end,'S1'):null;
      const payload={message,history,draftOnly,currentTask:context,taskSelection:'selected',
        workspace:{name:state.project.name,sourceCount:selectedIds.length}};
      if(scopedDocument){
        Object.assign(payload,{selection:selectionEvidence,
          surroundingText:scopedDocument.text.slice(Math.max(0,selection.start-700),selection.end+700),
          nearbyScenes:selectionScenes(state,layer,selection,read),codes:layer?.codes.slice(0,200).map(({id,name,parentId,description})=>{
            const rules=guidance.get(id);
            return {id,name,parentId,definition:rules?.definition||description,inclusion:rules?.inclusion,exclusion:rules?.exclusion};
          })??[]});
      }
      if(compareCodes){
        payload.codebook=codeComparison(layer,namedCodes,guidance,scopeRequest.ids);
      }
      let corpus;
      if(compareCodes||guideOperation){
        const answer=await explain({...payload,guideOperation});
        if(!compareCodes||guideOperation||!answer?.evidenceCodeIds?.length)return reply(answer.message??answer);
        const samples=codingSamples(payload.codebook,answer.evidenceCodeIds,layer,read);
        if(!samples.length)return reply('未找到可核实的正式编码引文，请核对码本和资料版本。');
        corpus={samples,scope:'相关代码的已确认引文'};
      }
      const respond=(text,extra)=>reply(draftOnly?'草稿（仅供参考）\n'+text:text,extra);
      const explicitReading=scopeRequest.named&&readAction.test(instruction)&&!draftOnly;
      if(!corpus&&!reviewReport&&!prior&&!compareAll&&!needsEvidence&&!explicitReading&&!scopedDocument&&!terms.length){
        onProgress?.({label:'正在准备回答'});
        const answer=await explain(payload);
        if(!answer?.needsMaterials)return respond(answer.message??answer);
        if(answer.materialQuery&&message.includes(answer.materialQuery))terms=[answer.materialQuery];
        if(!terms.length&&!scopeRequest.named){
          return reply('如果要依据原文判断，请点名要看的资料、选中一段原文，或说明要比较当前任务的全部纳入资料。');
        }
      }
      if(selectionEvidence){
        corpus={samples:[selectionEvidence],scope:'所选片段及前后文'};
      }else if(reviewReport||prior?.type==='report'){
        corpus=reportContext(run,read,prior??{query});
      }else if(prior?.type==='spans'){
        corpus=previousSpans(prior.spans,read);
      }else if(terms.length){
        const result=searchTask(scopeRequest,read,terms,true,searchMode);
        if(result.error)return reply(result.error,{coverage:result.coverage});
        const scope=result.coverage+' · 分析 '+result.samples.length+'/'+result.total+' 段上下文';
        corpus={samples:result.samples,hits:result.hits,scope,target:searchTarget()};
      }else if(!corpus&&needsEvidence&&!compareAll&&!scopeRequest.named){
        corpus=taskEvidence(run,layer,read);
      }
      if(!corpus){
        const sources=scopeRequest.ids.map(read);
        if(!sources.length||sources.some(doc=>!doc?.text.trim()))return reply('任务中有资料缺失或没有可读正文，请核对纳入范围。');
        corpus=await readResearchCorpus(sources,input=>{
          assertCurrent();
          return model.inspectMaterial({question:context.question,userQuestion:message,...input},{assistant,signal});
        },onProgress,signal);
        corpus.scope=scopeRequest.named?'点名资料 · '+sources.map(doc=>doc.name).join('、'):'全部纳入资料 · '+sources.length+' 份';
      }
      if(corpus.error)return reply(corpus.error);
      if(!corpus.samples.length)return reply('未取得可核对的原文，暂时无法判断。请核对资料或选中相关片段。',{coverage:corpus.scope});
      const {message:text,answered,...details}=await answerWithEvidence(payload,corpus,explain,onProgress);
      assertCurrent();
      details.followUp=follow.remember(scopeRequest,corpus.target,details.citations);
      return answered?respond(text,details):reply(text,details);
    }
    const task=run.autoCodingTaskId?await readCodingStatus(run.autoCodingTaskId,run.id):null;
    if(operation==='status'){
      if(run.stage==='ready')return reply('报告已确认，可在研究工具包查看。');
      if(task)return reply(describeProgress(task));
      const codebook=await readCodebookStatus(run.id);
      return reply(codebook.blockingReason??(codebook.stage==='pending'?'码本正在等待你批准。批准后会自动进行具体编码。':
        run.codebookApproved?'码本已批准，可以启动具体编码。':'目前还没有待审批的码本。请在「研究」中生成码本草案。'));
    }
    if(operation==='review')return reply('请在右侧打开「待确认 → '+(task?'具体编码':'编码主题')+'」。');
    if(operation==='report')return reply(run.stage==='ready'?'请在「研究」中打开已确认的报告。':
      task?.stage==='windows-complete'?'请在「研究」中点击「编码完成，进入报告」。':'请先在「待确认 → 具体编码」完成编码复核，再到「研究」打开报告。');
    if(operation==='pause'||operation==='continue'||task){
      return reply(describeProgress(task)+' 请在「待确认 → 具体编码」使用暂停或继续按钮。');
    }
    return reply(run.codebookApproved?'请在「待确认 → 具体编码」启动编码。':'请在「研究」中打开任务，点击「生成码本草案」。');
  };
}
