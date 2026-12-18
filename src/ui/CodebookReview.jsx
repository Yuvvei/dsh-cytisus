import React,{useState} from 'react';
import {CodebookDraft,orderedItems} from './CodebookDraft.jsx';
import {SuggestionReview,confirmDiscardSuggestionDraft} from './SuggestionReview.jsx';
import {TaskCodebookReview} from './TaskCodebookReview.jsx';
import './CodebookReview.css';

function CodebookReview({review,revision,onDecision,busy,hidden}) {
  if(!review)return <div className="inspector-scroll suggestions no-suggestions">
    <h3>暂无编码主题方案</h3><p>让 Agent 先提交小样试编后的编码主题，就能在这里确认。</p>
  </div>;

  const pending=review.status==='pending';
  const approved=review.status==='approved';
  const ordered=approved?orderedItems(review.items):[];
  const labels=new Map(ordered.map(item=>[item.key,item.name]));
  return <div className="inspector-scroll codebook-review" aria-label="编码主题复核" hidden={hidden}>
    <header className="codebook-review-header">
      <h3>{review.title}</h3>
      <span className="muted small">{pending?'待确认':approved?'已确认':'已退回'}</span>
    </header>
    {pending?<CodebookDraft key={review.id} {...{review,revision,onDecision,busy}}/>:null}
    {approved?<>
      <p className="codebook-review-note">本轮保留 {ordered.length} 个编码。具体编码建议将在第二阶段待你确认。</p>
      <ul className="codebook-review-items">
        {ordered.map(item=><li key={item.key} className={item.parentKey?'codebook-review-child':undefined}>
          <strong>{item.name}</strong>
          {item.parentKey?<small className="muted">上级：{labels.get(item.parentKey)}</small>:null}
          {item.description?<p>{item.description}</p>:null}
        </li>)}
      </ul>
    </>:null}
    {!pending&&!approved?<p className="codebook-review-note">请让 Agent 调整编码主题并提交新方案。</p>:null}
  </div>;
}

export function CodingReviewPanel({state,codingTask,pending,readerDocument,onDecision,onLocate,busy,guided=false,projectFocus=false,taskFocus=false}) {
  const review=state.codebookReview;
  const phaseKey=guided?(codingTask.run?.id??''):review?`${review.id}:${review.status}`:'';
  const [view,setView]=useState(null);
  const showSuggestions=guided
    ? projectFocus||taskFocus||review?.status==='approved'
    : !review||review.status==='approved';
  const phase=view?.key===phaseKey?view.phase:showSuggestions?'suggestions':'topics';
  function changePhase(next){
    if(phase!==next&&confirmDiscardSuggestionDraft())setView({key:phaseKey,phase:next});
  }
  const projectReview=<>
    {phase==='topics'||review?.status==='pending'?<CodebookReview {...{review,onDecision,busy}} revision={state.project.revision} hidden={phase!=='topics'}/>:null}
    {phase==='suggestions'?<>
      {review?.status==='pending'?<p className="codebook-review-phase-note">编码主题正在等待确认。第二阶段可查看此前已提交的建议。</p>:null}
      {review?.status==='rejected'?<p className="codebook-review-phase-note">编码主题已退回。当前列表显示此前已提交的建议。</p>:null}
      <SuggestionReview {...{state,pending,readerDocument,onDecision,onLocate,busy}}/>
    </>:null}
  </>;
  return <>
    <div className="codebook-review-phases" role="group" aria-label="编码审核阶段">
      <button type="button" aria-pressed={phase==='topics'} onClick={()=>changePhase('topics')}>1. 编码主题{review?.status==='pending'?<span aria-label="有方案待确认">•</span>:null}</button>
      <button type="button" aria-pressed={phase==='suggestions'} onClick={()=>changePhase('suggestions')}>2. 具体编码{pending.length>0?<span>{pending.length}</span>:null}</button>
    </div>
    <div className="inspector-scroll coding-review-scroll" tabIndex={0} role="region" aria-label="编码审核列表">
    <TaskCodebookReview key={codingTask?.run?.id} codingTask={codingTask} state={state} busy={busy} guided={guided} phase={phase}
      onContinue={()=>setView({key:phaseKey,phase:'suggestions'})}
      onLocate={(documentId,start,end)=>onLocate({documentId,start,end},state.project.revision)}/>
    {!guided?projectReview:null}
    </div>
  </>;
}
