import {useId} from 'react';

import {resumeAction,resumeView} from './resume-status.mjs';
import './ResumeStatus.css';

/**
 * 研究任务的编码进度和续跑操作。
 *
 * props：
 * - task：`GET /api/auto-coding/tasks/:taskId` 的形状（见 resume-status.mjs 顶注）；
 * - onResume：仅在 `stage === 'paused' && canResume === true` 且存在未完成窗口时触发；
 * - className：可选附加类名。
 *
 * 对账态不提供重发按钮：接口没有发起或解除对账的动作，组件只显示原因与不可用状态。
 */
export function ResumeStatus({task, onResume, onPause, className = ''}) {
  const view = resumeView(task);
  const action = resumeAction(view,typeof onResume==='function');
  const titleId = useId();
  const detailId = useId();
  const metaId = useId();
  const percent=task.materialPercent??view.progressPercent;
  const completed=view.stage==='windows-complete';
  const failed=task.failedDocuments??0;
  const title=completed?(failed?'部分资料处理失败':'本批处理结束'):task.pausing?'正在暂停':view.title;
  const detail=view.stage==='running'
    ?task.pausing?'正在停止请求，已完成的进度会保留。':task.activity??'正在准备下一份资料。'
    :view.stage==='paused'?'已保存完成的进度。可继续处理剩余资料。'
    :completed?(failed?failed+' 份资料处理失败，可到「研究」补跑。':'进入报告前请核对待讨论片段。'):view.detail;

  return (
    <section
      className={`resume-status resume-status-${completed&&failed?'blocked':view.tone} ${className}`.trim()}
      aria-labelledby={titleId}
      aria-describedby={`${detailId} ${metaId}`}
      data-stage={view.stage ?? ''}
      data-can-resume={action.disabled ? 'false' : 'true'}
    >
      <header className="resume-status-head">
        <span className="resume-status-badge">{completed?(failed?'待复核':'已结束'):view.badge}</span>
        <h3 className="resume-status-title" id={titleId}>{title}</h3>
        <span className="resume-status-count" aria-hidden="true">已处理 {percent}%</span>
      </header>
      <div
        className={'resume-status-track'+(view.stage==='running'&&!task.pausing&&!task.offline?' is-working':'')}
        role="progressbar"
        aria-label="编码进度"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={`${percent}%`}
      >
        <span className="resume-status-fill" style={{width: `${percent}%`}} />
      </div>
      <p className="resume-status-detail" id={detailId}>{detail}</p>
      <div className="resume-status-foot">
        <span className="resume-status-meta" id={metaId}>{failed?failed+' 份待补跑':view.stage==='running'?'已完成的进度会自动保存':''}</span>
        {view.stage==='running'&&(task.canPause||task.pausing)?<button type="button" className="resume-status-action"
          disabled={task.pausing||!onPause} onClick={()=>onPause(task)}>{task.pausing?'正在暂停':'暂停编码'}</button>:view.stage==='paused'?<button
          type="button"
          className="resume-status-action"
          disabled={action.disabled}
          onClick={action.disabled ? undefined : () => onResume(task)}
        >
          {action.disabled?'暂不可继续':'继续编码'}
        </button>:null}
      </div>
    </section>
  );
}
