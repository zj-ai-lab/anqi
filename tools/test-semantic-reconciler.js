// Phase 3 语义自动核销 + 阶段跃迁防抖自动重评：
//   Part A：单元测试（注入 fetchFn，验证 thinking disabled、隐私白名单、短电路、越界 ID 拦截、
//           高低置信度分流、inbox 自动收起、防抖合并、stop() 清理）。
//   Part B：真实 server.js + 回环 mock OpenAI 服务 + SSE linkage 推送 + hint 确认/忽略 +
//           AI 核销撤销 + 合成日志防循环 + 设置开关 + SIGTERM 干净退出。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'anqi-semantic-reconcile-'));
process.env.DB_PATH = path.join(scratch, 'unit.db');

const { db } = await import('../src/db.js');
const { createSemanticReconciler } = await import('../src/lib/semantic-reconciler.js');
const { enqueueLlmSuggestion } = await import('../src/lib/recommendations.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function jsonRes(obj, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({
      choices: [{ message: { content: JSON.stringify(obj) } }],
    }),
  };
}

try {
  // ══════════════════ Part A: 单元测试 ══════════════════
  const c1 = db.prepare(
    `INSERT INTO cases (name, procedure, stage, status, client, opponent, case_no, court)
     VALUES ('隐私测试案（虚构）', '一审', '诉前', 'active', '林测试委托人', '赵测试对方', '（2026）粤0105民初9999号', '南山模拟法院')`
  ).run().lastInsertRowid;
  const c2 = db.prepare(
    "INSERT INTO cases (name, procedure, stage, status) VALUES ('他案（虚构）', '一审', '已立案', 'active')"
  ).run().lastInsertRowid;
  db.prepare(
    "INSERT INTO contacts (case_id, role, name, phone) VALUES (?, '当事人', '林测试委托人', '13900008888')"
  ).run(c1);
  db.prepare(
    "INSERT INTO fee_items (case_id, label, amount, amount_fen, status) VALUES (?, '代理费', 88888, 8888800, 'unpaid')"
  ).run(c1);

  const foreignTask = db.prepare(
    "INSERT INTO tasks (case_id, title, stage, status) VALUES (?, '他案待办', '已立案', 'open')"
  ).run(c2).lastInsertRowid;

  // 1) 无候选时 0 LLM 调用
  let calls = [];
  const emptyLog = db.prepare(
    "INSERT INTO worklog (case_id, worked_on, content) VALUES (?, '2026-12-30', '今天整理了卷宗')"
  ).run(c1).lastInsertRowid;
  const rec = createSemanticReconciler({
    database: db,
    env: { DEEPSEEK_API_KEY: 'sk-unit-fake', DEEPSEEK_BASE_URL: 'https://mock.invalid' },
    debounceMs: 30,
    fetchFn: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return jsonRes({ task_matches: [], inbox_matches: [] });
    },
  });
  const skipRes = await rec.reconcileAfterFact({ caseId: c1, sourceEntity: 'worklog', sourceId: emptyLog });
  assert.equal(skipRes.skipped, 'no_candidates');
  assert.equal(calls.length, 0, '无待办/收件候选时不得调用 LLM');
  rec.stop();

  // 2) 高置信度自动核销 + 中置信度提示 + 越界 ID 拦截 + inbox 收起 + 隐私 + thinking disabled
  const tHigh = db.prepare(
    "INSERT INTO tasks (case_id, title, stage, status) VALUES (?, '邮寄立案材料给法院', '诉前', 'open')"
  ).run(c1).lastInsertRowid;
  const tMed = db.prepare(
    "INSERT INTO tasks (case_id, title, stage, status) VALUES (?, '向委托人核对证据原件', '诉前', 'open')"
  ).run(c1).lastInsertRowid;
  const followInbox = enqueueLlmSuggestion({
    caseId: c1,
    payload: { title: '跟进立案材料寄送', priority: 'normal', basis: '原待办未结' },
    recommendation: { intent: 'task.follow_up', subject_id: tHigh },
  }).item_id;
  const directInbox = enqueueLlmSuggestion({
    caseId: c1,
    payload: { title: '确认送达地址确认书', priority: 'normal', basis: '诉前常规动作' },
    recommendation: { intent: 'case.next_action' },
  }).item_id;
  const logId = db.prepare(
    "INSERT INTO worklog (case_id, worked_on, content) VALUES (?, '2026-12-30', '已通过EMS寄出立案材料，并微信发了原件清单等回复；同时已填写送达地址确认书')"
  ).run(c1).lastInsertRowid;
  const worklogCountBefore = db.prepare('SELECT COUNT(*) AS c FROM worklog WHERE case_id = ?').get(c1).c;

  calls = [];
  const emitted = [];
  const rec2 = createSemanticReconciler({
    database: db,
    env: { DEEPSEEK_API_KEY: 'sk-unit-fake', DEEPSEEK_BASE_URL: 'https://mock.invalid' },
    debounceMs: 30,
    fetchFn: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      const userMsg = JSON.parse(init.body).messages[1].content;
      if (userMsg.includes('new_fact')) {
        return jsonRes({
          task_matches: [
            { id: tHigh, confidence: 'high', reason: '日志明确已寄出立案材料' },
            { id: tMed, confidence: 'medium', reason: '已发清单等待回复' },
            { id: foreignTask, confidence: 'high', reason: '越权他案ID' },
            { id: 999999, confidence: 'high', reason: '幻觉ID' },
          ],
          inbox_matches: [
            { id: directInbox, confidence: 'high', reason: '已填写送达地址确认书' },
            { id: 999998, confidence: 'high', reason: '幻觉收件ID' },
          ],
        });
      }
      return jsonRes({
        should_suggest: true,
        title: '核对答辩期起算并排期',
        priority: 'high',
        basis: '已进入送达答辩阶段，现有待办尚未覆盖',
      });
    },
  });
  rec2.events.on('updated', (p) => emitted.push(p));

  const out = await rec2.reconcileAfterFact({ caseId: c1, sourceEntity: 'worklog', sourceId: logId });
  assert.deepEqual(out.auto_settled_ids, [tHigh]);
  assert.deepEqual(out.hint_task_ids, [tMed]);
  assert.ok(out.dismissed_inbox_ids.includes(followInbox));
  assert.ok(out.dismissed_inbox_ids.includes(directInbox));

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body.thinking, { type: 'disabled' });
  assert.deepEqual(calls[0].body.response_format, { type: 'json_object' });
  assert.equal(calls[0].body.temperature, 0);
  const promptText = JSON.stringify(calls[0].body);
  for (const secret of ['林测试委托人', '赵测试对方', '9999号', '13900008888', '88888', '南山模拟法院']) {
    assert.equal(promptText.includes(secret), false, `隐私泄露：prompt 不得包含 ${secret}`);
  }

  // DB 状态校验
  const highRow = db.prepare('SELECT status, settled_by, settled_reason, settled_source_entity, settled_source_id FROM tasks WHERE id = ?').get(tHigh);
  assert.equal(highRow.status, 'done');
  assert.equal(highRow.settled_by, 'ai');
  assert.equal(highRow.settled_source_entity, 'worklog');
  assert.equal(highRow.settled_source_id, logId);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM worklog WHERE case_id = ?').get(c1).c, worklogCountBefore, 'AI 自动核销不得重复造日志');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(tMed).status, 'open');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(foreignTask).status, 'open', '不得核销他案待办');

  const hintRow = db.prepare('SELECT status, reason FROM task_reconcile_hints WHERE task_id = ?').get(tMed);
  assert.equal(hintRow.status, 'pending');
  assert.equal(db.prepare('SELECT status, closed_by FROM inbox WHERE id = ?').get(followInbox).closed_by, 'system');
  const directRow = db.prepare('SELECT status, closed_by, decision_reason FROM inbox WHERE id = ?').get(directInbox);
  assert.equal(directRow.status, 'declined');
  assert.equal(directRow.closed_by, 'system');
  assert.ok(directRow.decision_reason.startsWith('AI 对账收起：'));
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].kind, 'reconcile');

  // 3) 阶段重评防抖合并（3 次连续变更 -> 仅发 1 次 LLM 请求，old_stage 保留初始值）
  calls = [];
  db.prepare("UPDATE cases SET stage = '送达答辩' WHERE id = ?").run(c1);
  rec2.scheduleStageReeval({ caseId: c1, oldStage: '诉前', newStage: '已立案' });
  rec2.scheduleStageReeval({ caseId: c1, oldStage: '已立案', newStage: '举证' });
  rec2.scheduleStageReeval({ caseId: c1, oldStage: '举证', newStage: '送达答辩' });
  await sleep(120);
  assert.equal(calls.length, 1, '连续阶段变更应防抖合并为 1 次调用');
  const stagePayload = JSON.parse(calls[0].body.messages[1].content);
  assert.equal(stagePayload.old_stage, '诉前');
  assert.equal(stagePayload.stage, '送达答辩');
  const stagePromptText = JSON.stringify(calls[0].body);
  for (const secret of ['林测试委托人', '赵测试对方', '9999号', '13900008888', '88888', '南山模拟法院']) {
    assert.equal(stagePromptText.includes(secret), false, `阶段重评隐私泄露：不得包含 ${secret}`);
  }
  const newInbox = db.prepare(
    "SELECT stage, source, status, payload FROM inbox WHERE case_id = ? AND source = 'llm-suggest' AND status = 'pending' ORDER BY id DESC LIMIT 1"
  ).get(c1);
  assert.ok(newInbox, '阶段重评应生成新的待裁决建议');
  assert.equal(newInbox.stage, '送达答辩');
  assert.ok(newInbox.payload.includes('核对答辩期起算并排期'));

  // 4) stop() 取消未触发定时器
  calls = [];
  rec2.scheduleStageReeval({ caseId: c1, oldStage: '送达答辩', newStage: '送达答辩' });
  rec2.stop();
  await sleep(80);
  assert.equal(calls.length, 0, 'stop() 后不得触发待发防抖请求');

  // 5) TOCTOU 回归：阶段重评在途期间案件切到新阶段，旧阶段返回必须被丢弃
  const cRace = db.prepare(
    "INSERT INTO cases (name, procedure, stage, status) VALUES ('阶段竞态测试案（虚构）', '一审', '已立案', 'active')"
  ).run().lastInsertRowid;
  const recRace = createSemanticReconciler({
    database: db,
    env: { DEEPSEEK_API_KEY: 'sk-unit-fake', DEEPSEEK_BASE_URL: 'https://mock.invalid' },
    fetchFn: async () => {
      db.prepare("UPDATE cases SET stage = '送达答辩' WHERE id = ?").run(cRace);
      return jsonRes({
        should_suggest: true,
        title: '旧阶段已立案过时建议',
        priority: 'normal',
        basis: '旧阶段在途返回',
      });
    },
  });
  const raceOut = await recRace.runStageReevalNow({ caseId: cRace, oldStage: '诉前', newStage: '已立案' });
  assert.equal(raceOut.skipped, 'stage_superseded');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM inbox WHERE case_id = ?').get(cRace).c, 0, '过期阶段重评不得写进新阶段收件箱');
  recRace.stop();

  // 6) 唯一索引回归：系统收起 FP_A -> 状态变化建活跃 FP_B -> 状态回退 FP_A，不得触发 SQLITE_CONSTRAINT_UNIQUE
  const cRevert = db.prepare(
    "INSERT INTO cases (name, procedure, stage, status) VALUES ('指纹回退测试案（虚构）', '一审', '已立案', 'active')"
  ).run().lastInsertRowid;
  const rA = enqueueLlmSuggestion({
    caseId: cRevert,
    payload: { title: '建议A', priority: 'normal', basis: '状态A' },
    recommendation: { intent: 'case.next_action' },
  });
  assert.equal(rA.created, true);
  db.prepare("UPDATE inbox SET status='declined', closed_by='system', decision_reason='AI 对账收起：临时完成' WHERE id=?").run(rA.item_id);
  const tmpTask = db.prepare("INSERT INTO tasks (case_id, title, status) VALUES (?, '临时任务', 'open')").run(cRevert).lastInsertRowid;
  const rB = enqueueLlmSuggestion({
    caseId: cRevert,
    payload: { title: '建议B', priority: 'normal', basis: '状态B' },
    recommendation: { intent: 'case.next_action' },
  });
  assert.equal(rB.created, true);
  db.prepare('DELETE FROM tasks WHERE id = ?').run(tmpTask);
  const rRevert = enqueueLlmSuggestion({
    caseId: cRevert,
    payload: { title: '建议A刷新', priority: 'high', basis: '回退状态A' },
    recommendation: { intent: 'case.next_action' },
  });
  assert.equal(rRevert.outcome, 'refreshed_after_state_change');
  assert.equal(rRevert.item_id, rA.item_id, '回退到既有系统收起指纹应复开原行避免撞唯一键');
  assert.equal(db.prepare('SELECT status, closed_by FROM inbox WHERE id=?').get(rA.item_id).status, 'pending');
  assert.equal(db.prepare('SELECT status, closed_by FROM inbox WHERE id=?').get(rB.item_id).closed_by, 'system');

  console.log('  [A] unit tests passed');

  // ══════════════════ Part B: 真实 server.js + 回环 mock + SSE ══════════════════
  const mockRequests = [];
  const mockServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      mockRequests.push(body);
      const userPayload = JSON.parse(body.messages?.[1]?.content || '{}');
      let reply;
      if (userPayload.new_fact) {
        const taskMatches = [];
        for (const t of userPayload.open_tasks || []) {
          if (t.title.includes('寄送起诉状')) {
            taskMatches.push({ id: t.id, confidence: 'high', reason: '日志明确写明已寄送' });
          } else if (t.title.includes('确认证据目录')) {
            taskMatches.push({ id: t.id, confidence: 'medium', reason: '日志提及已发草稿待核' });
          } else if (t.title.includes('整理开庭提纲')) {
            taskMatches.push({ id: t.id, confidence: 'medium', reason: '已开始准备提纲' });
          }
        }
        const inboxMatches = (userPayload.pending_inbox || [])
          .filter((i) => i.title.includes('跟进寄送'))
          .map((i) => ({ id: i.id, confidence: 'high', reason: '新日志已覆盖该事项' }));
        reply = { task_matches: taskMatches, inbox_matches: inboxMatches };
      } else {
        reply = {
          should_suggest: true,
          title: `准备「${userPayload.stage}」阶段沟通要点`,
          priority: 'normal',
          basis: `阶段已切至 ${userPayload.stage}`,
        };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
    });
  });
  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const mockPort = mockServer.address().port;

  const appDbPath = path.join(scratch, 'http.db');
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: '0',
      HOST: '127.0.0.1',
      NODE_ENV: 'test',
      DB_PATH: appDbPath,
      ANJIAN_UNSAFE_NO_AUTH: '1',
      ANJIAN_INTERNAL_KEY: 'test-internal-phase3',
      DEEPSEEK_API_KEY: 'mock-phase3-key',
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${mockPort}`,
      ANJIAN_STAGE_REEVAL_DEBOUNCE_MS: '80',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  let port = null;
  child.stdout.on('data', (chunk) => {
    const text = chunk.toString();
    serverLog += text;
    const m = text.match(/anjian listening on :(\d+)/);
    if (m) port = Number(m[1]);
  });
  child.stderr.on('data', (chunk) => { serverLog += chunk.toString(); });

  const sseEvents = [];
  let sseCtl = null;
  try {
    for (let i = 0; i < 60 && !port; i++) await sleep(100);
    assert.ok(port, `server failed to start: ${serverLog}`);
    const base = `http://127.0.0.1:${port}`;
    const api = async (p, opts = {}) => {
      const res = await fetch(base + p, {
        ...opts,
        headers: {
          'Content-Type': 'application/json',
          ...(opts.headers || {}),
        },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };

    // 连接 SSE 监听 linkage 事件
    sseCtl = new AbortController();
    const ssePromise = (async () => {
      try {
        const res = await fetch(`${base}/api/notifications/stream`, { signal: sseCtl.signal });
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const blocks = buf.split('\n\n');
          buf = blocks.pop() || '';
          for (const block of blocks) {
            if (block.includes('event: linkage')) {
              const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
              if (dataLine) sseEvents.push(JSON.parse(dataLine.slice(6)));
            }
          }
        }
      } catch { /* aborted */ }
    })();
    await sleep(100);

    const caseRes = await api('/api/cases', { method: 'POST', body: { name: '联动HTTP测试案（虚构）', procedure: '一审', stage: '诉前' } });
    assert.equal(caseRes.status, 200);
    const caseId = caseRes.data.id;

    const t1 = (await api('/api/tasks', { method: 'POST', body: { case_id: caseId, title: '寄送起诉状副本' } })).data.id;
    const t2 = (await api('/api/tasks', { method: 'POST', body: { case_id: caseId, title: '确认证据目录定稿' } })).data.id;
    const t3 = (await api('/api/tasks', { method: 'POST', body: { case_id: caseId, title: '整理开庭提纲初稿' } })).data.id;

    const ib = await api('/internal/inbox', {
      method: 'POST',
      headers: { 'X-Anjian-Key': 'test-internal-phase3' },
      body: {
        kind: 'task',
        case_id: caseId,
        payload: { title: '跟进寄送进度', priority: 'normal', basis: '尚未寄送' },
        recommendation: { intent: 'case.next_action' },
      },
    });
    assert.equal(ib.status, 201);

    // 写入自由文本工作日志，触发自动对账
    const logRes = await api('/api/worklog', {
      method: 'POST',
      body: { case_id: caseId, content: '已寄送起诉状副本并拿到回执，证据目录草稿和提纲思路也已同步' },
    });
    assert.equal(logRes.status, 200);

    for (let i = 0; i < 40; i++) {
      if (sseEvents.some((e) => e.kind === 'reconcile')) break;
      await sleep(50);
    }
    assert.ok(sseEvents.some((e) => e.kind === 'reconcile'), 'SSE 应推送 linkage reconcile 事件');

    const detail = (await api(`/api/cases/${caseId}`)).data;
    const t1Row = detail.tasks.find((t) => t.id === t1);
    assert.equal(t1Row.status, 'done');
    assert.equal(t1Row.settled_by, 'ai');
    assert.equal(detail.reconcile_hints.length, 2);

    const digest = (await api('/api/digest')).data;
    assert.equal(digest.reconcile_hints.length, 2);

    // 撤销 AI 核销 -> 清空 settled_by / settled_reason
    const undoRes = await api(`/api/tasks/${t1}`, { method: 'PATCH', body: { status: 'open' } });
    assert.equal(undoRes.status, 200);
    assert.equal(undoRes.data.status, 'open');
    assert.equal(undoRes.data.settled_by, '');
    assert.equal(undoRes.data.settled_reason, '');

    // 确认 t2 hint -> 完成且不重复造日志；二次确认 409
    const h2 = detail.reconcile_hints.find((h) => h.task_id === t2);
    const confirmRes = await api(`/api/reconcile-hints/${h2.id}/confirm`, { method: 'POST', body: {} });
    assert.equal(confirmRes.status, 200);
    assert.equal(confirmRes.data.task.status, 'done');
    assert.equal((await api(`/api/reconcile-hints/${h2.id}/confirm`, { method: 'POST', body: {} })).status, 409);

    // 忽略 t3 hint -> 任务保持 open
    const h3 = detail.reconcile_hints.find((h) => h.task_id === t3);
    const dismissRes = await api(`/api/reconcile-hints/${h3.id}/dismiss`, { method: 'POST', body: {} });
    assert.equal(dismissRes.status, 200);
    assert.equal((await api(`/api/cases/${caseId}`)).data.tasks.find((t) => t.id === t3).status, 'open');

    // 合成日志与手动完成不触发 LLM 循环
    const callsBeforeSynthetic = mockRequests.length;
    await api('/api/worklog', { method: 'POST', body: { case_id: caseId, content: '完成待办：人工补记' } });
    await api(`/api/tasks/${t3}`, { method: 'PATCH', body: { status: 'done' } });
    await sleep(150);
    assert.equal(mockRequests.length, callsBeforeSynthetic, '完成待办合成日志不得再次触发 LLM 对账');

    // 阶段变更触发防抖重评并经 SSE 推送 stage_reeval
    const stageRes = await api(`/api/cases/${caseId}`, { method: 'PATCH', body: { stage: '已立案' } });
    assert.equal(stageRes.status, 200);
    for (let i = 0; i < 40; i++) {
      if (sseEvents.some((e) => e.kind === 'stage_reeval')) break;
      await sleep(50);
    }
    assert.ok(sseEvents.some((e) => e.kind === 'stage_reeval' && e.stage === '已立案'), 'SSE 应推送 linkage stage_reeval 事件');

    // 关闭设置开关后，不再调用 LLM
    const offRes = await api('/api/settings', { method: 'PUT', body: { auto_reconcile_enabled: false, auto_stage_reeval_enabled: false } });
    assert.equal(offRes.status, 200);
    assert.equal(offRes.data.auto_reconcile_enabled, 'false');
    assert.equal(offRes.data.auto_stage_reeval_enabled, 'false');
    assert.equal(offRes.data.auto_llm_available, true);

    const callsBeforeOff = mockRequests.length;
    await api('/api/worklog', { method: 'POST', body: { case_id: caseId, content: '关掉开关后的自由文本日志' } });
    await api(`/api/cases/${caseId}`, { method: 'PATCH', body: { stage: '送达答辩' } });
    await sleep(200);
    assert.equal(mockRequests.length, callsBeforeOff, '关闭开关后不得再调用 LLM');

    // SIGTERM 干净退出
    sseCtl.abort();
    await ssePromise.catch(() => {});
    const exitCode = await new Promise((resolve) => {
      child.once('exit', (code) => resolve(code));
      child.kill('SIGTERM');
    });
    assert.equal(exitCode, 0, `server should exit 0 on SIGTERM, got ${exitCode}`);
  } finally {
    sseCtl?.abort();
    if (child.exitCode === null) child.kill('SIGKILL');
    await new Promise((resolve) => mockServer.close(resolve));
  }

  console.log('  [B] HTTP + SSE + mock OpenAI integration tests passed');
  console.log('PASS: semantic reconciler & debounced stage re-evaluation');
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
