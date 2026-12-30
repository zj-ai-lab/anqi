// Phase 2 回归测试：
// 1) 统一案件活快照（/internal/cases/byname/:name === /internal/agent-case-view）
//    - 突破 10 条日志盲区（35 条日志 -> worklog_recent 30 + older_summary 5 & milestones）
//    - 合并 llm-suggest + agent-propose 建议记忆 + pending_inbox + case_progress（不含金额）
// 2) 统一推荐去重闸门（already_open_task / already_done_task / duplicate_pending_inbox）
// 3) AI 闭环工具服务端路径（task_update / inbox_dismiss / skip_worklog / reopen / 越案拒绝 / 审计归因）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'anqi-phase2-loop-'));
process.env.DB_PATH = path.join(scratch, 'phase2.db');
process.env.ANJIAN_INTERNAL_KEY = 'phase2-internal-key';
delete process.env.ANJIAN_UNSAFE_NO_AUTH;

const { db } = await import('../src/db.js');
const { internalAuth } = await import('../src/middleware/auth.js');
const internalRouter = (await import('../src/routes/internal.js')).default;
const viewsRouter = (await import('../src/routes/views.js')).default;
const recordsRouter = (await import('../src/routes/records.js')).default;
const {
  bindSession, bindGlobalSession, offerSessionCases, grantSessionCase,
  unbindSession, _resetSessionRegistryForTest,
} = await import('../src/agent/session-registry.js');
const { todayCN } = await import('../src/lib/dates.js');

_resetSessionRegistryForTest();

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use('/internal', internalAuth, internalRouter);
app.use('/api', (req, _res, next) => { req.actor = 'web-test'; next(); }, viewsRouter, recordsRouter);

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

async function req(pathname, { method = 'GET', body, internal = false, sessionId, actor = 'dsh-agent' } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (internal) {
    headers['X-Anjian-Key'] = process.env.ANJIAN_INTERNAL_KEY;
    headers['X-Anjian-Actor'] = actor;
  }
  if (sessionId) headers['X-Anjian-Session-Id'] = sessionId;
  const response = await fetch(base + pathname, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = raw; }
  return { status: response.status, data, raw };
}

const ownName = '甲诉乙服务合同纠纷（二期测试）';
const ownCaseId = db.prepare(
  "INSERT INTO cases (name, procedure, stage, stage_entered_at, status) VALUES (?, '一审', '立案准备', '2026-12-01', 'active')"
).run(ownName).lastInsertRowid;
const otherCaseId = db.prepare(
  "INSERT INTO cases (name, procedure, stage, status) VALUES ('丙诉丁租赁纠纷（他案）', '一审', '立案准备', 'active')"
).run().lastInsertRowid;

const caseSession = 'phase2-case-session';
const globalSession = 'phase2-global-session';
bindSession(caseSession, ownCaseId);
bindGlobalSession(globalSession);
offerSessionCases(globalSession, [ownCaseId]);
grantSessionCase(globalSession, ownCaseId);

try {
  // ---- 1) 造 35 条日志（含里程碑）+ 收费（含敏感金额用于断言零泄漏） ----
  const insLog = db.prepare('INSERT INTO worklog (case_id, worked_on, content) VALUES (?, ?, ?)');
  insLog.run(ownCaseId, '2026-01-05', '阶段变更：接洽 → 立案准备');
  for (let i = 1; i <= 34; i++) {
    const day = String(((i - 1) % 28) + 1).padStart(2, '0');
    const month = i <= 10 ? '02' : '03';
    insLog.run(ownCaseId, `2026-${month}-${day}`, `常规记录 ${i}`);
  }
  db.prepare(
    "INSERT INTO fee_items (case_id, label, amount, amount_fen, status) VALUES (?, '敏感收费', 987654, 98765400, 'unpaid')"
  ).run(ownCaseId);
  const openTaskId = db.prepare(
    "INSERT INTO tasks (case_id, title, stage, status) VALUES (?, '核对起诉状落款', '立案准备', 'open')"
  ).run(ownCaseId).lastInsertRowid;
  const officeTaskId = db.prepare(
    "INSERT INTO tasks (case_id, title, status) VALUES (NULL, '所务周报整理', 'open')"
  ).run().lastInsertRowid;
  const otherTaskId = db.prepare(
    "INSERT INTO tasks (case_id, title, stage, status) VALUES (?, '他案待办', '立案准备', 'open')"
  ).run(otherCaseId).lastInsertRowid;

  // llm-suggest + agent-propose 双来源
  const llmSug = await req('/internal/inbox', {
    method: 'POST', internal: true,
    body: {
      kind: 'task', source: 'llm-suggest', case_id: ownCaseId,
      payload: { title: '联系法院确认立案窗口', priority: 'normal', basis: '准备就绪' },
      recommendation: { intent: 'case.next_action' },
    },
  });
  assert.equal(llmSug.status, 201, llmSug.raw);

  const agentProp = await req('/internal/agent-proposals', {
    method: 'POST', internal: true,
    body: {
      session_id: caseSession, proposal_id: 'p2-prop-1',
      payload: { title: '准备委托书原件', priority: 'normal', basis: '材料缺原件' },
      source_ref: { session_id: caseSession, call_id: 'c1', root_call_id: 'r1' },
    },
  });
  assert.equal(agentProp.status, 201, agentProp.raw);

  const otherInboxId = db.prepare(
    `INSERT INTO inbox (kind, payload, source, case_id, status, intent_key, content_key, state_fingerprint, last_seen_at)
     VALUES ('task', '{"title":"他案建议"}', 'agent-propose', ?, 'pending', 'v1:agent-proposal', '他案建议', 'p-other', datetime('now','+8 hours'))`
  ).run(otherCaseId).lastInsertRowid;

  // 统一快照一致性 + 日志突破 10 条 + 无金额泄漏
  const byName = await req(`/internal/cases/byname/${encodeURIComponent(ownName)}`, { internal: true });
  const scoped = await req('/internal/agent-case-view', { internal: true, sessionId: caseSession });
  assert.equal(byName.status, 200);
  assert.equal(scoped.status, 200);
  assert.deepEqual(scoped.data, byName.data, 'byname 与 agent-case-view 必须返回同一份统一快照');
  assert.equal(scoped.data.worklog_recent.length, 30);
  assert.equal(scoped.data.worklog_older_summary.total_count, 35);
  assert.equal(scoped.data.worklog_older_summary.omitted_count, 5);
  assert.ok(scoped.data.worklog_older_summary.milestones.some((m) => m.content.includes('阶段变更：接洽 → 立案准备')));
  const recSources = new Set(scoped.data.recommendations_recent.map((r) => r.source));
  assert.ok(recSources.has('llm-suggest') && recSources.has('agent-propose'), 'recommendations_recent 应合并双来源');
  assert.equal(scoped.data.pending_inbox.length, 2);
  assert.equal(scoped.data.case_progress.unpaid_fees_count, 1);
  assert.equal(scoped.data.case_progress.next_stage, '已立案');
  assert.equal(JSON.stringify(scoped.data).includes('987654'), false, '快照绝不得泄露收费金额');

  // ---- 2) 统一去重闸门 ----
  const dupOpenAgent = await req('/internal/agent-proposals', {
    method: 'POST', internal: true,
    body: {
      session_id: caseSession, proposal_id: 'p2-dup-open',
      payload: { title: '核对起诉状落款', priority: 'normal' },
      source_ref: { session_id: caseSession, call_id: 'c2', root_call_id: 'r2' },
    },
  });
  assert.equal(dupOpenAgent.status, 200);
  assert.equal(dupOpenAgent.data.reason, 'already_open_task');

  const dupPendingCross = await req('/internal/agent-proposals', {
    method: 'POST', internal: true,
    body: {
      session_id: caseSession, proposal_id: 'p2-dup-llm',
      payload: { title: '联系法院确认立案窗口', priority: 'normal' },
      source_ref: { session_id: caseSession, call_id: 'c3', root_call_id: 'r3' },
    },
  });
  assert.equal(dupPendingCross.status, 200);
  assert.equal(dupPendingCross.data.reason, 'duplicate_pending_inbox');

  const dupPendingCrossRev = await req('/internal/inbox', {
    method: 'POST', internal: true,
    body: {
      kind: 'task', source: 'llm-suggest', case_id: ownCaseId,
      payload: { title: '准备委托书原件', priority: 'normal', basis: '重复推荐' },
      recommendation: { intent: 'case.stale_followup' },
    },
  });
  assert.equal(dupPendingCrossRev.status, 200);
  assert.equal(dupPendingCrossRev.data.reason, 'duplicate_pending_inbox');

  // ---- 3) task_update + skip_worklog + auto-dismiss + change_log ----
  const taskFollow = await req('/internal/inbox', {
    method: 'POST', internal: true,
    body: {
      kind: 'task', source: 'llm-suggest', case_id: ownCaseId,
      payload: { title: '跟进起诉状落款', priority: 'normal', basis: '仍未结' },
      recommendation: { intent: 'task.follow_up', subject_id: openTaskId },
    },
  });
  assert.equal(taskFollow.status, 201);

  const worklogBefore = db.prepare('SELECT COUNT(*) c FROM worklog WHERE case_id=?').get(ownCaseId).c;
  const crossTaskUpdate = await req('/internal/agent-proposals', {
    method: 'POST', internal: true,
    body: { mode: 'direct', kind: 'task_update', session_id: caseSession, payload: { id: otherTaskId, status: 'done' } },
  });
  assert.equal(crossTaskUpdate.status, 404, '不得跨案核销待办');

  const settleSkip = await req('/internal/agent-proposals', {
    method: 'POST', internal: true,
    body: {
      mode: 'direct', kind: 'task_update', session_id: caseSession,
      payload: { id: openTaskId, status: 'done', skip_worklog: true },
    },
  });
  assert.equal(settleSkip.status, 200, settleSkip.raw);
  assert.equal(settleSkip.data.outcome, 'updated');
  assert.equal(settleSkip.data.previous_status, 'open');
  assert.equal(settleSkip.data.completion_worklog_id, undefined);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM worklog WHERE case_id=?').get(ownCaseId).c, worklogBefore, 'skip_worklog=true 不得重复写日志');
  assert.ok(settleSkip.data.dismissed_inbox.some((r) => r.id === taskFollow.data.item_id), '核销待办应联动收起 task.follow_up');

  const taskActor = db.prepare(
    "SELECT actor FROM change_log WHERE entity='task' AND entity_id=? AND field='status' ORDER BY id DESC LIMIT 1"
  ).get(openTaskId)?.actor;
  assert.equal(taskActor, 'dsh-agent', 'change_log 应记录 dsh-agent 归因');

  // 已完成待办去重闸门
  const dupDone = await req('/internal/agent-proposals', {
    method: 'POST', internal: true,
    body: {
      session_id: caseSession, proposal_id: 'p2-dup-done',
      payload: { title: '核对起诉状落款', priority: 'normal' },
      source_ref: { session_id: caseSession, call_id: 'c4', root_call_id: 'r4' },
    },
  });
  assert.equal(dupDone.status, 200);
  assert.equal(dupDone.data.reason, 'already_done_task');

  // global scope 不带 case_id 只能核销所务待办（不能改案件待办）
  const officeDone = await req('/internal/agent-proposals', {
    method: 'POST', internal: true,
    body: { mode: 'direct', kind: 'task_update', session_id: globalSession, payload: { id: officeTaskId, status: 'done' } },
  });
  assert.equal(officeDone.status, 200, officeDone.raw);
  assert.ok(officeDone.data.completion_worklog_id > 0, '未传 skip_worklog 应自动生成 AI 完成日志');
  const aiLog = db.prepare('SELECT created_by FROM worklog WHERE id=?').get(officeDone.data.completion_worklog_id);
  assert.equal(aiLog.created_by, 'ai');

  // ---- 4) inbox_dismiss + reopen + user-declined 保护 ----
  const crossDismiss = await req('/internal/agent-proposals', {
    method: 'POST', internal: true,
    body: { mode: 'direct', kind: 'inbox_dismiss', session_id: caseSession, payload: { id: otherInboxId, reason: '越案' } },
  });
  assert.equal(crossDismiss.status, 404);

  const missingCaseDismiss = await req('/internal/agent-proposals', {
    method: 'POST', internal: true,
    body: { mode: 'direct', kind: 'inbox_dismiss', session_id: globalSession, payload: { id: agentProp.data.item_id, reason: '缺案件' } },
  });
  assert.equal(missingCaseDismiss.status, 400);

  const dismissed = await req('/internal/agent-proposals', {
    method: 'POST', internal: true,
    body: {
      mode: 'direct', kind: 'inbox_dismiss', session_id: caseSession,
      payload: { id: agentProp.data.item_id, reason: '律师已带回原件' },
    },
  });
  assert.equal(dismissed.status, 200, dismissed.raw);
  assert.equal(dismissed.data.outcome, 'dismissed');
  assert.equal(dismissed.data.item.closed_by, 'system');
  assert.match(dismissed.data.item.decision_reason, /^AI 助理收起：/);

  const alreadyDecided = await req('/internal/agent-proposals', {
    method: 'POST', internal: true,
    body: {
      mode: 'direct', kind: 'inbox_dismiss', session_id: caseSession,
      payload: { id: agentProp.data.item_id, reason: '重复收起' },
    },
  });
  assert.equal(alreadyDecided.status, 409);

  const reopened = await req(`/api/inbox/${agentProp.data.item_id}/reopen`, { method: 'POST', body: {} });
  assert.equal(reopened.status, 200);
  assert.equal(reopened.data.item.status, 'pending');
  assert.equal(reopened.data.item.closed_by, '');

  // 人工弃置不可经 /reopen 恢复
  await req(`/api/inbox/${llmSug.data.item_id}/decline`, { method: 'POST', body: { reason: '人工不要' } });
  const denyReopen = await req(`/api/inbox/${llmSug.data.item_id}/reopen`, { method: 'POST', body: {} });
  assert.equal(denyReopen.status, 409);

  // ---- 5) direct event write 返回 stage_suggestion / dismissed_inbox ----
  const directEv = await req('/internal/agent-proposals', {
    method: 'POST', internal: true,
    body: {
      mode: 'direct', kind: 'event', session_id: caseSession,
      payload: { type: 'filed', occurred_on: todayCN() },
    },
  });
  assert.equal(directEv.status, 201, directEv.raw);
  assert.equal(directEv.data.stage_suggestion?.suggested_stage, '已立案');

  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  console.log('case snapshot + agent closed-loop tests: unified view, 35 worklogs summary, dedup gate, task_update, inbox_dismiss, reopen, audit attribution passed');
} finally {
  unbindSession(caseSession);
  unbindSession(globalSession);
  server.close();
  db.close();
  fs.rmSync(scratch, { recursive: true, force: true });
}
