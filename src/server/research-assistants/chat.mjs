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
  history:z.array(z.strictObject({role:z.enum(['user','assistant']),text:z.string().max(240)})).max(6).optional(),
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
const broadReading=/(?:哪(?:一)?篇|每份|各份|所有|全部|全量|整体|跨资料|有哪几份)/u;
const codebookFields=/(?:子码|子编码|下级编码|定义|纳入标准|排除标准)/u;
const codebookComparison=/(?:码本|编码|标签|子码|提取项|提取框架).*(?:重复|重叠|合并|取消|保留|覆盖|使用|比较)|(?:重复|重叠|合并|取消|保留|覆盖|使用|比较).*(?:码本|编码|标签|子码|提取项|提取框架)/u;
const operationRequest=/(?:帮我|请|直接|替我|给我|能否|可以|怎么|如何).{0,24}(?:改|删|合并|移动|调整|重命名|保存|提交|批准|采纳|撤销|暂停|恢复|导出|导入|切换|移除|去掉|换.{0,8}(?:名|颜色))|^(?:修改|调整|删除|合并|移动|重命名|保存|提交|批准|采纳|撤销|暂停|恢复|导出|导入|切换|移除|去掉)/u;
const quotedSearch=/[「『“"]([^」』”"]{1,200})[」』”"]/gu;

function evidence(doc,start,end,id){
  return {id,documentId:doc.id,sha256:doc.sha256,name:doc.name,start,end,text:doc.text.slice(start,end)};
}

function cite(item,quote=item.text,offset=0){
  return {documentId:item.documentId,sha256:item.sha256,name:item.name,quote,
    start:item.start+offset,end:item.start+offset+quote.length};
}

function citationsFrom(answer,sources,selection){
  return (answer.citations??[]).slice(0,12).flatMap(({id,quote})=>{
    const item=sources.find(source=>source.id===id);
    if(!item)return [];
    if(item===selection&&quote===undefined)return [cite(item)];
    if(!quote)return [];
    const offset=item.text.indexOf(quote);
    if(offset<0||item.text.indexOf(quote,offset+1)!==-1)return [];
    return [cite(item,quote,offset)];
  });
}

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
  if (/^继续(?:刚才的编码)?$/u.test(command)) return 'continue';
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

export function createResearchAssistantChat({domain,research,readCodebookStatus,readCodingStatus,model,monitor,requireResearchAvailable,readExports=async()=>[]}) {
  return async (raw,onProgress,signal)=>{
    signal?.throwIfAborted();
    const parsed=input.safeParse(raw);
    if (!parsed.success) throw Object.assign(new Error('请把消息控制在 4,000 字以内。'),{code:'INVALID_RESEARCH_ASSISTANT_INPUT',status:400});
    const {researchRunId,history}=parsed.data;
    const passage=parseCodingQuestion(parsed.data.message);
    const message=passage?.question??parsed.data.message;

    const operation=passage?null:fullWorkflow.test(message)?'coding':asksExportLocation.test(message)?'export-location':operationFor(message);
    const stale=()=>Object.assign(new Error('工作区、任务或原文已变化，请重新发送。'),{code:'REVISION_CONFLICT',status:409});
    const state=domain.getState();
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
    if(outsideWorkspace.test(message))return reply(refused);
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
      if (!model?.explainWorkflow) return reply(guide);
      const selectedIds=run.protocol.sourceIds;
      const documents=new Map((state.documents??[]).map(doc=>[doc.id,doc]));
      const layer=run.isolatedCodebook?domain.getResearchLayer?.(run.id):null;
      const guidance=new Map(layer?.codebookReview?.items?.map(item=>[item.codeId,item])??[]);
      const names=[...message.matchAll(quotedSearch)].map(match=>match[1].trim());
      const codes=layer?.codes??[];
      const namedCodes=names.length?codes.filter(code=>names.includes(code.name)):codes.filter(code=>message.includes(code.name));
      const guideOperation=!passage&&operationRequest.test(message)&&!removalComparison.test(message);
      if(!passage&&!guideOperation&&!selectedPassage.test(message)&&codebookFields.test(message)&&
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
      const compareCodes=!passage&&codebookComparison.test(message);
      const context={
        title:run.title,phase:run.stage,method:run.protocol.method,question:run.protocol.question,topic:run.protocol.topic,
        analysisUnit:run.protocol.analysisUnit,approach:run.protocol.approach,studyMode:run.protocol.studyMode,batchCount:run.sourceBatches?.length??1,
        sources:selectedIds.map(id=>({name:documents.get(id)?.name??'已移除资料',available:documents.has(id)})),
        codebookApproved:run.codebookApproved,hasBatch:Boolean(run.autoCodingTaskId),
        ...(layer?{codeNames:layer.codes.slice(0,40).map(item=>item.name),codeCount:layer.codes.length,
          acceptedCodings:layer.codings.length,pendingSuggestions:layer.suggestions.filter(item=>item.status==='pending').length}:{}),
        reportFindings:run.report?.findings.slice(0,12).map(item=>item.title),
      };
      const selection=passage??state.selection;
      const compareAll=!passage&&(asksSourceValue.test(message)||removalComparison.test(message)||broadReading.test(message));
      let term=!passage&&!compareAll&&/(?:查|找|提到|出现|哪里|哪儿|谁说)/u.test(message)?names[0]:null;
      const localSelection=!guideOperation&&(Boolean(passage)||!compareAll&&selectedPassage.test(message)&&selection?.end>selection?.start);
      const scopedDocument=localSelection&&selectedIds.includes(selection.documentId)?domain.getDocument(selection.documentId):null;
      if(localSelection&&!scopedDocument)return reply('选中的片段不在当前任务的纳入资料里。');
      if(passage&&(!Number.isSafeInteger(selection.start)||!Number.isSafeInteger(selection.end)||
          selection.end<=selection.start||selection.end>scopedDocument.text.length||
          scopedDocument.text.slice(selection.start,selection.end).trimEnd()!==passage.quote)){
        return reply('选段与资料里的原文位置不一致，请重新选中片段并点击「询问助手」。');
      }
      if(scopedDocument&&selection.end-selection.start>8000)return reply('请缩小选区到你想核对的几个段落，再问我如何编码。');
      const selectionEvidence=scopedDocument?evidence(scopedDocument,selection.start,selection.end,'S1'):null;
      const nearbyScenes=scopedDocument?(state.scenes??[]).filter(({anchor})=>anchor?.documentId===scopedDocument.id&&
        anchor.sha256===scopedDocument.sha256&&anchor.start<selection.end&&anchor.end>selection.start).slice(0,8)
        .map(({label,title,description,notes})=>({label,title,description,notes:(notes??[]).slice(0,3).map(item=>item.text??item.memoText)})):null;
      const payload={message,history,currentTask:context,taskSelection:'selected',
        workspace:{name:state.project.name,sourceCount:documents.size}};
      if(scopedDocument){
        Object.assign(payload,{selection:selectionEvidence,
          surroundingText:scopedDocument.text.slice(Math.max(0,selection.start-700),selection.end+700),
          nearbyScenes,codes:layer?.codes.slice(0,200).map(({id,name,parentId,description})=>{
            const rules=guidance.get(id);
            return {id,name,parentId,definition:rules?.definition||description,inclusion:rules?.inclusion,exclusion:rules?.exclusion};
          })??[]});
      }
      if(compareCodes){
        const counts=new Map();
        for(const coding of layer?.codings??[]){
          const entry=counts.get(coding.codeId)??{references:0,documents:new Set()};
          entry.references++;
          entry.documents.add(coding.documentId);
          counts.set(coding.codeId,entry);
        }
        const compared=namedCodes.length>1?namedCodes:[...namedCodes,...codes.filter(code=>!namedCodes.includes(code))];
        payload.codebook=compared.slice(0,40).map(({id,name,parentId,description})=>{
          const rules=guidance.get(id), usage=counts.get(id);
          return {id,name,parentId,definition:(rules?.definition||description||'').slice(0,140),
            inclusion:rules?.inclusion?.slice(0,100),exclusion:rules?.exclusion?.slice(0,100),
            references:usage?.references??0,documents:usage?.documents.size??0};
        });
      }
      if(compareCodes||guideOperation){
        const answer=await model.explainWorkflow({...payload,guideOperation},{assistant,signal});
        if(!compareCodes||guideOperation||!answer?.evidenceCodeIds?.length)return reply(answer.message??answer);
        const allowedCodes=new Set(payload.codebook.map(code=>code.id));
        const requested=[...new Set(answer.evidenceCodeIds)].filter(id=>allowedCodes.has(id)).slice(0,4);
        const sourceIds=new Set(selectedIds);
        const samples=[];
        const opened=new Map();
        for(const codeId of requested){
          for(const coding of (layer?.codings??[]).filter(item=>item.codeId===codeId&&sourceIds.has(item.documentId)).slice(0,2)){
            if(!opened.has(coding.documentId))opened.set(coding.documentId,domain.getDocument(coding.documentId));
            const doc=opened.get(coding.documentId);
            if(doc.text.slice(coding.start,coding.end)===coding.text){
              samples.push({...evidence(doc,coding.start,coding.end,'C'+(samples.length+1)),codeId});
            }
          }
        }
        if(!samples.length)return reply(answer.message??answer);
        const supported=await model.explainWorkflow({...payload,materials:{scope:'相关代码的已确认引文',sources:samples}},{assistant,signal});
        const current=domain.getState();
        if(current.project.id!==state.project.id||current.project.revision!==state.project.revision)throw stale();
        const citations=citationsFrom(supported,samples);
        if(citations.length&&(supported.citations??[]).length===citations.length){
          return reply(supported.message,{citations,coverage:'相关代码的已确认引文'});
        }
        return reply(answer.message??answer);
      }
      if(!asksSourceValue.test(message)&&!removalComparison.test(message)&&!scopedDocument&&!term){
        onProgress?.({label:'正在准备回答'});
        const answer=await model.explainWorkflow(payload,{assistant,signal});
        if(!answer?.needsMaterials)return reply(answer.message??answer);
        if(!compareAll&&answer.materialQuery&&message.includes(answer.materialQuery))term=answer.materialQuery;
        if(!term&&!compareAll&&![...documents.values()].some(doc=>selectedIds.includes(doc.id)&&message.includes(doc.name))){
          return reply('如果要依据原文判断，请点名要看的资料、选中一段原文，或说明要比较当前任务的全部纳入资料。');
        }
      }
      const namedSources=compareAll?[]:selectedIds.filter(id=>documents.has(id)&&message.includes(documents.get(id).name));
      const sourceIds=selectionEvidence?[selectionEvidence.documentId]:namedSources.length?namedSources:selectedIds;
      const sources=sourceIds.filter(id=>documents.has(id)).map(id=>domain.getDocument(id));
      if(!sources.length)return reply('这个研究任务没有可读的纳入资料。请在「资料与码本」导入文件，再到研究工具包选入资料。');
      let corpus;
      let scope='全部纳入资料';
      if(selectionEvidence){
        corpus={samples:[selectionEvidence],materialNotes:[]};
        scope='所选片段及前后文';
      }else if(term){
        const matches=[];
        for(const doc of sources){
          const start=doc.text.indexOf(term);
          if(start!==-1)matches.push(evidence(doc,Math.max(0,start-240),Math.min(doc.text.length,start+term.length+320),'S'+(matches.length+1)));
        }
        if(!matches.length)return reply('在本任务的 '+sources.length+' 份纳入资料中没有找到原词「'+term+'」。可以换一个关键词，或让我按含义查找。');
        corpus={samples:matches.slice(0,12),materialNotes:[]};
        scope='原词命中，共 '+matches.length+' 份资料，展示前 '+corpus.samples.length+' 份';
      }else{
        if(namedSources.length)scope='点名资料 · '+sources.map(doc=>doc.name).join('、');
        corpus=await readResearchCorpus(sources,input=>model.inspectMaterial({question:context.question,userQuestion:message,...input},{assistant,signal}),onProgress,signal);
      }
      onProgress?.({label:scope==='全部纳入资料'?(corpus.materialNotes.length?'资料已通读，正在综合证据':'正在通读所选原文并综合证据'):'正在综合证据'});
      const materialPayload={...payload,materials:{
        scope,sources:corpus.samples.map(({id,name,start,end,text})=>({id,name,start,end,text})),notes:corpus.materialNotes.map(note=>({...note,name:corpus.samples.find(item=>note.sampleIds.includes(item.id))?.name})),
      }};
      const checkAnswer=async (input,annotate)=>{
        const result=await model.explainWorkflow(input,{assistant,signal});
        const current=domain.getState();
        if(current.project.id!==state.project.id||current.project.revision!==state.project.revision)throw stale();
        const citations=citationsFrom(result,corpus.samples,selectionEvidence);
        const valid=citations.length===(result.citations??[]).length&&(citations.length>0||!corpus.samples.length);
        if(!valid)annotate?.({code:'AI_CHAT_CITATIONS_INVALID'});
        return {result,citations,valid};
      };
      const evaluateAnswer=input=>monitor?monitor.measure('chat.check',{runId:run.id,assistant,repair:input.selectionCitationRepair},
        annotate=>checkAnswer(input,annotate)):checkAnswer(input);
      let answer=await evaluateAnswer(materialPayload);
      if(selectionEvidence&&!answer.valid){
        onProgress?.({label:'正在重新核对选段引文'});
        answer=await evaluateAnswer({...materialPayload,selectionCitationRepair:true});
      }
      const {result,citations,valid}=answer;
      if(!valid){
        if(selectionEvidence)return reply('已找到你选中的原文，但助手重试后仍未返回可核对的引文。这次没有生成编码建议。点击下方引文可回到原文。',
          {citations:[cite(selectionEvidence)]});
        if(term)return reply('在「'+term+'」的原词检索中找到以下位置。',{citations:corpus.samples.map(({text,...item})=>({...item,quote:text}))});
        return reply('这次没有取得能核对的引文，暂时无法确认判断。你可以点名资料或缩小问题后再问。');
      }
      return reply(result.message??result,{citations,coverage:scope});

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
