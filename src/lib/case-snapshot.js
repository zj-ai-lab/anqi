// 统一案件活快照（Phase 2）：
//   /internal/cases/byname/:name（L2 周检）与 /internal/agent-case-view（DSH 案件/全局助理）
//   共用同一份案件状态视图，合并 llm-suggest + agent-propose 建议记忆、突破 10 条日志盲区、
//   并暴露当前待裁决收件箱与纯结构进度摘要（不含任何收费金额或分成公式）。
import { db } from '../db.js';
import { stagesOf } from './vocab.js';

const WORKLOG_RECENT_LIMIT = 30;
const WORKLOG_MILESTONE_LIMIT = 20;
const RECOMMENDATION_LIMIT = 30;
const PENDING_INBOX_LIMIT = 30;

function parseJsonObject(raw) {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function isMilestoneWorklog(content) {
  const text = String(content || '').trim();
  return text.startsWith('阶段变更') || text.startsWith('进入阶段') || text.startsWith('完成待办');
}

function buildWorklogOlderSummary(caseId, recentCount) {
  const agg = db.prepare(
    'SELECT COUNT(*) AS total_count, COALESCE(MIN(worked_on), \'\') AS earliest_on FROM worklog WHERE case_id = ?'
  ).get(caseId);
  const total_count = agg?.total_count || 0;
  const earliest_on = agg?.earliest_on || '';
  if (total_count <= recentCount) {
    return { total_count, omitted_count: 0, earliest_on, latest_omitted_on: '', milestones: [] };
  }

  const older = db.prepare(
    `SELECT id, worked_on, content FROM worklog
      WHERE case_id = ?
      ORDER BY worked_on DESC, id DESC
      LIMIT -1 OFFSET ?`
  ).all(caseId, recentCount);
  const omitted_count = older.length;
  const latest_omitted_on = older[0]?.worked_on || '';

  const milestoneRows = older.filter((row) => isMilestoneWorklog(row.content));
  let picked;
  if (milestoneRows.length >= WORKLOG_MILESTONE_LIMIT) {
    picked = milestoneRows.slice(0, WORKLOG_MILESTONE_LIMIT);
  } else {
    const pickedIds = new Set(milestoneRows.map((row) => row.id));
    picked = [...milestoneRows];
    for (const row of older) {
      if (picked.length >= WORKLOG_MILESTONE_LIMIT) break;
      if (pickedIds.has(row.id)) continue;
      picked.push(row);
      pickedIds.add(row.id);
    }
    picked.sort((a, b) => (a.worked_on === b.worked_on ? b.id - a.id : (a.worked_on < b.worked_on ? 1 : -1)));
  }

  return {
    total_count,
    omitted_count,
    earliest_on,
    latest_omitted_on,
    milestones: picked.map((row) => ({
      id: row.id,
      worked_on: row.worked_on,
      content: String(row.content || '').slice(0, 120),
    })),
  };
}

export function buildCaseSnapshot(c) {
  const caseId = c.id;
  const contacts = db.prepare('SELECT * FROM contacts WHERE case_id = ? ORDER BY id').all(caseId);
  const facts = db.prepare(
    "SELECT * FROM facts WHERE case_id = ? ORDER BY COALESCE(NULLIF(occurred_on,''),'9999-12-31') DESC, id DESC"
  ).all(caseId);
  const events = db.prepare('SELECT * FROM events WHERE case_id = ? ORDER BY occurred_on DESC').all(caseId);
  const deadlines = db.prepare('SELECT * FROM deadlines WHERE case_id = ? ORDER BY due_on').all(caseId);
  const tasks = db.prepare(
    "SELECT *, origin AS created_by FROM tasks WHERE case_id = ? AND status = 'open'"
  ).all(caseId);
  const tasks_recent_closed = db.prepare(
    "SELECT *, origin AS created_by FROM tasks WHERE case_id = ? AND status IN ('done','dropped') ORDER BY id DESC LIMIT 20"
  ).all(caseId);

  const worklog_recent = db.prepare(
    'SELECT * FROM worklog WHERE case_id = ? ORDER BY worked_on DESC, id DESC LIMIT ?'
  ).all(caseId, WORKLOG_RECENT_LIMIT);
  const worklog_older_summary = buildWorklogOlderSummary(caseId, worklog_recent.length);

  const recommendations_recent = db.prepare(
    `SELECT id, source, stage, intent_key, subject_entity, subject_entity_id,
            payload, status, closed_by, decision_reason, change_summary,
            accepted_entity, accepted_entity_id, seen_count, created_at, decided_at
       FROM inbox
      WHERE case_id = ? AND source IN ('llm-suggest', 'agent-propose')
      ORDER BY id DESC LIMIT ?`
  ).all(caseId, RECOMMENDATION_LIMIT).map((row) => ({
    ...row,
    payload: parseJsonObject(row.payload),
  }));

  const pending_inbox = db.prepare(
    `SELECT id, kind, source, stage, intent_key, subject_entity, subject_entity_id,
            payload, status, snooze_until, seen_count, created_at
       FROM inbox
      WHERE case_id = ? AND status IN ('pending', 'snoozed')
      ORDER BY id DESC LIMIT ?`
  ).all(caseId, PENDING_INBOX_LIMIT).map((row) => ({
    ...row,
    payload: parseJsonObject(row.payload),
  }));

  const stages = stagesOf(c.procedure);
  const stage_index = c.stage ? stages.indexOf(c.stage) : -1;
  const next_stage = stage_index >= 0 && stage_index + 1 < stages.length ? stages[stage_index + 1] : '';
  const stale_stage_tasks_count = stage_index >= 0
    ? tasks.filter((task) => {
      if (!task.stage || task.stage === c.stage) return false;
      const taskIdx = stages.indexOf(task.stage);
      return taskIdx >= 0 && taskIdx < stage_index;
    }).length
    : 0;
  const pending_deadlines_count = deadlines.filter(
    (row) => row.status === 'pending' && row.review_status === 'confirmed' && row.advisory === 0
  ).length;
  // 只返回未收款笔数，绝不透出金额或分成公式（DESIGN.md §8.5）。
  const unpaid_fees_count = db.prepare(
    "SELECT COUNT(*) AS c FROM fee_items WHERE case_id = ? AND status = 'unpaid'"
  ).get(caseId).c;

  const case_progress = {
    procedure: c.procedure,
    stage: c.stage,
    stages,
    stage_index,
    next_stage,
    open_tasks_count: tasks.length,
    stale_stage_tasks_count,
    pending_inbox_count: pending_inbox.length,
    pending_deadlines_count,
    unpaid_fees_count,
  };

  return {
    case: c,
    contacts,
    facts,
    events,
    deadlines,
    tasks,
    tasks_recent_closed,
    worklog_recent,
    worklog_older_summary,
    recommendations_recent,
    pending_inbox,
    case_progress,
  };
}
