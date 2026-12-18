/**
 * V110 · 续跑状态视图模型（纯函数，可在 Node 中直接断言）
 *
 * 输入按 `contracts/README.md`「窗口进度读取」的字段：
 * `GET /api/auto-coding/tasks/:taskId` → taskId、revision、stage、staleReason、
 * counts、coverage、windows、unresolvedBatchCount、canResume。
 * 阶段：paused | running | reconcile | awaiting-review | windows-complete | stale。
 * 窗口状态：done | pending | running | reconciling。
 *
 * 只有 `stage === 'paused' && canResume === true` 且存在 pending 窗口时，续跑动作才可用；
 * 该路由没有发起或解除对账的动作，因此对账态只说明、不提供按钮。
 *
 * 进度由工作台任务接口返回。未确认的请求可能已在模型侧执行。
 */

export const STAGES = Object.freeze(['paused', 'running', 'reconcile', 'awaiting-review', 'windows-complete', 'stale']);

export const STALE_REASONS = Object.freeze({
  'sources-changed': '原文已修改，需要重新确认后再继续。',
  'codebook-changed': '码本已变化，需要重新确认后再继续。',
  'suggestions-changed': '已保存的编码建议发生变化，需要重新确认后再继续。',
  'plan-unavailable': '缺少原分窗记录，需要重新确认任务。',
});

/** 统计窗口状态；未知状态忽略，避免 NaN。 */
export function windowTally(windows = []) {
  const tally = {total: 0, done: 0, pending: 0, running: 0, reconciling: 0};
  for (const window of windows ?? []) {
    const state = window?.state;
    if (state !== 'done' && state !== 'pending' && state !== 'running' && state !== 'reconciling') continue;
    tally.total += 1;
    tally[state] += 1;
  }
  return tally;
}

/** 是否允许续跑：只有暂停、接口声明可续、且确有未完成窗口。 */
export function canResumeTask(task) {
  if (task?.stage !== 'paused' || task?.canResume !== true) return false;
  if (task.unresolvedBatchCount !== 0) return false;
  const {pending,running,reconciling} = windowTally(task.windows);
  return pending > 0 && running === 0 && reconciling === 0;
}

export function resumeAction(view, hasResumeHandler) {
  return view.canResume && !hasResumeHandler
    ? {label:'暂不可续跑',disabled:true}
    : view.action;
}

function metaText(task, tally) {
  const parts = [`${tally.done}/${tally.total} 个窗口已完成`];
  if (tally.reconciling > 0) parts.push(`${tally.reconciling} 个窗口待对账`);
  const unresolved = Number(task?.unresolvedBatchCount ?? 0);
  if (unresolved > 0) parts.push(`${unresolved} 个模型批次待对账`);
  return parts.join(' · ');
}

function staleDetail(task) {
  const reason = task?.staleReason;
  return (reason && STALE_REASONS[reason]) || '任务状态已过期，需要重新确认后再继续。';
}

/** 生成组件需要的全部文案与可用性；不读写 DOM、不发起请求。 */
export function resumeView(task = {}) {
  const tally = windowTally(task.windows);
  const unresolved = Number(task.unresolvedBatchCount ?? 0);
  const resumable = canResumeTask(task);
  const percent = tally.total > 0 ? Math.round((tally.done / tally.total) * 100) : 0;

  let badge;
  let tone;
  let title;
  let detail;
  let action;

  switch (task.stage) {
    case 'running':
      badge = '运行中';
      tone = 'running';
      title = '正在自动编码';
      detail = tally.total > 0 ? `已完成 ${tally.done}/${tally.total} 个窗口，正在进行中。` : '正在准备窗口。';
      action = {label: '运行中，请稍候', disabled: true, reason: 'running'};
      break;
    case 'paused':
      if (resumable) {
        badge = '可补跑';
        tone = 'resumable';
        title = '可以继续上次的编码';
        detail = `跳过 ${tally.done} 个已完成窗口，继续处理 ${tally.pending} 个未完成窗口。`;
        action = {label: `继续处理 ${tally.pending} 个未完成窗口`, disabled: false, reason: null};
      } else {
        badge = '已暂停';
        tone = 'blocked';
        title = '上次编码已暂停';
        if (tally.pending > 0) {
          detail = `还有 ${tally.pending} 个窗口，接口暂不允许续跑。`;
          action = {label: '暂不可续跑', disabled: true, reason: 'not-resumable'};
        } else {
          detail = `没有可补跑的窗口，已完成 ${tally.done}/${tally.total}。`;
          action = {label: '没有可补跑窗口', disabled: true, reason: 'no-pending'};
        }
      }
      break;
    case 'reconcile':
      badge = '待对账';
      tone = 'blocked';
      title = '需要先完成对账';
      detail = `已完成 ${tally.done} 个窗口，${unresolved>0?unresolved+' 个':''}模型批次的结果未确认。`+
        '请先核对已保存的建议和 AI 回执。为避免重复计费，当前任务暂停重发。';
      action = {label: '待对账，暂不能重发', disabled: true, reason: 'reconcile-pending'};
      break;
    case 'awaiting-review':
      badge = '待确认';
      tone = 'blocked';
      title = '等待你确认编码';
      detail = '编码结果等待你确认，确认后才能继续。';
      action = {label: '等待确认', disabled: true, reason: 'awaiting-review'};
      break;
    case 'windows-complete':
      badge = '窗口已完成';
      tone = 'complete';
      title = '窗口已全部完成';
      detail = `全部 ${tally.total} 个窗口已处理，可以进入报告。`;
      action = {label: '窗口已完成', disabled: true, reason: 'windows-complete'};
      break;
    case 'stale':
      badge = '已过期';
      tone = 'stale';
      title = '任务已过期';
      detail = staleDetail(task);
      action = {label: '先重新确认', disabled: true, reason: 'stale'};
      break;
    default:
      badge = '状态未知';
      tone = 'blocked';
      title = '无法读取续跑状态';
      detail = '任务状态缺失，需要重新读取。';
      action = {label: '暂不可用', disabled: true, reason: 'unknown-stage'};
      break;
  }

  return {
    stage: task.stage ?? null,
    badge,
    tone,
    title,
    detail,
    action,
    canResume: resumable,
    tally,
    progressPercent: percent,
    meta: metaText(task, tally),
    staleReason: task.staleReason ?? null,
    unresolvedBatchCount: unresolved,
  };
}
