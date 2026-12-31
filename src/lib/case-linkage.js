// 确定性硬联动中枢（Phase 1）：
//   案件阶段变化 / 案件状态变化 / 程序事件录入 / 期限结清 / 款项结清 / 待办结清
//   → 自动收起过时收件箱建议（status='declined', closed_by='system'），返回需人工处理的残留待办与阶段/事件建议。
//
// 边界（D8 铁律）：本模块只处理工作流状态与收件联动，绝不计算法定期限，也不调用 LLM。
import { db, audit } from '../db.js';
import { eventLabel, stagesOf } from './vocab.js';

// 程序事件 → 建议推进到的目标阶段（按 procedure 精确隔离，避免民/刑/行政串档）。
// 只做向前推进建议：目标阶段在序列里必须严格靠后（当前阶段为空时可建议）。
const EVENT_STAGE_MAP = {
  一审: {
    filed: '已立案',
    served: '送达答辩',
    evidence_notice: '举证',
    summons: '开庭',
    hearing: '开庭',
    judgment_served: '上诉期',
    ruling_served: '上诉期',
    mediation_served: '已生效',
    judgment_effective: '已生效',
  },
  二审: {
    filed: '已立案',
    served: '举证质证',
    evidence_notice: '举证质证',
    summons: '开庭',
    hearing: '开庭',
    judgment_served: '已生效',
    mediation_served: '已生效',
    judgment_effective: '已生效',
  },
  再审: {
    filed: '已受理',
    retrial_decided: '已受理',
    summons: '审查听证',
    hearing: '审查听证',
    judgment_served: '已终结',
    ruling_served: '已终结',
    judgment_effective: '已终结',
  },
  执行: {
    execution_filed: '已立案',
    filed: '已立案',
    preservation_order: '财产调查',
  },
  仲裁: {
    filed: '已受理',
    served: '答辩举证',
    evidence_notice: '答辩举证',
    summons: '开庭',
    hearing: '开庭',
    judgment_served: '已裁决',
    ruling_served: '已裁决',
  },
  行政复议: {
    admin_reconsideration_received: '已申请',
    reconsideration_filed_via_agency: '已申请',
    reconsideration_accepted: '已受理',
    reconsideration_copy_served: '答复举证',
    reconsideration_hearing_date: '审理中',
    reconsideration_decision_served: '已决定',
  },
  行政一审: {
    filed: '已立案',
    served: '送达答辩',
    evidence_notice: '举证',
    summons: '开庭',
    hearing: '开庭',
    judgment_served: '上诉期',
    ruling_served: '上诉期',
    mediation_served: '已生效',
    judgment_effective: '已生效',
  },
  行政二审: {
    admin_appeal_received: '已立案',
    filed: '已立案',
    evidence_notice: '举证质证',
    summons: '开庭',
    hearing: '开庭',
    judgment_served: '已生效',
    judgment_effective: '已生效',
  },
  行政再审: {
    filed: '已受理',
    retrial_decided: '已受理',
    summons: '审查听证',
    hearing: '审查听证',
    judgment_served: '已终结',
    ruling_served: '已终结',
  },
  行政执行: {
    execution_filed: '已立案',
    filed: '已立案',
  },
  刑事侦查: {
    detained: '首次会见',
    meeting_requested: '首次会见',
    approval_requested: '提请批捕应对',
    arrested: '侦查阶段辩护',
    transferred_prosecution: '侦查终结移送',
  },
  刑事审查起诉: {
    transferred_prosecution: '阅卷',
    plea_leniency_signed: '认罪认罚协商',
    returned_investigation: '退回补充侦查',
    indictment_served: '起诉或不起诉',
  },
  刑事一审: {
    indictment_served: '收到起诉书',
    court_accepted: '庭前准备',
    hearing_scheduled: '庭前准备',
    hearing: '开庭',
    judgment_announced: '宣判',
    judgment_served: '上诉期',
    ruling_served: '上诉期',
    judgment_effective: '已生效',
  },
  刑事二审: {
    second_instance_accepted: '立案受理',
    hearing_scheduled: '开庭',
    hearing: '开庭',
    judgment_served: '已生效',
    judgment_effective: '已生效',
  },
  刑事再审: {
    retrial_decided: '已受理',
    hearing: '审查听证',
    judgment_served: '已终结',
    ruling_served: '已终结',
  },
  刑事控告立案前: {
    reported: '接报案',
    accepted: '受案',
    case_filed: '立案',
    file_refused: '不予立案',
    reconsideration_applied: '复议复核',
    review_applied: '复议复核',
    supervision_applied: '立案监督',
  },
};

// 阶段 → 应有的锚点程序事件（任一存在即视为已录，否则提示补录）
const STAGE_ANCHOR_EVENTS = {
  一审: {
    已立案: ['filed'],
    送达答辩: ['served'],
    举证: ['evidence_notice'],
    开庭: ['summons', 'hearing'],
    上诉期: ['judgment_served', 'ruling_served'],
    已生效: ['judgment_effective', 'mediation_served'],
  },
  二审: {
    已立案: ['filed'],
    开庭: ['summons', 'hearing'],
    已生效: ['judgment_effective', 'judgment_served', 'mediation_served'],
  },
  再审: {
    已受理: ['filed', 'retrial_decided'],
  },
  执行: {
    已立案: ['execution_filed', 'filed'],
  },
  仲裁: {
    已受理: ['filed'],
    开庭: ['summons', 'hearing'],
  },
  行政复议: {
    已申请: ['admin_reconsideration_received', 'reconsideration_filed_via_agency'],
    已受理: ['reconsideration_accepted'],
    已决定: ['reconsideration_decision_served'],
  },
  行政一审: {
    已立案: ['filed'],
    送达答辩: ['served'],
    举证: ['evidence_notice'],
    开庭: ['summons', 'hearing'],
    上诉期: ['judgment_served', 'ruling_served'],
    已生效: ['judgment_effective', 'mediation_served'],
  },
  行政二审: {
    已立案: ['admin_appeal_received', 'filed'],
    开庭: ['summons', 'hearing'],
    已生效: ['judgment_effective', 'judgment_served'],
  },
  行政再审: {
    已受理: ['filed', 'retrial_decided'],
  },
  行政执行: {
    已立案: ['execution_filed', 'filed'],
  },
  刑事一审: {
    收到起诉书: ['indictment_served', 'court_accepted'],
    上诉期: ['judgment_served', 'ruling_served'],
    已生效: ['judgment_effective'],
  },
  刑事二审: {
    立案受理: ['second_instance_accepted'],
    已生效: ['judgment_effective', 'judgment_served'],
  },
  刑事控告立案前: {
    受案: ['accepted'],
    立案: ['case_filed'],
    不予立案: ['file_refused'],
  },
};

function parseTitle(payload) {
  try {
    const parsed = JSON.parse(payload || '{}');
    return String(parsed?.title || parsed?.name || parsed?.content || '').trim();
  } catch {
    return '';
  }
}

function dismissInboxRows(rows, reason, actor = 'system') {
  if (!rows || rows.length === 0) return [];
  const update = db.prepare(
    `UPDATE inbox
        SET status = 'declined',
            closed_by = 'system',
            snooze_until = '',
            decision_reason = ?,
            decided_at = datetime('now','+8 hours'),
            last_seen_at = datetime('now','+8 hours')
      WHERE id = ? AND status IN ('pending','snoozed')`
  );
  const dismissed = [];
  for (const row of rows) {
    const info = update.run(reason, row.id);
    if (info.changes === 1) {
      audit(actor, 'inbox-auto-dismiss', 'inbox', row.id, reason);
      dismissed.push({
        id: row.id,
        title: parseTitle(row.payload),
        source: row.source,
        reason,
      });
    }
  }
  return dismissed;
}

export function suggestStageForEvent(eventType, caseRow) {
  if (!caseRow || caseRow.status !== 'active') return null;
  const procedure = caseRow.procedure || '';
  const target = EVENT_STAGE_MAP[procedure]?.[eventType];
  if (!target) return null;
  const stages = stagesOf(procedure);
  const targetIdx = stages.indexOf(target);
  if (targetIdx < 0) return null;
  const currentStage = caseRow.stage || '';
  if (target === currentStage) return null;
  const currentIdx = currentStage ? stages.indexOf(currentStage) : -1;
  // 只建议向前推进（当前阶段为空或目标更靠后）；绝不自动建议倒退。
  if (currentStage && currentIdx >= 0 && targetIdx <= currentIdx) return null;
  if (currentStage && currentIdx < 0) return null;
  const label = eventLabel[eventType] || eventType;
  return {
    current_stage: currentStage,
    suggested_stage: target,
    event_type: eventType,
    event_label: label,
    reason: `已录入「${label}」，建议将阶段推进至「${target}」`,
  };
}

export function missingEventForStage(caseRow, newStage, existingEvents = []) {
  if (!caseRow || caseRow.status !== 'active' || !newStage) return null;
  const anchors = STAGE_ANCHOR_EVENTS[caseRow.procedure]?.[newStage];
  if (!anchors || !anchors.length) return null;
  const existingTypes = new Set(existingEvents.map((row) => row.type));
  if (anchors.some((type) => existingTypes.has(type))) return null;
  const primaryType = anchors[0];
  const label = eventLabel[primaryType] || primaryType;
  return {
    stage: newStage,
    suggested_event_type: primaryType,
    event_label: label,
    reason: `已进入「${newStage}」，尚未登记「${label}」程序事件（用于期限引擎起算）`,
  };
}

export function onCaseStageChanged({ caseId, oldStage = '', newStage = '', procedure = '', actor = 'system' }) {
  const candidates = db.prepare(
    `SELECT id, payload, source, intent_key, stage, subject_entity
       FROM inbox
      WHERE case_id = ?
        AND status IN ('pending','snoozed')
        AND subject_entity != 'fee'
        AND intent_key NOT LIKE 'v1:fee.collect:%'
        AND (
          intent_key LIKE 'v1:case.%'
          OR source = 'agent-propose'
          OR (stage != '' AND stage != ?)
          OR source = 'llm-suggest'
        )
      ORDER BY id`
  ).all(caseId, newStage);

  const reason = `系统自动收起：案件阶段已变更（${oldStage || '未设阶段'} → ${newStage}）`;
  const dismissed_inbox = dismissInboxRows(candidates, reason, actor);

  const stages = stagesOf(procedure);
  const newIdx = stages.indexOf(newStage);
  const openTasks = db.prepare(
    `SELECT id, title, stage, origin, priority, plan_date, due_on, deadline_id, fee_item_id
       FROM tasks
      WHERE case_id = ? AND status = 'open'
      ORDER BY id`
  ).all(caseId);

  const stale_stage_tasks = openTasks.filter((task) => {
    if (task.stage && task.stage !== newStage) {
      if (newIdx === -1) return true;
      const taskIdx = stages.indexOf(task.stage);
      return taskIdx === -1 || taskIdx < newIdx;
    }
    // 兼容 migration 034 之前没有 stage 的 AI 建议待办
    return oldStage !== '' && task.stage === '' && task.origin === 'llm';
  });

  const existingEvents = db.prepare('SELECT id, type FROM events WHERE case_id = ?').all(caseId);
  const missing_event_suggestion = missingEventForStage(
    { procedure, status: 'active' },
    newStage,
    existingEvents
  );

  return { dismissed_inbox, stale_stage_tasks, missing_event_suggestion };
}

export function onCaseStatusChanged({ caseId, oldStatus, newStatus, actor = 'system' }) {
  if (oldStatus === newStatus || (newStatus !== 'closed' && newStatus !== 'shelved')) {
    return { dismissed_inbox: [], remaining_open_tasks: [] };
  }
  const candidates = db.prepare(
    `SELECT id, payload, source
       FROM inbox
      WHERE case_id = ? AND status IN ('pending','snoozed')
      ORDER BY id`
  ).all(caseId);
  const statusWord = newStatus === 'closed' ? '结案' : '搁置';
  const dismissed_inbox = dismissInboxRows(candidates, `系统自动收起：案件已${statusWord}`, actor);

  const remaining_open_tasks = db.prepare(
    `SELECT id, title, stage, origin, priority, plan_date, due_on
       FROM tasks
      WHERE case_id = ? AND status = 'open'
      ORDER BY id`
  ).all(caseId);

  return { dismissed_inbox, remaining_open_tasks };
}

export function onEventCreated({ event, caseRow, derived, actor = 'system' }) {
  const stage_suggestion = suggestStageForEvent(event?.type, caseRow);
  const label = eventLabel[event?.type] || event?.type || '程序事件';
  const hasDerivedDeadlines = Array.isArray(derived?.deadlines) && derived.deadlines.length > 0;
  const resolvesDeadlineReview = hasDerivedDeadlines || event?.type === 'hearing';

  const staleRows = db.prepare(
    `SELECT id, payload, source
       FROM inbox
      WHERE case_id = ?
        AND status IN ('pending','snoozed')
        AND intent_key = 'v1:case.stale_followup'
      ORDER BY id`
  ).all(event.case_id);
  const deadlineRows = resolvesDeadlineReview
    ? db.prepare(
      `SELECT id, payload, source
         FROM inbox
        WHERE case_id = ?
          AND status IN ('pending','snoozed')
          AND intent_key = 'v1:case.deadline_review'
        ORDER BY id`
    ).all(event.case_id)
    : [];

  const dismissed_inbox = [
    ...dismissInboxRows(staleRows, `系统自动收起：已录入程序事件「${label}」`, actor),
    ...dismissInboxRows(deadlineRows, `系统自动收起：已录入程序事件「${label}」并补齐期限/排期`, actor),
  ];

  return { stage_suggestion, dismissed_inbox };
}

export function onDeadlineSettled({ deadline, newStatus, actor = 'system' }) {
  if (!deadline || (newStatus !== 'done' && newStatus !== 'waived')) {
    return { dismissed_inbox: [], linked_open_tasks: [] };
  }
  const candidates = db.prepare(
    `SELECT id, payload, source
       FROM inbox
      WHERE case_id = ?
        AND status IN ('pending','snoozed')
        AND subject_entity = 'deadline'
        AND subject_entity_id = ?
      ORDER BY id`
  ).all(deadline.case_id, deadline.id);
  const statusWord = newStatus === 'done' ? '完成' : '忽略/作废';
  const dismissed_inbox = dismissInboxRows(candidates, `系统自动收起：关联期限已${statusWord}`, actor);

  const linked_open_tasks = db.prepare(
    `SELECT id, title, stage, origin, priority, plan_date, due_on
       FROM tasks
      WHERE deadline_id = ? AND status = 'open'
      ORDER BY id`
  ).all(deadline.id);

  return { dismissed_inbox, linked_open_tasks };
}

export function onFeeSettled({ fee, newStatus, actor = 'system' }) {
  if (!fee || (newStatus !== 'paid' && newStatus !== 'waived')) {
    return { dismissed_inbox: [], linked_open_tasks: [] };
  }
  const candidates = db.prepare(
    `SELECT id, payload, source
       FROM inbox
      WHERE case_id = ?
        AND status IN ('pending','snoozed')
        AND (
          intent_key = ?
          OR (subject_entity = 'fee' AND subject_entity_id = ?)
        )
      ORDER BY id`
  ).all(fee.case_id, `v1:fee.collect:${fee.id}`, fee.id);
  const statusWord = newStatus === 'paid' ? '收款' : '减免/作废';
  const dismissed_inbox = dismissInboxRows(candidates, `系统自动收起：关联款项已${statusWord}`, actor);

  const linked_open_tasks = db.prepare(
    `SELECT id, title, stage, origin, priority, plan_date, due_on
       FROM tasks
      WHERE fee_item_id = ? AND status = 'open'
      ORDER BY id`
  ).all(fee.id);

  return { dismissed_inbox, linked_open_tasks };
}

export function onTaskSettled({ task, newStatus, actor = 'system' }) {
  if (!task || (newStatus !== 'done' && newStatus !== 'dropped')) {
    return { dismissed_inbox: [] };
  }
  const candidates = db.prepare(
    `SELECT id, payload, source
       FROM inbox
      WHERE case_id IS ?
        AND status IN ('pending','snoozed')
        AND (
          intent_key = ?
          OR (subject_entity = 'task' AND subject_entity_id = ?)
        )
      ORDER BY id`
  ).all(task.case_id ?? null, `v1:task.follow_up:${task.id}`, task.id);
  const statusWord = newStatus === 'done' ? '完成' : '放弃';
  const dismissed_inbox = dismissInboxRows(candidates, `系统自动收起：对应待办已${statusWord}`, actor);
  return { dismissed_inbox };
}
