// Phase 1 确定性硬联动 HTTP 端到端测试：
// 收件采纳溯源、阶段变更自动收起与残留待办、批量结清、事件推进建议、期限/款项联动、结案隔离与恢复、阶段模板全覆盖。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'anjian-linkage-http-'));
const dbPath = path.join(scratch, 'linkage.db');
const logPath = path.join(scratch, 'server.log');
const port = 42000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const internalKey = 'linkage-http-key';
const log = fs.openSync(logPath, 'w');
const child = spawn(process.execPath, ['server.js'], {
  cwd: root,
  env: {
    ...process.env,
    DB_PATH: dbPath,
    PORT: String(port),
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    ANJIAN_UNSAFE_NO_AUTH: '1',
    ANJIAN_INTERNAL_KEY: internalKey,
  },
  stdio: ['ignore', log, log],
});
let db;

async function waitReady() {
  for (let i = 0; i < 80; i++) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}`);
    try { if ((await fetch(base + '/healthz')).ok) return; } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('server did not start');
}

async function request(method, route, body, expected = 200, internal = false) {
  const headers = { 'Content-Type': 'application/json' };
  if (internal) headers['X-Anjian-Key'] = internalKey;
  const response = await fetch(base + route, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = raw; }
  assert.equal(response.status, expected, `${method} ${route}: ${response.status} ${raw}`);
  return data;
}

try {
  await waitReady();
  db = new Database(dbPath);
  db.pragma('foreign_keys = ON');

  // 1) 创建测试案件 + 收费节点 + 初始待办
  const createdCase = await request('POST', '/api/cases', {
    name: '甲诉乙买卖合同纠纷（联动测试）',
    procedure: '一审',
    stage: '立案准备',
    accepted_at: '2026-06-01',
  });
  const caseId = createdCase.id;
  const fee = await request('POST', `/api/cases/${caseId}/fees`, {
    label: '一审律师费',
    amount: 20000,
    due_on: '2026-12-31',
  });
  const oldStageTask = await request('POST', `/api/tasks`, {
    case_id: caseId,
    title: '准备立案材料',
    stage: '立案准备',
  });

  // 2) 入队 llm-suggest (case.next_action / fee.collect / stale_followup / deadline_review) + agent-propose
  const nextAct = await request('POST', '/internal/inbox', {
    kind: 'task',
    source: 'llm-suggest',
    case_id: caseId,
    payload: { title: '核对起诉状落款', priority: 'normal', basis: '立案前未核对签名页' },
    recommendation: { intent: 'case.next_action' },
  }, 201, true);
  assert.equal(nextAct.item.stage, '立案准备');

  const feeSuggest = await request('POST', '/internal/inbox', {
    kind: 'task',
    source: 'llm-suggest',
    case_id: caseId,
    payload: { title: '催收一审律师费', priority: 'high', basis: '款项即将到期' },
    recommendation: { intent: 'fee.collect', subject_id: fee.id },
  }, 201, true);
  assert.equal(feeSuggest.item.subject_entity, 'fee');
  assert.equal(feeSuggest.item.subject_entity_id, fee.id);

  // 直接向数据库插入一条同案 agent-propose 模拟（避免依赖 supervisor session 注册）
  const agentInboxId = db.prepare(
    `INSERT INTO inbox (kind, payload, source, source_ref, case_id, stage, intent_key, content_key, state_fingerprint, last_seen_at)
     VALUES ('task', ?, 'agent-propose', '{}', ?, '立案准备', 'v1:agent-proposal', '补充代理词', 'prop-1', datetime('now','+8 hours'))`
  ).run(JSON.stringify({ title: '补充代理词', priority: 'normal', basis: '助理分析建议' }), caseId).lastInsertRowid;

  const taskFollow = await request('POST', '/internal/inbox', {
    kind: 'task',
    source: 'llm-suggest',
    case_id: caseId,
    payload: { title: '跟进准备立案材料', priority: 'normal', basis: '待办尚未完成' },
    recommendation: { intent: 'task.follow_up', subject_id: oldStageTask.id },
  }, 201, true);

  // 采纳 nextAct：任务必须带出 basis、stage、source_inbox_id
  const acceptedNext = await request('POST', `/api/inbox/${nextAct.item_id}/accept`, {});
  const nextTask = db.prepare('SELECT * FROM tasks WHERE id=?').get(acceptedNext.created.id);
  assert.equal(nextTask.stage, '立案准备');
  assert.equal(nextTask.source_inbox_id, nextAct.item_id);
  assert.match(nextTask.note, /立案前未核对签名页/);

  // 采纳 feeSuggest：任务必须关联 fee_item_id
  const acceptedFee = await request('POST', `/api/inbox/${feeSuggest.item_id}/accept`, {});
  const feeTask = db.prepare('SELECT * FROM tasks WHERE id=?').get(acceptedFee.created.id);
  assert.equal(feeTask.fee_item_id, fee.id);
  assert.equal(feeTask.source_inbox_id, feeSuggest.item_id);

  // 再入队一条 pending 的 fee.collect（另建一笔款项）用于验证切阶段不误收起收费建议
  const fee2 = await request('POST', `/api/cases/${caseId}/fees`, {
    label: '二期风险款',
    amount: 5000,
    due_on: '2026-12-31',
  });
  const fee2Suggest = await request('POST', '/internal/inbox', {
    kind: 'task',
    source: 'llm-suggest',
    case_id: caseId,
    payload: { title: '催收二期风险款', priority: 'normal', basis: '合同约定' },
    recommendation: { intent: 'fee.collect', subject_id: fee2.id },
  }, 201, true);

  // 再入队一条 pending 的 case.next_action（因为上一条已被采纳且其待办完成/变更后需要测切阶段收起）
  await request('PATCH', `/api/tasks/${nextTask.id}`, { status: 'done' });
  const pendingNext = await request('POST', '/internal/inbox', {
    kind: 'task',
    source: 'llm-suggest',
    case_id: caseId,
    payload: { title: '立案前再核对管辖', priority: 'normal', basis: '旧阶段建议' },
    recommendation: { intent: 'case.next_action' },
  }, 201, true);

  // 3) 阶段变更：立案准备 -> 已立案
  const stageRes = await request('PATCH', `/api/cases/${caseId}`, { stage: '已立案' });
  assert.ok(stageRes.templated.length >= 1, '已立案应铺模板待办');
  assert.ok(stageRes.dismissed_inbox.some((row) => row.id === pendingNext.item_id), '旧阶段 next_action 应被收起');
  assert.ok(stageRes.dismissed_inbox.some((row) => row.id === Number(agentInboxId)), '旧阶段 agent-propose 应被收起');
  assert.equal(db.prepare('SELECT closed_by FROM inbox WHERE id=?').get(pendingNext.item_id).closed_by, 'system');
  assert.equal(db.prepare('SELECT status FROM inbox WHERE id=?').get(fee2Suggest.item_id).status, 'pending', '收费建议跨阶段保留');
  assert.ok(stageRes.stale_stage_tasks.some((t) => t.id === oldStageTask.id), 'stale_stage_tasks 应包含旧阶段未结待办');
  assert.equal(stageRes.missing_event_suggestion?.suggested_event_type, 'filed', '未录立案事件时应提示补录');

  // 系统自动收起后，新阶段允许立即重新推荐
  const reproposed = await request('POST', '/internal/inbox', {
    kind: 'task',
    source: 'llm-suggest',
    case_id: caseId,
    payload: { title: '跟进立案缴费', priority: 'normal', basis: '已进入已立案阶段' },
    recommendation: { intent: 'case.next_action' },
  }, 201, true);
  assert.equal(reproposed.item.stage, '已立案');

  // 4) 批量核销旧阶段待办：联动生成日志并收起对应 task.follow_up 建议
  // （taskFollow 在上一轮切阶段时已被收起，此处另建一条针对该未结待办的新跟进建议）
  assert.equal(db.prepare('SELECT status, closed_by FROM inbox WHERE id=?').get(taskFollow.item_id).closed_by, 'system');
  const taskFollow2 = await request('POST', '/internal/inbox', {
    kind: 'task',
    source: 'llm-suggest',
    case_id: caseId,
    payload: { title: '再次跟进准备立案材料', priority: 'normal', basis: '跨阶段仍未完成' },
    recommendation: { intent: 'task.follow_up', subject_id: oldStageTask.id },
  }, 201, true);
  const batchRes = await request('POST', '/api/tasks/batch-settle', {
    ids: [oldStageTask.id],
    status: 'done',
  });
  assert.deepEqual(batchRes.updated_ids, [oldStageTask.id]);
  assert.equal(batchRes.completion_worklogs.length, 1);
  assert.ok(batchRes.dismissed_inbox.some((row) => row.id === taskFollow2.item_id));
  assert.equal(db.prepare('SELECT status FROM inbox WHERE id=?').get(taskFollow2.item_id).status, 'declined');
  assert.equal(db.prepare('SELECT closed_by FROM inbox WHERE id=?').get(taskFollow2.item_id).closed_by, 'system');

  // 5) 录程序事件：向前推荐阶段 + 自动收起 stale_followup / deadline_review；不向后建议
  const staleSuggest = await request('POST', '/internal/inbox', {
    kind: 'task',
    source: 'llm-suggest',
    case_id: caseId,
    payload: { title: '停滞跟进', priority: 'normal', basis: '超过30天未动' },
    recommendation: { intent: 'case.stale_followup' },
  }, 201, true);
  const dlReviewSuggest = await request('POST', '/internal/inbox', {
    kind: 'task',
    source: 'llm-suggest',
    case_id: caseId,
    payload: { title: '核对期限缺口', priority: 'normal', basis: '无在追期限' },
    recommendation: { intent: 'case.deadline_review' },
  }, 201, true);

  const judgmentEv = await request('POST', `/api/cases/${caseId}/events`, {
    type: 'judgment_served',
    occurred_on: '2026-07-01',
    service_method: '电子送达',
  });
  assert.equal(judgmentEv.stage_suggestion?.suggested_stage, '上诉期');
  assert.ok(judgmentEv.dismissed_inbox.some((r) => r.id === staleSuggest.item_id));
  assert.ok(judgmentEv.dismissed_inbox.some((r) => r.id === dlReviewSuggest.item_id));

  // 推进至上诉期后再录更早事件（served），绝不能向后建议
  await request('PATCH', `/api/cases/${caseId}`, { stage: '上诉期' });
  const backwardEv = await request('POST', `/api/cases/${caseId}/events`, {
    type: 'served',
    occurred_on: '2026-06-10',
  });
  assert.equal(backwardEv.stage_suggestion, undefined, '不得向后建议退回送达答辩');

  // 6) 期限完成返回关联待办
  const deadline = await request('POST', `/api/cases/${caseId}/deadlines`, {
    name: '自定核对死线',
    due_on: '2026-08-01',
  });
  const dlTask = await request('POST', '/api/tasks', {
    case_id: caseId,
    title: '核对证据原件',
    deadline_id: deadline.id,
  });
  const dlDone = await request('PATCH', `/api/deadlines/${deadline.id}`, { status: 'done' });
  assert.ok(dlDone.linked_open_tasks.some((t) => t.id === dlTask.id));

  // 7) 收费已收/减免：收起对应 fee.collect 建议并返回 linked_open_tasks
  const feePaid = await request('PATCH', `/api/fees/${fee.id}`, { status: 'paid', version: fee.version });
  assert.ok(feePaid.linked_open_tasks.some((t) => t.id === feeTask.id));
  const fee2Waived = await request('PATCH', `/api/fees/${fee2.id}`, { status: 'waived', version: fee2.version });
  assert.ok(fee2Waived.dismissed_inbox.some((r) => r.id === fee2Suggest.item_id));

  // 8) 结案自动收起全部 pending/snoozed、digest/counts 隐藏、拦截新建议；重开后恢复待办可见
  const preClosePending = await request('POST', '/internal/inbox', {
    kind: 'task',
    source: 'llm-suggest',
    case_id: caseId,
    payload: { title: '结案前待裁决', priority: 'normal', basis: '测试' },
    recommendation: { intent: 'case.next_action' },
  }, 201, true);
  const closeRes = await request('PATCH', `/api/cases/${caseId}`, { status: 'closed', closed_on: '2026-07-02' });
  assert.ok(closeRes.dismissed_inbox.some((r) => r.id === preClosePending.item_id));
  assert.ok(closeRes.remaining_open_tasks.length >= 1, '结案应返回剩余未结待办');

  const digestClosed = await request('GET', '/api/digest');
  assert.equal(digestClosed.all_tasks.some((t) => t.case_id === caseId), false, '结案案件待办不得出现在看板');
  const countsClosed = await request('GET', '/api/counts');
  assert.equal(countsClosed.inbox_pending, 0);

  const blockedSuggest = await request('POST', '/internal/inbox', {
    kind: 'task',
    source: 'llm-suggest',
    case_id: caseId,
    payload: { title: '不应入队', priority: 'normal', basis: '测试' },
    recommendation: { intent: 'case.next_action' },
  }, 200, true);
  assert.equal(blockedSuggest.created, false);
  assert.equal(blockedSuggest.reason, 'case_inactive');

  await request('PATCH', `/api/cases/${caseId}`, { status: 'active' });
  const digestReopened = await request('GET', '/api/digest');
  assert.equal(digestReopened.all_tasks.some((t) => t.case_id === caseId), true, '重开案件后保留的待办应重新可见');

  // 9) 阶段模板全覆盖：二审 / 行政一审 / 行政复议 / 仲裁 / 非诉
  for (const [proc, stage] of [
    ['二审', '已立案'],
    ['行政一审', '已立案'],
    ['行政复议', '已受理'],
    ['仲裁', '已受理'],
    ['非诉', '进行中'],
  ]) {
    const c = await request('POST', '/api/cases', {
      name: `模板覆盖-${proc}（虚构）`,
      procedure: proc,
      stage: proc === '非诉' ? '接洽' : (proc === '二审' ? '上诉准备' : (proc === '行政一审' ? '立案准备' : '申请准备')),
    });
    const moved = await request('PATCH', `/api/cases/${c.id}`, { stage });
    assert.ok(moved.templated.length >= 1, `${proc}/${stage} 应铺出模板待办`);
  }

  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  console.log('case linkage HTTP tests: provenance, stage dismiss, batch settle, event forward suggest, fee/deadline linkage, close/reopen, templates passed');
} finally {
  child.kill('SIGTERM');
  db?.close();
  fs.closeSync(log);
  fs.rmSync(scratch, { recursive: true, force: true });
}
