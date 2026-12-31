import { Router } from 'express';
import { db, audit, withChangeContext } from '../db.js';
import { buildDigest } from '../lib/digest.js';
import { buildCaseSnapshot } from '../lib/case-snapshot.js';
import { enqueueLlmSuggestion, enqueueAgentProposal, releaseDueSnoozes } from '../lib/recommendations.js';
import {
  caseIdForSession, isGlobalSession, offerSessionCases, grantSessionCase,
  sessionCaseGranted,
} from '../agent/session-registry.js';
import { matchCaseByHints } from '../lib/case-match.js';
import { todayCN, weekdayCN } from '../lib/dates.js';
import { upsertContactRecord } from './contacts.js';
import {
  createDeadlineRecord, createEventRecord, createTaskRecord, createWorklogRecord, updateTaskRecord,
} from './records.js';
import { createFactRecord } from './legalrag.js';

// 受信任自动化专用面。公网反向代理必须把 /internal/* 硬 404。
// /inbox 继续承载软建议；/agent-proposals 同一路径按 mode 区分软建议与 session
// 绑定直写，桌面自动 key 不需要扩大到其它 internal 路径。
const r = Router();

r.get('/digest', (req, res) => res.json(buildDigest()));

r.get('/cases', (req, res) => {
  res.json(db.prepare("SELECT id, name, procedure, stage, status, case_no FROM cases ORDER BY (status='active') DESC, name").all());
});

// /cases/byname/:name 与 /agent-case-view 共用同一份案件全景查询——两条路由的
// 区别只在"案件怎么来"（前者信任 name 参数、面向外部自动化；后者按 session
// 反查、面向 DSH agent worker），返回形状必须逐字段一致，不允许两处各写一份、
// 悄悄跑偏。当前单用户自托管策略允许绑定案的 agent 读写联系人；case_id 仍只
// 来自 session registry，绝不因开放 contacts 而放宽跨案边界。
function buildCaseView(c) {
  return buildCaseSnapshot(c);
}

// header 优先、query 兜底：DSH 插件用 header 传（不落 URL/访问日志的 query
// string），黑盒探针/手工调试用 query 也能测。两者都缺时返回空串，由调用方
// 统一判 400——不在这里就下判断，保持与 /agent-proposals 对 session_id 的校验
// 尺度一致（都在路由体里判断、都走同一套错误码）。
function sessionIdFromRequest(req) {
  const header = req.get('X-Anjian-Session-Id');
  if (typeof header === 'string' && header.trim()) return header.trim();
  const query = req.query?.session_id;
  if (typeof query === 'string' && query.trim()) return query.trim();
  return '';
}

r.get('/cases/byname/:name', (req, res) => {
  releaseDueSnoozes();
  const c = db.prepare('SELECT * FROM cases WHERE name = ?').get(req.params.name);
  if (!c) return res.status(404).json({ error: '案件不存在' });
  res.json(buildCaseView(c));
});

function directWriteError(res, error) {
  return res.status(error.status || (error.code === 'case_not_found' ? 404 : 400)).json({
    error: error.message,
    code: error.code || 'agent_direct_invalid',
  });
}

function parseInboxTitle(raw) {
  try {
    const parsed = JSON.parse(raw || '{}');
    return String(parsed?.title || parsed?.name || parsed?.content || '').trim();
  } catch {
    return '';
  }
}

function runAgentDirectWrite({ kind, caseId, payload, actor, sessionId }) {
  let item;
  let created = true;
  let outcome;
  let derived;
  let stageSuggestion;
  let dismissedInbox;
  let previousStatus;
  let completionWorklogId = null;
  if (kind === 'contact') {
    const result = upsertContactRecord({ caseId, payload, actor, createdBy: 'ai' });
    item = result.row;
    created = result.created;
  } else if (kind === 'task') {
    item = createTaskRecord({ caseId, payload, actor, origin: 'llm' });
  } else if (kind === 'task_update') {
    const taskId = Number(payload?.id);
    if (!Number.isInteger(taskId) || taskId <= 0) {
      const error = new Error('task_update 必须提供正整数 id');
      error.status = 400;
      error.code = 'task_id_invalid';
      throw error;
    }
    const result = updateTaskRecord({
      caseId,
      taskId,
      payload,
      actor,
      worklogCreatedBy: 'ai',
      allowCrossCase: false,
      settledBy: 'ai',
      settledReason: 'AI 助理核销',
    });
    item = result.task;
    created = false;
    outcome = 'updated';
    previousStatus = result.previous_status;
    completionWorklogId = result.completion_worklog?.id ?? null;
    dismissedInbox = result.dismissed_inbox;
  } else if (kind === 'inbox_dismiss') {
    if (caseId === null) {
      const error = new Error('inbox_dismiss 必须指定已授予案件');
      error.status = 400;
      error.code = 'case_id_required';
      throw error;
    }
    const inboxId = Number(payload?.id);
    if (!Number.isInteger(inboxId) || inboxId <= 0) {
      const error = new Error('inbox_dismiss 必须提供正整数 id');
      error.status = 400;
      error.code = 'inbox_id_invalid';
      throw error;
    }
    const rawReason = typeof payload?.reason === 'string' ? payload.reason.trim() : '';
    if (!rawReason) {
      const error = new Error('inbox_dismiss 必须提供 reason');
      error.status = 400;
      error.code = 'reason_required';
      throw error;
    }
    const reason = (rawReason.startsWith('AI 助理收起：') ? rawReason : `AI 助理收起：${rawReason}`).slice(0, 200);
    const existing = db.prepare('SELECT * FROM inbox WHERE id = ? AND case_id = ?').get(inboxId, caseId);
    if (!existing) {
      const error = new Error('收件不存在或不属于该案件');
      error.status = 404;
      error.code = 'inbox_not_found';
      throw error;
    }
    if (!['pending', 'snoozed'].includes(existing.status)) {
      const error = new Error('该收件已裁决');
      error.status = 409;
      error.code = 'inbox_decided';
      throw error;
    }
    const updated = withChangeContext({ actor }, () => {
      const info = db.prepare(
        `UPDATE inbox
            SET status = 'declined',
                closed_by = 'system',
                snooze_until = '',
                decision_reason = ?,
                decided_at = datetime('now','+8 hours'),
                last_seen_at = datetime('now','+8 hours')
          WHERE id = ? AND case_id = ? AND status IN ('pending', 'snoozed')`
      ).run(reason, inboxId, caseId);
      if (info.changes !== 1) {
        const error = new Error('该收件已裁决');
        error.status = 409;
        error.code = 'inbox_decided';
        throw error;
      }
      audit(actor, 'agent-inbox-dismiss', 'inbox', inboxId, reason);
      return db.prepare('SELECT * FROM inbox WHERE id = ?').get(inboxId);
    });
    item = {
      id: updated.id,
      title: parseInboxTitle(updated.payload),
      source: updated.source,
      status: updated.status,
      closed_by: updated.closed_by,
      decision_reason: updated.decision_reason,
    };
    created = false;
    outcome = 'dismissed';
  } else if (kind === 'event') {
    const result = createEventRecord({ caseId, payload, actor, createdBy: 'llm' });
    item = result.row;
    derived = result.derived;
    stageSuggestion = result.stage_suggestion || undefined;
    dismissedInbox = result.dismissed_inbox;
  } else if (kind === 'fact') {
    item = createFactRecord({ caseId, payload, actor, createdBy: 'ai' });
  } else if (kind === 'deadline') {
    item = createDeadlineRecord({
      caseId,
      payload,
      actor,
      createdBy: 'ai',
      reviewStatus: 'pending_review',
    });
  } else if (kind === 'worklog') {
    item = createWorklogRecord({ caseId, payload, actor, createdBy: 'ai' });
  } else {
    const error = new Error('agent 直写 kind 须为 contact/task/task_update/event/fact/deadline/worklog/inbox_dismiss');
    error.code = 'agent_direct_kind_invalid';
    throw error;
  }
  audit(actor, 'agent-direct', kind, item.id, `session=${String(sessionId).slice(0, 200)}`);
  const caseRow = caseId ? db.prepare('SELECT id,name FROM cases WHERE id=?').get(caseId) : null;
  return {
    created, outcome: outcome || (created ? 'created' : 'updated'), kind, item,
    case_id: caseRow?.id ?? null, case_name: caseRow?.name ?? '',
    ...(previousStatus === undefined ? {} : { previous_status: previousStatus }),
    ...(completionWorklogId === null ? {} : { completion_worklog_id: completionWorklogId }),
    ...(derived ? { derived } : {}),
    ...(stageSuggestion ? { stage_suggestion: stageSuggestion } : {}),
    ...(dismissedInbox?.length ? { dismissed_inbox: dismissedInbox } : {}),
  };
}

function globalSessionCaseId(sessionId, rawCaseId, { required = false } = {}) {
  if (rawCaseId === undefined || rawCaseId === null || rawCaseId === '') {
    if (required) {
      const error = new Error('全局会话写入该类型必须带 case_id'); error.status = 400; error.code = 'case_id_required'; throw error;
    }
    return null;
  }
  const caseId = Number(rawCaseId);
  if (!Number.isInteger(caseId) || caseId <= 0) {
    const error = new Error('case_id 非法'); error.status = 400; error.code = 'case_id_invalid'; throw error;
  }
  if (!sessionCaseGranted(sessionId, caseId)) {
    const error = new Error('该案件尚未由案齐服务端授予本会话'); error.status = 403; error.code = 'case_not_granted'; throw error;
  }
  return caseId;
}

// DSH agent 专用只读面：session_id 由 supervisor 固定注入 worker env，服务端按
// session-registry 反查绑定 case——与 /agent-proposals 同一条信任规则（body/
// header 里的 session_id 只是"查哪个 session"的钥匙，caseId 绝不来自请求方
// 自报的任何字段）。取代插件此前直接打 /internal/cases/byname/:name 的自由
// name 参数：DSH worker 天生单案，不该、也不需要能读到任意案件名下的数据。
r.get('/agent-case-view', (req, res) => {
  const sessionId = sessionIdFromRequest(req);
  if (!sessionId) return res.status(400).json({ error: '缺少 session_id', code: 'session_id_invalid' });
  let caseId;
  if (isGlobalSession(sessionId)) {
    if (req.query?.case_id === undefined || req.query.case_id === '') {
      return res.status(403).json({ error: '全局会话读取案件必须带 case_id', code: 'case_not_granted' });
    }
    try { caseId = globalSessionCaseId(sessionId, req.query.case_id, { required: true }); }
    catch (error) { return res.status(error.status || 403).json({ error: error.message, code: error.code }); }
  } else {
    caseId = caseIdForSession(sessionId);
    if (!caseId) return res.status(403).json({ error: 'session 未绑定任何存活 case，拒绝读取', code: 'session_not_bound' });
  }
  releaseDueSnoozes();
  const c = db.prepare('SELECT * FROM cases WHERE id = ?').get(caseId);
  if (!c) return res.status(404).json({ error: '案件不存在' });
  res.json(buildCaseView(c));
});

r.post('/agent-case-resolve', (req, res) => {
  const sessionId = sessionIdFromRequest(req) || (typeof req.body?.session_id === 'string' ? req.body.session_id.trim() : '');
  if (!sessionId) return res.status(400).json({ error: '缺少 session_id', code: 'session_id_invalid' });
  if (!isGlobalSession(sessionId)) return res.status(403).json({ error: '仅全局会话可解析案件', code: 'session_scope_invalid' });
  const cases = db.prepare('SELECT id,name,case_no,client,opponent,court,handling_agency,case_type,procedure,stage,status,updated_at FROM cases').all();
  const contacts = db.prepare("SELECT case_id,role,name FROM contacts WHERE role IN ('当事人','对方当事人')").all();
  const result = matchCaseByHints({ cases, contacts, hints: {
    parties: req.body?.parties,
    case_name: req.body?.case_name,
    case_no: req.body?.case_no,
    agency: req.body?.agency,
  } });
  let granted_case_id;
  if (result.match === 'unique') {
    const id = result.candidates[0]?.id;
    offerSessionCases(sessionId, [id]);
    if (grantSessionCase(sessionId, id)) granted_case_id = id;
  } else if (result.match === 'multiple') {
    offerSessionCases(sessionId, result.candidates.map((row) => row.id));
  }
  audit(req.actor, 'agent-case-resolve', 'agent-session', null, `match=${result.match} candidates=${result.candidates.length}`);
  // DSH 会话不知道「今天」；总入口每条事都要先 resolve，顺带下发北京时间日期，跨零点也是新的。
  const today = todayCN();
  return res.json({ ...result, today, weekday: weekdayCN(today), ...(granted_case_id === undefined ? {} : { granted_case_id }) });
});

r.post('/agent-case-select', (req, res) => {
  const sessionId = sessionIdFromRequest(req) || (typeof req.body?.session_id === 'string' ? req.body.session_id.trim() : '');
  if (!sessionId) return res.status(400).json({ error: '缺少 session_id', code: 'session_id_invalid' });
  if (!isGlobalSession(sessionId)) return res.status(403).json({ error: '仅全局会话可选择案件', code: 'session_scope_invalid' });
  const caseId = Number(req.body?.case_id);
  if (!Number.isInteger(caseId) || caseId <= 0) return res.status(400).json({ error: 'case_id 非法', code: 'case_id_invalid' });
  const row = db.prepare("SELECT id FROM cases WHERE id=? AND status='active'").get(caseId);
  if (!row) return res.status(404).json({ error: '案件不存在或不是 active', code: 'case_not_found' });
  if (!grantSessionCase(sessionId, caseId)) return res.status(403).json({ error: '案件不在本次服务端候选中', code: 'case_not_offered' });
  audit(req.actor, 'agent-case-select', 'agent-session', null, `case_id=${caseId}`);
  return res.json({ granted_case_id: caseId });
});

// DSH agent 专用 digest：同样按 session 反查绑定 case，buildDigest(caseId) 只
// 返回该案的分桶行，不像 /internal/digest 那样是全所口径——agent worker 不该
// 看到别的案件名字出现在 red/week/watch/hearings/……任何一个桶里。
r.get('/agent-digest', (req, res) => {
  const sessionId = sessionIdFromRequest(req);
  if (!sessionId) return res.status(400).json({ error: '缺少 session_id', code: 'session_id_invalid' });
  const caseId = caseIdForSession(sessionId);
  if (!caseId) return res.status(403).json({ error: 'session 未绑定任何存活 case，拒绝读取', code: 'session_not_bound' });
  res.json(buildDigest(caseId));
});

r.post('/inbox', (req, res) => {
  const b = req.body || {};
  // 本路由是受信任 L2 自动化的单一用途写面：来源由服务端固定，绝不相信 body.source 选权限。
  if (b.kind !== 'task') return res.status(400).json({ error: 'internal inbox 只接受 LLM task 建议；期限只能由事件经引擎派生或人工录入' });
  if (!b.payload || typeof b.payload !== 'object') return res.status(400).json({ error: 'payload 须为对象' });
  if (b.source !== undefined && b.source !== 'llm-suggest') return res.status(400).json({ error: 'source 由服务端固定为 llm-suggest' });
  let caseId = b.case_id || null;
  if (!caseId && b.case_name) {
    const c = db.prepare('SELECT id FROM cases WHERE name = ?').get(b.case_name);
    if (!c) return res.status(404).json({ error: `案件不存在：${b.case_name}` });
    caseId = c.id;
  }
  if (!caseId) return res.status(400).json({ error: 'llm-suggest 必须关联案件' });
  try {
    const result = enqueueLlmSuggestion({
      payload: b.payload,
      sourceRef: b.source_ref || '',
      caseId,
      recommendation: b.recommendation,
    }, req.actor);
    return res.status(result.created ? 201 : 200).json(result);
  } catch (error) {
    return res.status(error.code === 'case_not_found' ? 404 : 400).json({
      error: error.message,
      code: error.code || 'recommendation_invalid',
    });
  }
});

// DSH agent 统一写入口：mode=direct 时直写正式表；未带 mode 时仍是软建议，
// 始终只落 inbox task 卡、不直接创建 event/deadline。source 由服务端固定；
// case_id 绝不信任请求体，只按 session_id 反查
// session-registry.js 里 supervisor.start() 登记的绑定（设计稿 §2「case_id：
// 由 supervisor 的固定案件绑定产生，不从模型正文推断」/ §4「服务端从已存的
// session binding 取得 case/agent，不信任客户端提交的 case/cwd」）。
r.post('/agent-proposals', (req, res) => {
  const b = req.body || {};
  if (b.mode !== undefined && b.mode !== 'direct') {
    return res.status(400).json({ error: 'mode 非法', code: 'agent_mode_invalid' });
  }
  if (b.mode === 'direct') {
    if (!b.payload || typeof b.payload !== 'object' || Array.isArray(b.payload)) {
      return res.status(400).json({ error: 'payload 须为对象', code: 'agent_direct_payload_invalid' });
    }
    const sessionId = b.session_id;
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      return res.status(400).json({ error: 'agent 直写必须携带 session_id', code: 'session_id_invalid' });
    }
    let caseId;
    if (isGlobalSession(sessionId)) {
      const kind = String(b.kind || '');
      const requiresCase = ['contact', 'event', 'fact', 'deadline', 'inbox_dismiss'].includes(kind);
      try { caseId = globalSessionCaseId(sessionId, b.case_id ?? b.payload.case_id, { required: requiresCase }); }
      catch (error) { return directWriteError(res, error); }
      if (caseId !== null && !db.prepare("SELECT id FROM cases WHERE id=? AND status='active'").get(caseId)) {
        return res.status(404).json({ error: '案件不存在或不是 active', code: 'case_not_found' });
      }
    } else {
      caseId = caseIdForSession(sessionId);
      if (!caseId) return res.status(403).json({ error: 'session 未绑定任何存活 case，拒绝直写', code: 'session_not_bound' });
    }
    try {
      const result = runAgentDirectWrite({
        kind: b.kind,
        caseId,
        payload: { ...b.payload, ...(isGlobalSession(sessionId) && caseId !== null ? { case_id: caseId } : {}) },
        actor: req.actor,
        sessionId,
      });
      return res.status(result.created ? 201 : 200).json(result);
    } catch (error) {
      return directWriteError(res, error);
    }
  }
  if (b.source !== undefined && b.source !== 'agent-propose') {
    return res.status(400).json({ error: 'source 由服务端固定为 agent-propose' });
  }
  if (!b.payload || typeof b.payload !== 'object' || Array.isArray(b.payload)) {
    return res.status(400).json({ error: 'payload 须为对象' });
  }
  const sessionId = b.session_id;
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    return res.status(400).json({ error: 'agent-proposals 必须携带 session_id', code: 'session_id_invalid' });
  }
  // 全局会话的软建议必须引用本会话已授予的案件；案件会话则反查而不是信任：body.case_id 从不参与本路由的任何判断，即使带了也直接
  // 丢弃——caseId 只可能来自 supervisor 登记表，查不到就是查不到。
  let caseId;
  try {
    caseId = isGlobalSession(sessionId)
      ? globalSessionCaseId(sessionId, b.case_id, { required: true })
      : caseIdForSession(sessionId);
  } catch (error) {
    return res.status(error.status || 403).json({ error: error.message, code: error.code || 'case_not_granted' });
  }
  if (!caseId) {
    return res.status(403).json({ error: 'session 未绑定任何存活 case，拒绝提案', code: 'session_not_bound' });
  }
  try {
    const result = enqueueAgentProposal({
      caseId,
      proposalId: b.proposal_id,
      payload: b.payload,
      sourceRef: b.source_ref,
      // source_ref.session_id 落库前必须被这个反查用的权威 sessionId 覆盖
      // ——见 recommendations.js 里 boundSessionId 的注释：body.source_ref
      // 里的 session_id 是 worker 自报值，不可信。
      boundSessionId: sessionId,
    }, req.actor);
    return res.status(result.created ? 201 : 200).json(result);
  } catch (error) {
    return res.status(error.code === 'case_not_found' ? 404 : 400).json({
      error: error.message,
      code: error.code || 'proposal_invalid',
    });
  }
});

export default r;
