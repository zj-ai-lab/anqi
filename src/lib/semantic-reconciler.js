// 语义自动核销与阶段跃迁防抖自动重评（Phase 3）。
//
// 边界与红线：
//   - D8 铁律：绝不算期限、绝不直写 deadlines 表；阶段重评只能经 enqueueLlmSuggestion 进收件箱。
//   - DESIGN §8.5：发往模型的上下文只含程序/阶段/待办标题与备注/事件与日志摘要/已拒标题，
//     不含委托人/对方/案号/法院/联系人/收费金额或分成公式。
//   - DeepSeek JSON 提取必须显式带 thinking: { type: 'disabled' }，避免 reasoning token 吃光预算。
//   - 密钥绝不进日志、审计或返回体。
import { EventEmitter } from 'node:events';
import { db as defaultDb, audit, withChangeContext } from '../db.js';
import { loadAgentConfig, resolveAgentApiKey } from '../agent/config.js';
import { eventLabel } from './vocab.js';
import { onTaskSettled } from './case-linkage.js';
import { buildCaseSnapshot } from './case-snapshot.js';
import { enqueueLlmSuggestion } from './recommendations.js';

const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_DEBOUNCE_MS = 2_500;
const DEEPSEEK_DEFAULT_BASE = 'https://api.deepseek.com';
const DEEPSEEK_DEFAULT_MODEL = 'deepseek-v4-flash';

function stripFence(s) {
  const t = String(s || '').trim();
  const m = t.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return (m ? m[1] : t).trim();
}

function parseJsonObject(raw) {
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseInboxTitle(raw) {
  const obj = parseJsonObject(raw);
  return String(obj.title || obj.name || obj.content || '').trim();
}

function parseInboxBasis(raw) {
  const obj = parseJsonObject(raw);
  return String(obj.basis || '').trim();
}

export function isSyntheticWorklog(content) {
  const text = String(content || '').trim();
  if (text.length < 2) return true;
  return text.startsWith('完成待办：') || text.startsWith('阶段变更：') || text.startsWith('进入阶段：');
}

function reconcileSystemPrompt() {
  return `你是律师个人案件系统的进展对账助手。根据最新一条工作日志或程序事件，判断哪些未结待办已经落实、哪些待裁决建议已被新进展覆盖，只用 json 回答。

输出格式，严格照这个形状，只输出这一个 json 对象：
{"task_matches":[{"id":1,"confidence":"high","reason":"日志已明确完成该动作"}],"inbox_matches":[{"id":2,"confidence":"high","reason":"日志已覆盖该建议事项"}]}

字段说明：
- task_matches：数组。每项含 id（必须严格取自输入 open_tasks 的整数 id）、confidence（只能是 "high" 或 "medium"）、reason（不超过 40 字的客观依据）。
  - "high"：新事实明确表明该待办的核心动作已经完成或落实，无明显歧义。
  - "medium"：高度相关或可能已完成，但表述不够绝对，需律师轻点确认。
  - 不确定或无关的待办不要列入。
- inbox_matches：数组。每项含 id（必须严格取自输入 pending_inbox 的整数 id）、confidence（只允许 "high"）、reason（不超过 40 字）。只有新事实明确覆盖或完成该建议时才列入。

规则：
1. 宁漏勿错：没有明确依据时返回 {"task_matches":[],"inbox_matches":[]}。
2. 严禁编造或引用输入列表以外的 id。
3. 严禁推算法定期限或提出新待办。
4. 只输出 json 对象本身，不要解释，不要 markdown 代码块。`;
}

function stageReevalSystemPrompt() {
  return `你是律师个人案件系统的阶段推进助手。案件刚切换阶段，系统已自动铺设该阶段的模板待办。请判断除现有未结待办和模板待办之外，是否还有一条明确、立即可执行、尚未覆盖的下一步建议，只用 json 回答。

输出格式，严格照这个形状，只输出这一个 json 对象：
{"should_suggest":true,"title":"核对送达回证并确认答辩安排","priority":"normal","basis":"已进入送达答辩阶段，现有待办尚未覆盖送达回证核对"}

如果不需要新增建议，输出：
{"should_suggest":false,"title":"","priority":"normal","basis":""}

规则：
1. 严格禁止推算或给出法定期限截止日（系统另有确定性引擎负责）。
2. 不得重复 open_tasks、recent_done_tasks、recent_worklogs、pending_inbox_titles 或 user_declined_titles 中已有的事项。
3. 若现有模板或未结待办已覆盖当前阶段的下一步动作，必须返回 should_suggest: false。
4. title 简洁可执行，不超过 40 字；priority 只能是 "high"、"normal" 或 "low"；basis 不超过 100 字。
5. 只输出 json 对象本身，不要解释，不要 markdown 代码块。`;
}

export function createSemanticReconciler({
  database = defaultDb,
  env = process.env,
  fetchFn = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  debounceMs = undefined,
} = {}) {
  const events = new EventEmitter();
  const pendingStageTimers = new Map();
  const pendingImmediates = new Set();
  const activeControllers = new Set();

  const resolvedDebounceMs = Math.max(
    10,
    Number.isFinite(Number(debounceMs))
      ? Math.trunc(Number(debounceMs))
      : (Number.isFinite(Number(env.ANJIAN_STAGE_REEVAL_DEBOUNCE_MS)) && Number(env.ANJIAN_STAGE_REEVAL_DEBOUNCE_MS) > 0
        ? Math.trunc(Number(env.ANJIAN_STAGE_REEVAL_DEBOUNCE_MS))
        : DEFAULT_DEBOUNCE_MS)
  );
  const resolvedTimeoutMs = Math.max(100, Math.min(Number(timeoutMs) || DEFAULT_TIMEOUT_MS, 30_000));

  function readSettingFlag(key, defaultTrue = true) {
    try {
      const row = database.prepare('SELECT value FROM settings WHERE key = ?').get(key);
      if (!row) return defaultTrue;
      return String(row.value ?? '').trim() !== 'false';
    } catch {
      return defaultTrue;
    }
  }

  function resolveLlmCredentials() {
    if (env.ANJIAN_DISABLE_AUTO_LLM === '1') return null;
    const envKey = String(env.DEEPSEEK_API_KEY || '').trim();
    if (envKey) {
      const base = String(env.DEEPSEEK_BASE_URL || DEEPSEEK_DEFAULT_BASE).replace(/\/$/, '');
      const model = String(env.DEEPSEEK_MODEL || DEEPSEEK_DEFAULT_MODEL).trim() || DEEPSEEK_DEFAULT_MODEL;
      return {
        apiKey: envKey,
        endpoint: `${base}/chat/completions`,
        model,
        useDisableThinking: true,
      };
    }
    try {
      const config = loadAgentConfig();
      if (!config.enabled) return null;
      const { value } = resolveAgentApiKey(config);
      if (!value) return null;
      if (config.provider === 'deepseek-official') {
        return {
          apiKey: value,
          endpoint: `${DEEPSEEK_DEFAULT_BASE}/chat/completions`,
          model: DEEPSEEK_DEFAULT_MODEL,
          useDisableThinking: true,
        };
      }
      if (config.provider === 'openai-completions') {
        return {
          apiKey: value,
          endpoint: `${config.baseURL.replace(/\/$/, '')}/chat/completions`,
          model: config.model,
          useDisableThinking: /deepseek/i.test(config.model),
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  function isAutoLlmAvailable() {
    return resolveLlmCredentials() !== null;
  }

  async function callJsonModel({ systemPrompt, userPayload, maxTokens = 450 }) {
    const creds = resolveLlmCredentials();
    if (!creds || typeof fetchFn !== 'function') return null;
    const ctl = new AbortController();
    activeControllers.add(ctl);
    const timer = setTimeout(() => ctl.abort(), resolvedTimeoutMs);
    timer.unref?.();
    const body = {
      model: creds.model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: JSON.stringify(userPayload) },
      ],
      response_format: { type: 'json_object' },
      temperature: 0,
      max_tokens: maxTokens,
      ...(creds.useDisableThinking ? { thinking: { type: 'disabled' } } : {}),
    };
    try {
      const res = await fetchFn(creds.endpoint, {
        method: 'POST',
        signal: ctl.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${creds.apiKey}`,
        },
        body: JSON.stringify(body),
      });
      if (!res?.ok) return null;
      const data = await res.json();
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content.trim()) return null;
      const parsed = JSON.parse(stripFence(content));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      activeControllers.delete(ctl);
    }
  }

  async function reconcileAfterFact({ caseId, sourceEntity, sourceId }) {
    const normalizedCaseId = Number(caseId);
    const normalizedSourceId = Number(sourceId);
    if (!Number.isInteger(normalizedCaseId) || normalizedCaseId <= 0) return { skipped: 'invalid_case' };
    if (!Number.isInteger(normalizedSourceId) || normalizedSourceId <= 0) return { skipped: 'invalid_source' };
    if (!['worklog', 'event'].includes(sourceEntity)) return { skipped: 'invalid_source' };
    if (!readSettingFlag('auto_reconcile_enabled', true)) return { skipped: 'disabled' };
    if (!isAutoLlmAvailable()) return { skipped: 'no_llm' };

    const caseRow = database.prepare('SELECT id, procedure, stage, status FROM cases WHERE id = ?').get(normalizedCaseId);
    if (!caseRow || caseRow.status !== 'active') return { skipped: 'case_inactive' };

    let factDate = '';
    let factText = '';
    if (sourceEntity === 'worklog') {
      const log = database.prepare('SELECT id, case_id, worked_on, content FROM worklog WHERE id = ? AND case_id = ?')
        .get(normalizedSourceId, normalizedCaseId);
      if (!log) return { skipped: 'source_missing' };
      factDate = log.worked_on || '';
      factText = String(log.content || '').trim().slice(0, 500);
      if (isSyntheticWorklog(factText)) return { skipped: 'synthetic_worklog' };
    } else {
      const ev = database.prepare('SELECT id, case_id, type, occurred_on, service_method, note FROM events WHERE id = ? AND case_id = ?')
        .get(normalizedSourceId, normalizedCaseId);
      if (!ev) return { skipped: 'source_missing' };
      factDate = ev.occurred_on || '';
      factText = [eventLabel[ev.type] || ev.type, ev.service_method, ev.note]
        .map((x) => String(x || '').trim())
        .filter(Boolean)
        .join(' · ')
        .slice(0, 500);
      if (!factText) return { skipped: 'empty_fact' };
    }

    const openTasks = database.prepare(
      "SELECT id, title, stage, note FROM tasks WHERE case_id = ? AND status = 'open' ORDER BY id DESC LIMIT 30"
    ).all(normalizedCaseId);
    const pendingInbox = database.prepare(
      "SELECT id, kind, source, stage, payload FROM inbox WHERE case_id = ? AND status IN ('pending', 'snoozed') ORDER BY id DESC LIMIT 20"
    ).all(normalizedCaseId);

    if (openTasks.length === 0 && pendingInbox.length === 0) {
      return { skipped: 'no_candidates' };
    }

    // 隐私白名单：绝不携带当事人、对方、案号、法院、联系人或费用金额/公式。
    const userPayload = {
      procedure: caseRow.procedure || '',
      stage: caseRow.stage || '',
      new_fact: { source: sourceEntity, date: factDate, text: factText },
      open_tasks: openTasks.map((t) => ({
        id: t.id,
        title: String(t.title || '').slice(0, 120),
        stage: t.stage || '',
        note: String(t.note || '').slice(0, 120),
      })),
      pending_inbox: pendingInbox.map((i) => ({
        id: i.id,
        title: parseInboxTitle(i.payload).slice(0, 120),
        stage: i.stage || '',
        basis: parseInboxBasis(i.payload).slice(0, 120),
      })),
    };

    const out = await callJsonModel({
      systemPrompt: reconcileSystemPrompt(),
      userPayload,
      maxTokens: 450,
    });
    if (!out) return { skipped: 'llm_empty' };

    // TOCTOU 防护：异步模型返回后复查案件仍为 active，避免结案/搁置途中仍落库。
    const latestCase = database.prepare('SELECT status FROM cases WHERE id = ?').get(normalizedCaseId);
    if (!latestCase || latestCase.status !== 'active') return { skipped: 'case_inactive' };

    const validTaskIds = new Set(openTasks.map((t) => t.id));
    const validInboxIds = new Set(pendingInbox.map((i) => i.id));
    const taskMatches = Array.isArray(out.task_matches) ? out.task_matches : [];
    const inboxMatches = Array.isArray(out.inbox_matches) ? out.inbox_matches : [];

    const auto_settled_ids = [];
    const hint_task_ids = [];
    const dismissed_inbox_ids = [];
    const seenTaskIds = new Set();
    const seenInboxIds = new Set();

    withChangeContext({ actor: 'ai-reconcile' }, () => {
      for (const m of taskMatches) {
        const taskId = Number(m?.id);
        if (!Number.isInteger(taskId) || !validTaskIds.has(taskId) || seenTaskIds.has(taskId)) continue;
        const confidence = m?.confidence;
        if (confidence !== 'high' && confidence !== 'medium') continue;
        seenTaskIds.add(taskId);
        const reason = String(m?.reason || '').trim().slice(0, 120) || '与最新进展语义匹配';
        const current = database.prepare("SELECT * FROM tasks WHERE id = ? AND case_id = ? AND status = 'open'")
          .get(taskId, normalizedCaseId);
        if (!current) continue;

        if (confidence === 'high') {
          const info = database.prepare(
            `UPDATE tasks
                SET status = 'done',
                    done_at = datetime('now','+8 hours'),
                    settled_by = 'ai',
                    settled_reason = ?,
                    settled_source_entity = ?,
                    settled_source_id = ?
              WHERE id = ? AND case_id = ? AND status = 'open'`
          ).run(reason, sourceEntity, normalizedSourceId, taskId, normalizedCaseId);
          if (info.changes !== 1) continue;
          database.prepare(
            `UPDATE task_reconcile_hints
                SET status = 'confirmed', decided_at = datetime('now','+8 hours')
              WHERE task_id = ? AND status = 'pending'`
          ).run(taskId);
          const updatedTask = database.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
          const linkage = onTaskSettled({ task: updatedTask, newStatus: 'done', actor: 'ai-reconcile' });
          for (const item of linkage.dismissed_inbox || []) {
            if (!dismissed_inbox_ids.includes(item.id)) dismissed_inbox_ids.push(item.id);
          }
          audit('ai-reconcile', 'ai-auto-settle', 'task', taskId, `${sourceEntity}#${normalizedSourceId}: ${reason}`);
          auto_settled_ids.push(taskId);
        } else {
          const info = database.prepare(
            `INSERT INTO task_reconcile_hints (case_id, task_id, source_entity, source_id, confidence, reason, status)
             VALUES (?, ?, ?, ?, 'medium', ?, 'pending')
             ON CONFLICT(task_id, source_entity, source_id)
             DO UPDATE SET reason = excluded.reason
              WHERE task_reconcile_hints.status = 'pending'`
          ).run(normalizedCaseId, taskId, sourceEntity, normalizedSourceId, reason);
          if (info.changes === 1) {
            audit('ai-reconcile', 'ai-reconcile-hint', 'task', taskId, `${sourceEntity}#${normalizedSourceId}: ${reason}`);
            hint_task_ids.push(taskId);
          }
        }
      }

      for (const im of inboxMatches) {
        const inboxId = Number(im?.id);
        if (!Number.isInteger(inboxId) || !validInboxIds.has(inboxId) || seenInboxIds.has(inboxId)) continue;
        if (im?.confidence !== 'high') continue;
        seenInboxIds.add(inboxId);
        const rawReason = String(im?.reason || '').trim().slice(0, 120) || '已有最新进展覆盖';
        const fullReason = `AI 对账收起：${rawReason}`.slice(0, 200);
        const info = database.prepare(
          `UPDATE inbox
              SET status = 'declined',
                  closed_by = 'system',
                  snooze_until = '',
                  decision_reason = ?,
                  decided_at = datetime('now','+8 hours'),
                  last_seen_at = datetime('now','+8 hours')
            WHERE id = ? AND case_id = ? AND status IN ('pending', 'snoozed')`
        ).run(fullReason, inboxId, normalizedCaseId);
        if (info.changes === 1) {
          audit('ai-reconcile', 'ai-reconcile-dismiss', 'inbox', inboxId, fullReason);
          if (!dismissed_inbox_ids.includes(inboxId)) dismissed_inbox_ids.push(inboxId);
        }
      }
    });

    if (auto_settled_ids.length || hint_task_ids.length || dismissed_inbox_ids.length) {
      events.emit('updated', {
        kind: 'reconcile',
        case_id: normalizedCaseId,
        auto_settled_ids,
        hint_task_ids,
        dismissed_inbox_ids,
      });
    }

    return { auto_settled_ids, hint_task_ids, dismissed_inbox_ids };
  }

  function scheduleWorklogReconcile(worklogRow) {
    if (!worklogRow?.case_id || !worklogRow?.id) return false;
    if (isSyntheticWorklog(worklogRow.content)) return false;
    if (!readSettingFlag('auto_reconcile_enabled', true)) return false;
    if (!isAutoLlmAvailable()) return false;
    const handle = setImmediate(() => {
      pendingImmediates.delete(handle);
      reconcileAfterFact({
        caseId: worklogRow.case_id,
        sourceEntity: 'worklog',
        sourceId: worklogRow.id,
      }).catch(() => {});
    });
    pendingImmediates.add(handle);
    return true;
  }

  function scheduleEventReconcile(eventRow) {
    if (!eventRow?.case_id || !eventRow?.id) return false;
    if (!readSettingFlag('auto_reconcile_enabled', true)) return false;
    if (!isAutoLlmAvailable()) return false;
    const handle = setImmediate(() => {
      pendingImmediates.delete(handle);
      reconcileAfterFact({
        caseId: eventRow.case_id,
        sourceEntity: 'event',
        sourceId: eventRow.id,
      }).catch(() => {});
    });
    pendingImmediates.add(handle);
    return true;
  }

  async function runStageReevalNow({ caseId, oldStage = '', newStage }) {
    const normalizedCaseId = Number(caseId);
    if (!Number.isInteger(normalizedCaseId) || normalizedCaseId <= 0 || !newStage) {
      return { skipped: 'invalid_args' };
    }
    if (!readSettingFlag('auto_stage_reeval_enabled', true)) return { skipped: 'disabled' };
    if (!isAutoLlmAvailable()) return { skipped: 'no_llm' };

    const caseRow = database.prepare('SELECT * FROM cases WHERE id = ?').get(normalizedCaseId);
    if (!caseRow || caseRow.status !== 'active') return { skipped: 'case_inactive' };
    if (caseRow.stage !== newStage) return { skipped: 'stage_superseded' };

    const snapshot = buildCaseSnapshot(caseRow);
    // 隐私白名单：绝不携带当事人、对方、案号、法院、联系人或费用金额/公式。
    const userPayload = {
      procedure: caseRow.procedure || '',
      old_stage: oldStage || '',
      stage: caseRow.stage || '',
      next_stage: snapshot.case_progress?.next_stage || '',
      open_tasks: (snapshot.tasks || []).slice(0, 30).map((t) => ({
        title: String(t.title || '').slice(0, 120),
        stage: t.stage || '',
        origin: t.origin || 'manual',
      })),
      recent_done_tasks: (snapshot.tasks_recent_closed || [])
        .filter((t) => t.status === 'done')
        .slice(0, 15)
        .map((t) => String(t.title || '').slice(0, 120)),
      recent_events: (snapshot.events || []).slice(0, 15).map((e) => ({
        type: e.type,
        occurred_on: e.occurred_on || '',
        service_method: e.service_method || '',
        note: String(e.note || '').slice(0, 100),
      })),
      pending_deadlines: (snapshot.deadlines || [])
        .filter((d) => d.status === 'pending' && d.advisory === 0)
        .slice(0, 10)
        .map((d) => ({ name: String(d.name || '').slice(0, 100), due_on: d.due_on || '' })),
      recent_worklogs: (snapshot.worklog_recent || []).slice(0, 12).map((w) => ({
        worked_on: w.worked_on || '',
        content: String(w.content || '').slice(0, 160),
      })),
      pending_inbox_titles: (snapshot.pending_inbox || []).map((i) => String(i.payload?.title || '').slice(0, 120)).filter(Boolean),
      user_declined_titles: (snapshot.recommendations_recent || [])
        .filter((r) => r.status === 'declined' && r.closed_by === 'user')
        .slice(0, 10)
        .map((r) => String(r.payload?.title || '').slice(0, 120))
        .filter(Boolean),
    };

    const out = await callJsonModel({
      systemPrompt: stageReevalSystemPrompt(),
      userPayload,
      maxTokens: 350,
    });
    if (!out || out.should_suggest !== true) return { suggested: false };

    // TOCTOU 防护：模型请求在途期间若案件已切到更新阶段或非在办，直接放弃旧阶段的建议，
    // 防止旧阶段建议被盖上新阶段指纹并挤掉新阶段的真正建议。
    const latestCase = database.prepare('SELECT status, stage FROM cases WHERE id = ?').get(normalizedCaseId);
    if (!latestCase || latestCase.status !== 'active' || latestCase.stage !== newStage) {
      return { skipped: 'stage_superseded' };
    }

    const title = String(out.title || '').trim().slice(0, 100);
    if (!title) return { suggested: false };
    const priority = ['high', 'normal', 'low'].includes(out.priority) ? out.priority : 'normal';
    const basis = String(out.basis || '').trim().slice(0, 240);

    let result;
    withChangeContext({ actor: 'ai-stage-reeval' }, () => {
      result = enqueueLlmSuggestion({
        caseId: normalizedCaseId,
        payload: { title, priority, ...(basis ? { basis } : {}) },
        sourceRef: `stage-reeval:${newStage}`,
        recommendation: { intent: 'case.next_action' },
      }, 'ai-stage-reeval');
    });

    if (result?.created) {
      events.emit('updated', {
        kind: 'stage_reeval',
        case_id: normalizedCaseId,
        stage: newStage,
        inbox_id: result.item_id,
        title,
      });
    }
    return { suggested: !!result?.created, result };
  }

  function scheduleStageReeval({ caseId, oldStage = '', newStage }) {
    const normalizedCaseId = Number(caseId);
    if (!Number.isInteger(normalizedCaseId) || normalizedCaseId <= 0 || !newStage) return false;
    if (!readSettingFlag('auto_stage_reeval_enabled', true)) return false;
    if (!isAutoLlmAvailable()) return false;

    const existing = pendingStageTimers.get(normalizedCaseId);
    const firstOldStage = existing ? existing.oldStage : (oldStage || '');
    if (existing) clearTimeout(existing.timer);

    const timer = setTimeout(() => {
      pendingStageTimers.delete(normalizedCaseId);
      runStageReevalNow({
        caseId: normalizedCaseId,
        oldStage: firstOldStage,
        newStage,
      }).catch(() => {});
    }, resolvedDebounceMs);
    timer.unref?.();
    pendingStageTimers.set(normalizedCaseId, { timer, oldStage: firstOldStage, newStage });
    return true;
  }

  function stop() {
    for (const entry of pendingStageTimers.values()) clearTimeout(entry.timer);
    pendingStageTimers.clear();
    for (const handle of pendingImmediates) clearImmediate(handle);
    pendingImmediates.clear();
    for (const ctl of activeControllers) ctl.abort();
    activeControllers.clear();
  }

  return {
    events,
    isAutoLlmAvailable,
    readSettingFlag,
    reconcileAfterFact,
    scheduleWorklogReconcile,
    scheduleEventReconcile,
    runStageReevalNow,
    scheduleStageReeval,
    stop,
  };
}

export const semanticReconciler = createSemanticReconciler();
export default semanticReconciler;
