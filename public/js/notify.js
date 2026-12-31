import { api, el, toast } from './api.js';

const statusLabel = { queued: '待看', shown: '已看', expired: '错过', failed: '发送失败', unknown: '结果不明', sent: '已发送', preview: '模拟' };
let mounted = false;

function localTime(iso) {
  try { return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(iso)); } catch { return iso; }
}

export function mountNotifications(nav) {
  if (mounted) return; mounted = true;
  const badge = el('span', { class: 'notify-count', hidden: '' });
  const button = el('button', { class: 'iconbtn notify-button', type: 'button', title: '提醒', 'aria-label': '提醒', 'aria-expanded': 'false' }, '🔔', badge);
  const enable = el('button', { class: 'btn small', type: 'button' }, '开启通知');
  const permission = el('span', { class: 'notify-permission' }, '通知权限：未开启 ', enable);
  const state = el('div', { class: 'notify-state' }, permission);
  const list = el('div', { class: 'notify-list' }, el('span', { class: 'muted' }, '暂无提醒'));
  const allRead = el('button', { class: 'btn ghost small', type: 'button' }, '全部标为已看');
  const dropdown = el('div', { class: 'notify-dropdown', hidden: '' }, state, allRead, list);
  const wrap = el('div', { class: 'notify-wrap' }, button, dropdown);
  nav.querySelector('.spacer')?.after(wrap);

  let current = [];
  function paintPermission() {
    if (!('Notification' in window)) { permission.textContent = '本端不支持浏览器通知（页内铃铛仍可用）'; return; }
    if (Notification.permission === 'denied') permission.textContent = '通知权限已拒绝，请在浏览器设置中允许';
    else if (Notification.permission === 'granted') permission.textContent = '通知权限：已开启';
    else { permission.textContent = '通知权限：未开启 '; permission.append(enable); }
  }
  async function requestPermission() {
    if (!('Notification' in window)) return;
    const result = await Notification.requestPermission(); paintPermission();
    if (result === 'granted') toast('浏览器通知已开启');
  }
  enable.addEventListener('click', (event) => { event.stopPropagation(); requestPermission(); });
  function paintList(rows) {
    current = rows;
    list.replaceChildren(...(rows.length ? rows : [el('span', { class: 'muted' }, '暂无提醒')]).map((row) => {
      if (!row.id) return row;
      const link = row.case_id ? el('a', { href: `/case.html?id=${row.case_id}` }, row.case_name || '案件') : el('span', {}, '未挂案件');
      return el('div', { class: 'notify-item' }, el('div', {}, el('strong', {}, row.title), el('small', {}, ` · ${localTime(row.fire_at)}`)), el('div', {}, link, el('span', { class: `notify-status ${row.status}` }, statusLabel[row.status] || row.status)));
    }));
    const queued = rows.filter((row) => row.status === 'queued').length;
    badge.textContent = queued ? String(queued) : ''; badge.hidden = !queued;
  }
  async function refresh() {
    try { const [rows, info] = await Promise.all([api('/notifications?channel=inapp&limit=20'), api('/notifications/status')]); paintList(rows); state.classList.toggle('disabled', !info.enabled); if (!info.enabled) state.append(el('span', { class: 'notify-off' }, '提醒已关闭')); paintPermission(); } catch { /* page remains usable offline */ }
  }
  allRead.addEventListener('click', async () => { for (const row of current.filter((x) => x.status === 'queued')) await api(`/notifications/${row.id}/ack`, { method: 'POST' }).catch(() => {}); refresh(); });
  button.addEventListener('click', (event) => { event.stopPropagation(); const open = dropdown.hidden; dropdown.hidden = !open; button.setAttribute('aria-expanded', String(open)); if (open) refresh(); });
  document.addEventListener('click', (event) => { if (!wrap.contains(event.target)) dropdown.hidden = true; });
  refresh();
  // primary = 本页是持有长连接的「领头页」：系统通知与 ack 只由它做一次，其他页只弹页内提示并刷新铃铛
  openReminderStream((row, primary) => {
    toast(row.title || '有新的提醒');
    if (primary) {
      if (window.Notification?.permission === 'granted') {
        const n = new Notification(row.title || '案齐提醒', { body: row.body || '', tag: `anqi-${row.id}` });
        n.onclick = () => { window.focus(); if (row.case_id) window.location.href = `/case.html?id=${row.case_id}`; };
      }
      api(`/notifications/${row.id}/ack`, { method: 'POST' }).catch(() => {});
    }
    refresh();
  }, (payload) => {
    document.dispatchEvent(new CustomEvent('anjian:changed', { detail: payload }));
    if (document.visibilityState === 'visible') {
      if (payload?.kind === 'reconcile') {
        if (payload.auto_settled_ids?.length) toast(`AI 已核销 ${payload.auto_settled_ids.length} 条待办（可撤销）`);
        else if (payload.hint_task_ids?.length) toast(`AI 发现 ${payload.hint_task_ids.length} 条待办疑似已完成`);
        else if (payload.dismissed_inbox_ids?.length) toast(`AI 已自动收起 ${payload.dismissed_inbox_ids.length} 条已落实建议`);
      } else if (payload?.kind === 'stage_reeval') {
        toast(`已为「${payload.stage}」生成新建议，请到收件箱裁决`);
      }
    }
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
}

// 同一浏览器里所有案齐页面只开一条提醒长连接。
// 原因：HTTP/1.1 下浏览器对同一网址最多开 6 条连接；每页各挂一条 SSE，开到第 7 个页面就会一直转圈
// （2026-12-15 实测复现）。做法：Web Locks 选出一个「领头页」持有 EventSource，收到提醒后经
// BroadcastChannel 转告其他页；领头页关闭时锁自动释放，由下一个页面接手。不支持这两个 API 的环境照旧每页一条。
function openReminderStream(onReminder, onLinkage) {
  if (!window.EventSource) return;
  const listen = (stream, channel) => {
    stream.addEventListener('reminder', (event) => {
      const row = JSON.parse(event.data);
      onReminder(row, true);
      channel?.postMessage({ type: 'reminder', row });
    });
    stream.addEventListener('linkage', (event) => {
      let payload = null;
      try { payload = JSON.parse(event.data); } catch { return; }
      if (onLinkage) onLinkage(payload, true);
      channel?.postMessage({ type: 'linkage', payload });
    });
  };
  if (!navigator.locks || !window.BroadcastChannel) {
    listen(new EventSource('/api/notifications/stream'));
    return;
  }
  const channel = new BroadcastChannel('anjian-notify');
  channel.addEventListener('message', (event) => {
    if (event.data?.type === 'reminder') onReminder(event.data.row, false);
    if (event.data?.type === 'linkage' && onLinkage) onLinkage(event.data.payload, false);
  });
  // 回调返回一个永不 resolve 的 Promise = 本页存活期间一直持锁；页面关闭/刷新时浏览器自动释放
  navigator.locks.request('anjian-notify-stream', () => new Promise(() => {
    listen(new EventSource('/api/notifications/stream'), channel);
  })).catch(() => { /* 锁不可用（极少数隐私模式）：回落本页自己开一条 */ listen(new EventSource('/api/notifications/stream')); });
}
