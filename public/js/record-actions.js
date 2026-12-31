// 「完成 / 放弃」这类一点就生效的动作统一走这里：落库后提示条带「撤销」。
// 误点是这类按钮最常见的事故——期限是法定事实，点掉后会从跑道、日历上消失。
// 撤销 = 当没点过：状态退回原值；待办完成时自动写的那条留痕日志一并删掉。
import { api, el, toast, toastUndo } from './api.js';
import { openModal } from './modal.js';

const taskDoneMsg = (r) => {
  let base = r.completion_worklog
    ? (r.case_id ? '已完成，已记入案件时间线 ✓' : '已完成，已记入工作日志 ✓')
    : '已完成 ✓';
  if (r.dismissed_inbox?.length) base += ` · 已收起 ${r.dismissed_inbox.length} 条建议`;
  return base;
};

// 批量处理未结待办弹层（阶段推进、结案/搁置、期限完成、款项结清共用）。
// 全部复用 modal.js 的 openModal（Esc/Tab/inert/焦点复原契约一致）。
export function openBatchSettleTasksModal({
  title = '一并处理关联待办？',
  hint = '',
  tasks = [],
  onChanged = null,
} = {}) {
  if (!Array.isArray(tasks) || tasks.length === 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    const titleId = `batch-settle-title-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const checkboxes = [];
    const list = el('div', { class: 'batch-settle-list' });
    for (const task of tasks) {
      const box = el('input', { type: 'checkbox', checked: '', 'aria-label': task.title });
      checkboxes.push({ id: task.id, box });
      const chips = el('span', { class: 't-chips' });
      if (task.stage) chips.append(el('span', { class: 'chip' }, task.stage));
      if (task.origin === 'llm') chips.append(el('span', { class: 'pill acc' }, 'AI'));
      else if (task.origin === 'template') chips.append(el('span', { class: 'pill acc' }, '模板'));
      list.append(
        el('label', { class: 'batch-settle-item' },
          box,
          el('span', { class: 'batch-settle-title' }, task.title),
          chips
        )
      );
    }

    const doneBtn = el('button', { class: 'btn ok', type: 'button' }, '标记所选完成');
    const dropBtn = el('button', { class: 'btn danger', type: 'button' }, '放弃所选');
    const keepBtn = el('button', { class: 'btn', type: 'button' }, '全部保留');
    const actions = el('div', { class: 'dmodal-actions' }, keepBtn, dropBtn, doneBtn);

    const dialog = el('div', { class: 'dmodal batch-settle-modal' },
      el('h3', { class: 'dmodal-title', id: titleId }, title),
      ...(hint ? [el('p', { class: 'dmodal-hint' }, hint)] : []),
      list,
      actions
    );

    const modal = openModal(dialog, { labelledBy: titleId, onClose: resolve });
    const submit = async (status) => {
      const ids = checkboxes.filter((entry) => entry.box.checked).map((entry) => entry.id);
      if (!ids.length) {
        toast('未勾选任何待办');
        return;
      }
      doneBtn.disabled = true;
      dropBtn.disabled = true;
      keepBtn.disabled = true;
      try {
        const result = await api('/tasks/batch-settle', { body: { ids, status } });
        const count = result.updated_ids?.length || 0;
        let msg = status === 'done'
          ? `已批量完成 ${count} 条待办 ✓`
          : `已放弃 ${count} 条待办 ✓`;
        if (result.dismissed_inbox?.length) {
          msg += ` · 已收起 ${result.dismissed_inbox.length} 条建议`;
        }
        toast(msg);
        modal.close(result);
        await onChanged?.(result);
        document.dispatchEvent(new CustomEvent('anjian:changed'));
      } catch {
        doneBtn.disabled = false;
        dropBtn.disabled = false;
        keepBtn.disabled = false;
      }
    };

    doneBtn.addEventListener('click', () => submit('done'));
    dropBtn.addEventListener('click', () => submit('dropped'));
    keepBtn.addEventListener('click', () => modal.close(null));
  });
}

// extra：同一次 PATCH 里顺带提交的其它字段（任务弹层里没保存的修改）
export async function settleTask(task, status, onChanged, extra = {}) {
  const updated = await api(`/tasks/${task.id}`, { method: 'PATCH', body: { ...extra, status } });
  const log = updated.completion_worklog;
  toastUndo(status === 'done' ? taskDoneMsg(updated) : '已放弃 ✓', async () => {
    const reverted = await api(`/tasks/${task.id}`, { method: 'PATCH', body: { status: 'open' } });
    if (log) await api(`/worklog/${log.id}`, { method: 'DELETE' });
    toast('已撤销');
    await onChanged?.(reverted);
  });
  await onChanged?.(updated);
  return updated;
}

export async function settleDeadline(d, status, onChanged) {
  const updated = await api(`/deadlines/${d.id}`, { method: 'PATCH', body: { status } });
  let msg = status === 'done' ? '已完成 ✓' : '已放弃';
  if (updated.dismissed_inbox?.length) msg += ` · 已收起 ${updated.dismissed_inbox.length} 条建议`;
  toastUndo(msg, async () => {
    await api(`/deadlines/${d.id}`, { method: 'PATCH', body: { status: 'pending' } });
    toast('已撤销');
    await onChanged?.();
  });
  await onChanged?.(updated);
  if (['done', 'waived'].includes(status) && updated.linked_open_tasks?.length) {
    await openBatchSettleTasksModal({
      title: '关联待办一并处理？',
      hint: '这条期限下还有挂靠的未结待办。',
      tasks: updated.linked_open_tasks,
      onChanged,
    });
  }
  return updated;
}
