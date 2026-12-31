import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, audit, withImmediateTransaction, withChangeContext } from '../db.js';
import { todayCN, isDate } from '../lib/dates.js';
import { buildDigest } from '../lib/digest.js';
import { eventTypes, stageTemplates, procedures, stageLabels, lawTexts } from '../lib/vocab.js';
import { deriveForEvent, rulesSummary } from '../lib/engine.js';
import { llmReady } from '../lib/llm.js';
import { releaseDueSnoozes } from '../lib/recommendations.js';
import { onEventCreated } from '../lib/case-linkage.js';
import { agentKeyStatus, agentReady } from '../agent/config.js';
import { ownFeePredicate } from '../lib/fee-accounting.js';
import { criminalFields } from '../lib/case-fields.js';

const r = Router();

function isTaskTime(value) {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

// 版本单一事实源 = package.json。页面/镜像标签一律引它，别再手抄
// （历史教训：profile 卡先后写过 v1.0.0 / v0.2.0，都与实际不符）。
const VERSION = JSON.parse(
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../../package.json'), 'utf8')
).version;

r.get('/meta', (req, res) => {
  res.json({
    version: VERSION,
    event_types: eventTypes,
    stage_templates: stageTemplates,
    procedures,
    criminal_fields: criminalFields,
    stage_labels: stageLabels,   // 17 值刑事诉讼状态标签（含 17→7 procedure 映射）
    law_texts: lawTexts,         // 本地法条原文库（浮层溯源用；缺文件时为空数组）
    severities: ['critical', 'high', 'normal'],
    deadline_rules: rulesSummary(),
  });
});

r.get('/counts', (req, res) => {
  releaseDueSnoozes();
  const keyStatus = agentKeyStatus();
  res.json({
    version: VERSION,
    inbox_pending: db.prepare(
      `SELECT COUNT(*) c FROM inbox i LEFT JOIN cases c ON c.id = i.case_id
        WHERE i.status = 'pending' AND (i.case_id IS NULL OR c.status = 'active')`
    ).get().c,
    active_cases: db.prepare("SELECT COUNT(*) c FROM cases WHERE status = 'active'").get().c,
    // 快录条搭这趟顺风车做特性探测：没配 key 就不渲染「整理」按钮，
    // 免得页面上摆一个点了必失败的控件（零额外请求——nav.js 本来就要拉 counts）
    llm: llmReady(),
    // AI 助理 sidecar 同一种特性探测模式：agent_enabled 且解析出的 key（env
    // 优先、界面存储兜底，见 src/agent/config.js resolveAgentApiKey()）确实
    // 存在才算"可用"，前端下阶段据此决定是否渲染案件 assistant drawer 入
    // 口；这里只回答布尔值，不返回 provider/model/apiKeyEnv 等任何配置细节
    // （那些细节走 GET /api/agent/status，且同样不含 key 值）。
    agent: agentReady(),
    // 设计任务书新增：UI 需要知道"没配置"和"配置来自哪里"这两件事，才能
    // 分别渲染"去设置页配置"引导 与"当前用的是环境变量/本机保存的 key"这
    // 类提示；agentKeyStatus() 本身在 enabled=false 时就短路成
    // {configured:false, keySource:'none'}，与上面 agent:false 语义一致。
    agent_key_configured: keyStatus.configured,
    agent_key_source: keyStatus.keySource,
    notifications_queued: db.prepare("SELECT COUNT(*) c FROM reminder_deliveries WHERE channel='inapp' AND status='queued'").get().c,
  });
});

r.get('/digest', (req, res) => res.json(buildDigest()));

// 数据统计（1.0.1）。全部现算，不建汇总表——库是 MB 级，全表扫比维护缓存便宜也不会算错。
// 口径写在字段名旁边，页面直接引用，免得图表和数字各说各话。
r.get('/stats', (req, res) => {
  const today = todayCN();
  const year = today.slice(0, 4);
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  const ownFee = ownFeePredicate('f');

  // ── 期限履约：只看「本年度已到期」的期限，未到期的不参与分母（否则完成率被稀释成没意义的数） ──
  // ⚠ done_at 是 datetime（'2026-07-13 09:00:00'），due_on 是 date（'2026-07-13'）。
  // 直接字符串比大小的话，「当天完成」会因为串更长而被判成逾期——踩着死线做完是最常见的情形，
  // 那样会系统性低报合规率。所以一律取 done_at 的前 10 位（日期部分）再比。
  const dl = one(`
    SELECT
      COUNT(*) AS due_total,
      SUM(CASE WHEN status='done' AND done_at IS NOT NULL AND substr(done_at,1,10) <= due_on THEN 1 ELSE 0 END) AS on_time,
      SUM(CASE WHEN status='done' AND (done_at IS NULL OR substr(done_at,1,10) >  due_on) THEN 1 ELSE 0 END) AS late_done,
      SUM(CASE WHEN status='missed' OR (status='pending' AND due_on < ?)     THEN 1 ELSE 0 END) AS missed,
      SUM(CASE WHEN status='waived' THEN 1 ELSE 0 END) AS waived
    FROM deadlines WHERE due_on <= ? AND substr(due_on,1,4) = ? AND advisory = 0`, today, today, year);
  const dueTotal = dl.due_total || 0;
  const compliance = dueTotal ? Math.round(((dl.on_time || 0) / dueTotal) * 100) : null; // 无已到期期限时为 null，页面显示「—」而不是假的 100%

  // ── 案件 ──
  const byStatus = all("SELECT status, COUNT(*) c FROM cases GROUP BY status");
  const byCause = all("SELECT COALESCE(NULLIF(cause,''),'未填') AS k, COUNT(*) c FROM cases GROUP BY k ORDER BY c DESC, k");
  const byStage = all("SELECT stage AS k, COUNT(*) c FROM cases WHERE status='active' GROUP BY k ORDER BY c DESC, k");
  const closedThisYear = one(
    "SELECT COUNT(*) c FROM cases WHERE status='closed' AND substr(closed_on,1,4) = ?", year).c;

  // ── 近 6 个月收结案趋势（含本月）。月份在 JS 里生成，SQL 只做归并 ──
  const months = [];
  const [y0, m0] = [Number(year), Number(today.slice(5, 7))];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(Date.UTC(y0, m0 - 1 - i, 1));
    months.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  const monthMap = (rows) => months.map((m) => (rows.find((r) => r.k === m) || {}).c || 0);
  const opened = monthMap(all(
    "SELECT substr(COALESCE(NULLIF(accepted_at,''),created_at),1,7) AS k, COUNT(*) c FROM cases GROUP BY k"));
  const closed = monthMap(all(
    "SELECT substr(closed_on,1,7) AS k, COUNT(*) c FROM cases WHERE status='closed' AND closed_on != '' GROUP BY k"));
  const paidByMonth = monthMap(all(
    `SELECT substr(f.paid_on,1,7) AS k, SUM(f.amount) c FROM fee_items f
      WHERE f.status='paid' AND f.paid_on IS NOT NULL AND f.paid_on != '' AND ${ownFee} GROUP BY k`));

  // ── 律师费。amount 为 null = 金额待定，不计入任何求和（fees.js 同口径） ──
  const fee = one(`
    SELECT
      SUM(CASE WHEN f.status='paid'   AND f.amount IS NOT NULL THEN f.amount ELSE 0 END) AS paid_total,
      SUM(CASE WHEN f.status='paid'   AND f.amount IS NOT NULL AND substr(f.paid_on,1,4)=? THEN f.amount ELSE 0 END) AS paid_year,
      SUM(CASE WHEN f.status='unpaid' AND f.amount IS NOT NULL THEN f.amount ELSE 0 END) AS unpaid_total,
      SUM(CASE WHEN f.status='unpaid' AND f.amount IS NULL THEN 1 ELSE 0 END) AS tbd_count
    FROM fee_items f WHERE ${ownFee}`, year);
  // 分成口径（权责发生制）：按 due_month 归属年份，pending+settled 都算、waived 不算。
  const share = one(`
    SELECT
      SUM(CASE WHEN direction='payable'    AND substr(due_month,1,4)=? THEN amount ELSE 0 END) AS payable_year,
      SUM(CASE WHEN direction='receivable' AND substr(due_month,1,4)=? THEN amount ELSE 0 END) AS receivable_year
    FROM fee_shares
    WHERE is_void = 0 AND cancelled_at = '' AND status IN ('pending','settled')`, year, year);
  const sharePayableYear = share.payable_year || 0;
  const shareReceivableYear = share.receivable_year || 0;
  // 合作记录按通讯录对象聚合；旧数据没有 person_id 时保留姓名聚合，避免历史记录消失。
  const cooperationMap = new Map();
  const cooperationRows = all(
    `SELECT s.person_id, s.counterpart, s.direction, s.amount, s.status, s.case_id,
            p.name AS person_name
       FROM fee_shares s LEFT JOIN people p ON p.id = s.person_id
      WHERE s.is_void = 0 AND s.cancelled_at = '' AND s.status IN ('pending','settled')`
  );
  for (const row of cooperationRows) {
    const key = row.person_id ? `person:${row.person_id}` : `name:${row.counterpart}`;
    let item = cooperationMap.get(key);
    if (!item) {
      item = {
        person_id: row.person_id || null,
        name: row.person_name || row.counterpart,
        share_count: 0,
        case_count: 0,
        receivable: 0,
        payable: 0,
        _cases: new Set(),
      };
      cooperationMap.set(key, item);
    }
    item.share_count += 1;
    if (row.case_id != null) item._cases.add(Number(row.case_id));
    if (row.direction === 'receivable') item.receivable += Number(row.amount || 0);
    if (row.direction === 'payable') item.payable += Number(row.amount || 0);
  }
  const cooperation = [...cooperationMap.values()]
    .map(({ _cases, ...item }) => ({ ...item, case_count: _cases.size, total: item.receivable + item.payable }))
    .sort((a, b) => b.share_count - a.share_count || b.total - a.total || a.name.localeCompare(b.name, 'zh-CN'));
  // 应收账龄（只看 unpaid 且有金额；无 due_on 的归「未到期」——没约定到期日就谈不上逾期）
  const aging = one(`
    SELECT
      SUM(CASE WHEN due_on IS NULL OR due_on='' OR due_on >= ? THEN amount ELSE 0 END) AS not_due,
      SUM(CASE WHEN due_on <  ? AND julianday(?)-julianday(due_on) <= 30 THEN amount ELSE 0 END) AS d30,
      SUM(CASE WHEN julianday(?)-julianday(due_on) > 30 AND julianday(?)-julianday(due_on) <= 90 THEN amount ELSE 0 END) AS d90,
      SUM(CASE WHEN julianday(?)-julianday(due_on) > 90 THEN amount ELSE 0 END) AS d90p
    FROM fee_items f WHERE f.status='unpaid' AND f.amount IS NOT NULL AND ${ownFee}`,
  today, today, today, today, today, today);

  res.json({
    as_of: today,
    year,
    deadlines: {
      due_total: dueTotal,               // 本年度已到期期限数（分母）
      on_time: dl.on_time || 0,          // 按期完成
      late_done: dl.late_done || 0,      // 逾期后补做
      missed: dl.missed || 0,            // 已错过·未完成（含 pending 但已过期）
      waived: dl.waived || 0,
      compliance,                        // 按期完成率 %，无已到期期限时为 null
    },
    cases: {
      total: byStatus.reduce((a, r) => a + r.c, 0),
      active: (byStatus.find((r) => r.status === 'active') || {}).c || 0,
      shelved: (byStatus.find((r) => r.status === 'shelved') || {}).c || 0,
      closed: (byStatus.find((r) => r.status === 'closed') || {}).c || 0,
      closed_this_year: closedThisYear,
      by_cause: byCause.map((r) => ({ label: r.k, count: r.c })),
      by_stage: byStage.map((r) => ({ label: r.k, count: r.c })),
    },
    trend: { months, opened, closed, paid: paidByMonth },
    fees: {
      paid_total: fee.paid_total || 0,
      paid_year: fee.paid_year || 0,
      unpaid_total: fee.unpaid_total || 0,
      tbd_count: fee.tbd_count || 0,
      share_payable_year: sharePayableYear,
      share_receivable_year: shareReceivableYear,
      net_year: (fee.paid_year || 0) - sharePayableYear + shareReceivableYear,
      aging: {
        not_due: aging.not_due || 0,
        overdue_30: aging.d30 || 0,
        overdue_90: aging.d90 || 0,
        overdue_90p: aging.d90p || 0,
      },
    },
    cooperation: {
      total_people: cooperation.length,
      top_partner: cooperation[0] || null,
      by_person: cooperation,
    },
  });
});

r.get('/calendar', (req, res) => {
  const month = req.query.month || todayCN().slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: 'month 须为 YYYY-MM' });
  const like = month + '-%';
  const [year, monthNumber] = month.split('-').map(Number);
  const monthStart = `${month}-01`;
  const monthEnd = new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
  const holidays = {};
  for (const h of db.prepare('SELECT date, kind FROM holidays WHERE date LIKE ?').all(like)) {
    holidays[h.date] = h.kind;
  }
  res.json({
    month,
    holidays, // {date: 'holiday'|'workday'} 供月历底色

    deadlines: db.prepare(
      `SELECT d.id, d.name, d.due_on, d.severity, d.status, d.case_id, c.name AS case_name
       FROM deadlines d JOIN cases c ON c.id = d.case_id WHERE d.due_on LIKE ? AND d.advisory = 0 ORDER BY d.due_on`
    ).all(like),
    hearings: db.prepare(
      `SELECT e.id, e.occurred_on, e.occurred_time, e.location, e.note, e.case_id, c.name AS case_name
       FROM events e JOIN cases c ON c.id = e.case_id WHERE e.type = 'hearing' AND e.occurred_on LIKE ? ORDER BY e.occurred_on, CASE WHEN e.occurred_time='' THEN 1 ELSE 0 END, e.occurred_time, e.id`
    ).all(like),
    // status 不过滤 —— 全状态返回（open/done/dropped），前端按筛选器决定画不画、
    // done/dropped 叠 .cal-chip.done 灰显划线（与 deadlines 同一套 chipClass 模式）。
    tasks: db.prepare(
      `SELECT t.id, t.title, t.plan_date, t.due_on, t.due_time, t.status, t.case_id, c.name AS case_name
       FROM tasks t LEFT JOIN cases c ON c.id = t.case_id
       WHERE t.due_on LIKE ?
          OR (t.plan_date <> '' AND t.due_on <> '' AND t.plan_date <= ? AND t.due_on >= ?)
       ORDER BY t.due_on, CASE WHEN t.due_time = '' THEN 1 ELSE 0 END, t.due_time, t.id`
    ).all(like, monthEnd, monthStart),
  });
});

// ---------- 收件箱（P1 triage：accept 才落正式表）----------
r.get('/inbox', (req, res) => {
  releaseDueSnoozes();
  const status = req.query.status || 'pending';
  const activeFilter = status === 'pending' ? "AND (i.case_id IS NULL OR c.status = 'active')" : '';
  res.json(
    db.prepare(
      `SELECT i.*, c.name AS case_name FROM inbox i LEFT JOIN cases c ON c.id = i.case_id
       WHERE i.status = ? ${activeFilter} ORDER BY i.created_at DESC`
    ).all(status)
  );
});

r.post('/inbox/:id/accept', (req, res) => {
  const row = db.prepare('SELECT * FROM inbox WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: '收件不存在' });
  if (row.status !== 'pending') return res.status(409).json({ error: '该收件已裁决' });
  let payload;
  try {
    const stored = JSON.parse(row.payload);
    const override = req.body?.payload || {};
    if (!override || typeof override !== 'object' || Array.isArray(override)) {
      return res.status(400).json({ error: 'payload 修改须为对象' });
    }
    if (override && typeof override === 'object' && Object.hasOwn(override, 'case_id')
      && row.case_id && Number(override.case_id) !== Number(row.case_id)) {
      return res.status(400).json({ error: '不能把收件改投到其他案件' });
    }
    payload = { ...stored, ...override };
  } catch {
    return res.status(400).json({ error: 'payload 不是合法 JSON' });
  }
  if (payload.case_id && row.case_id && Number(payload.case_id) !== Number(row.case_id)) {
    return res.status(400).json({ error: '收件 payload.case_id 与所属案件不一致' });
  }
  const caseId = row.case_id || payload.case_id || null;
  try {
    const created = withChangeContext({ actor: req.actor }, () => {
      const fresh = db.prepare('SELECT status FROM inbox WHERE id=?').get(row.id);
      if (fresh?.status !== 'pending') {
        const error = new Error('该收件已裁决');
        error.code = 'inbox_decided';
        throw error;
      }
      let result;
      if (row.kind === 'event') {
        if (!caseId) throw new Error('event 收件缺 case_id');
        if (!isDate(payload.occurred_on)) throw new Error('occurred_on 非法');
        const type = payload.type || 'other';
        const existing = db.prepare(
          'SELECT id FROM events WHERE case_id=? AND type=? AND occurred_on=? ORDER BY id LIMIT 1'
        ).get(caseId, type, payload.occurred_on);
        if (existing) {
          result = { entity: 'event', id: existing.id, linked_existing: true, derived: { deadlines: [], tasks: [] } };
        } else {
          const info = db.prepare(
            `INSERT INTO events (case_id, type, occurred_on, service_method, instrument, note, created_by)
             VALUES (?, ?, ?, ?, ?, ?, 'llm')`
          ).run(caseId, type, payload.occurred_on, payload.service_method || '', payload.instrument || '', payload.note || '');
          const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(info.lastInsertRowid);
          const cs = db.prepare('SELECT * FROM cases WHERE id = ?').get(caseId);
          const derived = deriveForEvent(ev, cs, req.actor);
          const linkage = onEventCreated({ event: ev, caseRow: cs, derived, actor: req.actor });
          result = { entity: 'event', id: info.lastInsertRowid, linked_existing: false, derived, linkage };
        }
      } else if (row.kind === 'deadline') {
        // 仅兼容 migration 011 前已经存在的历史收件；/internal 已禁止新建 deadline。
        if (!caseId) throw new Error('deadline 收件缺 case_id');
        if (!payload.name || !isDate(payload.due_on)) throw new Error('name/due_on 非法');
        const existing = db.prepare(
          'SELECT id FROM deadlines WHERE case_id=? AND TRIM(name)=? AND due_on=? ORDER BY id LIMIT 1'
        ).get(caseId, String(payload.name).trim(), payload.due_on);
        if (existing) {
          result = { entity: 'deadline', id: existing.id, linked_existing: true };
        } else {
          const info = db.prepare(
            `INSERT INTO deadlines (case_id, name, due_on, basis, calc_note, is_manual_override, severity)
             VALUES (?, ?, ?, ?, ?, 1, ?)`
          ).run(caseId, payload.name, payload.due_on, payload.basis || '', payload.calc_note || `采纳自收件 #${row.id}（${row.source}）`,
            ['critical', 'high', 'normal'].includes(payload.severity) ? payload.severity : 'normal');
          result = { entity: 'deadline', id: info.lastInsertRowid, linked_existing: false };
        }
      } else if (row.kind === 'task') {
        const title = String(payload.title || '').trim();
        if (!title) throw new Error('title 非法');
        const planDate = payload.plan_date || '';
        const dueOn = payload.due_on || '';
        const dueTime = payload.due_time || '';
        for (const [field, value] of [['plan_date', planDate], ['due_on', dueOn]]) {
          if (value && !isDate(value)) throw new Error(`${field} 非法`);
        }
        if (planDate && dueOn && planDate > dueOn) throw new Error('plan_date 不得晚于 due_on');
        if (dueTime && (!isTaskTime(dueTime) || !dueOn)) throw new Error('due_time 非法或缺少 due_on');
        const existing = db.prepare(
          "SELECT id FROM tasks WHERE case_id IS ? AND TRIM(title)=? AND status='open' ORDER BY id LIMIT 1"
        ).get(caseId || null, title);
        if (existing) {
          result = { entity: 'task', id: existing.id, linked_existing: true };
        } else {
          const caseRow = caseId ? db.prepare('SELECT id, stage FROM cases WHERE id=?').get(caseId) : null;
          const stage = payload.stage || row.stage || (caseRow?.stage || '');
          const note = payload.note || (payload.basis ? `推荐依据：${payload.basis}` : '');
          let feeItemId = null;
          if (row.subject_entity === 'fee' && row.subject_entity_id && caseId) {
            const fee = db.prepare('SELECT id FROM fee_items WHERE id=? AND case_id=?').get(row.subject_entity_id, caseId);
            if (fee) feeItemId = fee.id;
          }
          let deadlineId = null;
          const rawDeadlineId = payload.deadline_id || (row.subject_entity === 'deadline' ? row.subject_entity_id : null);
          if (rawDeadlineId && caseId) {
            const deadline = db.prepare('SELECT id FROM deadlines WHERE id=? AND case_id=?').get(rawDeadlineId, caseId);
            if (deadline) deadlineId = deadline.id;
          }
          const info = db.prepare(
            `INSERT INTO tasks (case_id, title, plan_date, due_on, due_time, deadline_id, fee_item_id, source_inbox_id, stage, priority, origin, note)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'llm', ?)`
          ).run(caseId || null, title, planDate, dueOn, dueTime, deadlineId, feeItemId, row.id, stage,
            ['high', 'normal', 'low'].includes(payload.priority) ? payload.priority : 'normal', note);
          result = { entity: 'task', id: info.lastInsertRowid, linked_existing: false };
        }
      } else {
        const info = db.prepare('INSERT INTO worklog (case_id, worked_on, content) VALUES (?, ?, ?)')
          .run(caseId || null, todayCN(), payload.content || payload.text || row.payload);
        result = { entity: 'worklog', id: info.lastInsertRowid, linked_existing: false };
      }

      const decided = db.prepare(
        `UPDATE inbox SET status='accepted',accepted_entity=?,accepted_entity_id=?,
           snooze_until='',decision_reason='',decided_at=datetime('now','+8 hours')
         WHERE id=? AND status='pending'`
      ).run(result.entity, result.id, row.id);
      if (decided.changes !== 1) {
        const error = new Error('该收件已裁决');
        error.code = 'inbox_decided';
        throw error;
      }
      audit(req.actor, 'inbox-accept', result.entity, result.id, `inbox #${row.id} (${row.source})`);
      return result;
    });
    res.json({ ok: true, created });
  } catch (error) {
    res.status(error.code === 'inbox_decided' ? 409 : 400).json({ error: error.message, code: error.code || 'inbox_invalid' });
  }
});

r.post('/inbox/:id/decline', (req, res) => {
  const row = db.prepare('SELECT * FROM inbox WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: '收件不存在' });
  if (row.status !== 'pending') return res.status(409).json({ error: '该收件已裁决' });
  const reason = String(req.body?.reason || '用户选择不再建议').trim().slice(0, 200);
  try {
    withImmediateTransaction(() => {
      const info = db.prepare(
        `UPDATE inbox SET status='declined',closed_by='user',snooze_until='',decision_reason=?,decided_at=datetime('now','+8 hours')
          WHERE id=? AND status='pending'`
      ).run(reason, row.id);
      if (info.changes !== 1) {
        const error = new Error('该收件已裁决');
        error.code = 'inbox_decided';
        throw error;
      }
      audit(req.actor, 'inbox-decline', 'inbox', row.id, row.source);
    });
    res.json({ ok: true });
  } catch (error) {
    res.status(error.code === 'inbox_decided' ? 409 : 400).json({ error: error.message });
  }
});

r.post('/inbox/:id/snooze', (req, res) => {
  const row = db.prepare('SELECT * FROM inbox WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: '收件不存在' });
  if (row.status !== 'pending') return res.status(409).json({ error: '该收件已裁决' });
  const until = req.body?.until;
  if (!isDate(until)) return res.status(400).json({ error: 'until 须为 YYYY-MM-DD' });
  if (until <= todayCN()) return res.status(400).json({ error: '延后日期必须晚于今天' });
  const reason = String(req.body?.reason || `延后至 ${until}`).trim().slice(0, 200);
  try {
    withImmediateTransaction(() => {
      const info = db.prepare(
        `UPDATE inbox SET status='snoozed',snooze_until=?,decision_reason=?
          WHERE id=? AND status='pending'`
      ).run(until, reason, row.id);
      if (info.changes !== 1) {
        const error = new Error('该收件已裁决');
        error.code = 'inbox_decided';
        throw error;
      }
      audit(req.actor, 'inbox-snooze', 'inbox', row.id, until);
    });
    res.json({ ok: true });
  } catch (error) {
    res.status(error.code === 'inbox_decided' ? 409 : 400).json({ error: error.message });
  }
});

// 恢复系统或 AI 助理自动收起的建议（人工弃置的建议不可经此入口复开）
r.post('/inbox/:id/reopen', (req, res) => {
  const row = db.prepare('SELECT * FROM inbox WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: '收件不存在' });
  if (row.status !== 'declined' || row.closed_by !== 'system') {
    return res.status(409).json({ error: '只能恢复系统或 AI 自动收起的建议', code: 'inbox_not_reopenable' });
  }
  try {
    const item = withImmediateTransaction(() => {
      const info = db.prepare(
        `UPDATE inbox
            SET status='pending', closed_by='', decision_reason='', decided_at='', snooze_until=''
          WHERE id=? AND status='declined' AND closed_by='system'`
      ).run(row.id);
      if (info.changes !== 1) {
        const error = new Error('只能恢复系统或 AI 自动收起的建议');
        error.code = 'inbox_not_reopenable';
        throw error;
      }
      audit(req.actor, 'inbox-reopen', 'inbox', row.id, row.source);
      return db.prepare('SELECT * FROM inbox WHERE id = ?').get(row.id);
    });
    res.json({ ok: true, item });
  } catch (error) {
    res.status(error.code === 'inbox_not_reopenable' ? 409 : 400).json({ error: error.message, code: error.code });
  }
});

export default r;
