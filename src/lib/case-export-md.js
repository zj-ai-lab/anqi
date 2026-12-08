// 案件台账只读 Markdown 导出（#82）。字段顺序集中在此；标签与资金读面与案件页同源。
import { eventLabel } from './vocab.js';
import { todayCN } from './dates.js';
import { criminalFields } from './case-fields.js';
import { loadCaseFeesForRead, loadCaseSharesForRead } from './case-money-read.js';
import {
  CASE_STATUS_LABEL,
  PRECONDITION_LABEL,
  SEV_LABEL,
  SHARE_DIRECTION_LABEL,
  STATUS_LABEL,
  TASK_PRIORITY_LABEL,
  TASK_STATUS_LABEL,
  feeCollectionText,
  feeStatusText,
  shareStatusText,
} from '../../public/js/labels.js';

export const EXPORT_FORMAT_VERSION = 1;

const CRIMINAL_BASIC = criminalFields.map((f) => [f.key, f.label]);

/** 基本信息字段顺序：key → 中文标签。与案件页展示字段对齐；空值仍输出行。 */
export const BASIC_FIELDS = [
  ['name', '案件名'],
  ['case_type', '案件类型'],
  ['case_no', '案号'],
  ['cause', '案由'],
  ['court', '法院 / 仲裁机构'],
  ['client', '我方当事人'],
  ['client_role', '我方地位'],
  ['opponent', '对方'],
  ['procedure', '程序'],
  ['stage', '阶段'],
  ['status', '状态'],
  ['accepted_at', '收案日期'],
  ['closed_on', '结案日期'],
  ['sol_starts_on', '时效起算'],
  ['folder_path', '工作区'],
  ['reconsideration_precondition', '复议前置'],
  ...CRIMINAL_BASIC,
  ['note', '备注'],
];

export const CONTACT_COLUMNS = [
  ['role', '角色'],
  ['name', '姓名'],
  ['phone', '电话'],
  ['org', '单位'],
  ['note', '备注'],
];

export const PARTICIPANT_COLUMNS = [
  ['role', '角色'],
  ['name', '姓名'],
  ['phone', '电话'],
  ['org', '单位'],
  ['note', '备注'],
];

export const EVENT_COLUMNS = [
  ['occurred_on', '日期'],
  ['occurred_time', '开庭时刻'],
  ['location', '地点'],
  ['type', '类型'],
  ['service_method', '送达方式'],
  ['instrument', '文书'],
  ['note', '备注'],
];

export const DEADLINE_COLUMNS = [
  ['name', '名称'],
  ['due_on', '届满日'],
  ['status', '状态'],
  ['severity', '紧急度'],
  ['is_manual', '人工指定'],
  ['basis', '法律依据'],
];

export const TASK_COLUMNS = [
  ['title', '标题'],
  ['status', '状态'],
  ['priority', '优先级'],
  ['plan_date', '计划日'],
  ['due_on', '到期日'],
  ['note', '备注'],
];

export const WORKLOG_COLUMNS = [
  ['worked_on', '日期'],
  ['content', '内容'],
  ['minutes', '时长(分)'],
];

export const FEE_COLUMNS = [
  ['label', '款项'],
  ['amount', '金额'],
  ['collection', '收付主体'],
  ['node', '节点'],
  ['due_on', '到期日'],
  ['status', '状态'],
  ['paid_on', '收款日'],
  ['note', '备注'],
];

export const SHARE_COLUMNS = [
  ['direction', '方向'],
  ['counterpart', '合作对象'],
  ['fee_label', '来源款项'],
  ['amount', '金额'],
  ['due_month', '应分月'],
  ['status', '状态'],
  ['settled_on', '结清日'],
  ['note', '备注'],
];

export const AGREEMENT_COLUMNS = [
  ['direction', '方向'],
  ['counterpart', '合作对象'],
  ['rate', '比例%'],
  ['flat_amount', '固定额'],
  ['note', '备注'],
];

export function escapeCell(value) {
  return String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r\n|\r|\n/g, '<br>');
}

export function mdTable(headers, rows) {
  const head = `| ${headers.map(escapeCell).join(' | ')} |`;
  const sep = `| ${headers.map(() => '---').join(' | ')} |`;
  if (!rows.length) return [head, sep, `| ${headers.map((_, i) => (i === 0 ? '（无）' : '')).join(' | ')} |`].join('\n');
  const body = rows.map((row) => `| ${row.map(escapeCell).join(' | ')} |`).join('\n');
  return `${head}\n${sep}\n${body}`;
}

function labelOf(map, value) {
  if (value == null || value === '') return '';
  return map[value] ?? String(value);
}

// 与 public/js/case.js render() 的 isAdminCase 同一判定。
function isAdminCase(caseRow) {
  return String(caseRow.procedure || '').startsWith('行政') || caseRow.case_type === '行政';
}

/** 导出时间：北京时间 YYYY-MM-DD HH:mm:ss，与正文日期写法一致。 */
export function exportTimestamp(now = new Date()) {
  return now.toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai', hour12: false });
}

function basicValue(caseRow, key) {
  const raw = caseRow[key];
  if (key === 'status') return labelOf(CASE_STATUS_LABEL, raw);
  // 复议前置只对行政案件有意义；案件页对非行政案件不显示，导出留空（行仍保留，结构稳定）。
  if (key === 'reconsideration_precondition') return isAdminCase(caseRow) ? labelOf(PRECONDITION_LABEL, raw) : '';
  return raw == null ? '' : String(raw);
}

export function buildExportHeader({ version, exportedAt, scope }) {
  return [
    `# 案齐案件台账`,
    '',
    `- 导出格式版本: ${EXPORT_FORMAT_VERSION}`,
    `- 案齐版本: ${version}`,
    `- 导出时间: ${exportedAt}`,
    `- 范围: ${scope}`,
    '',
  ].join('\n');
}

export function renderCaseMarkdown(bundle) {
  const c = bundle.case;
  const lines = [];
  lines.push(`## ${c.name || `案件 #${c.id}`}`);
  lines.push('');
  lines.push('### 基本信息');
  lines.push('');
  lines.push(mdTable(
    ['字段', '内容'],
    BASIC_FIELDS.map(([key, label]) => [label, basicValue(c, key)]),
  ));
  lines.push('');

  lines.push('### 联系人与案件参与人');
  lines.push('');
  lines.push('#### 联系人');
  lines.push('');
  lines.push(mdTable(
    CONTACT_COLUMNS.map(([, label]) => label),
    (bundle.contacts || []).map((row) => CONTACT_COLUMNS.map(([key]) => row[key] ?? '')),
  ));
  lines.push('');
  lines.push('#### 案件参与人');
  lines.push('');
  lines.push(mdTable(
    PARTICIPANT_COLUMNS.map(([, label]) => label),
    (bundle.participants || []).map((row) => PARTICIPANT_COLUMNS.map(([key]) => row[key] ?? '')),
  ));
  lines.push('');

  lines.push('### 时间线');
  lines.push('');
  lines.push('#### 程序事件');
  lines.push('');
  lines.push(mdTable(
    EVENT_COLUMNS.map(([, label]) => label),
    (bundle.events || []).map((row) => EVENT_COLUMNS.map(([key]) => {
      if (key === 'type') return eventLabel[row.type] || row.type || '';
      // 送达方式 / 文书：案件页时间线原样展示存储值（下拉已是中文）。
      return row[key] ?? '';
    })),
  ));
  lines.push('');
  lines.push('#### 期限');
  lines.push('');
  const deadlines = (bundle.deadlines || []).filter((d) => !Number(d.advisory));
  lines.push(mdTable(
    DEADLINE_COLUMNS.map(([, label]) => label),
    deadlines.map((row) => [
      row.name ?? '',
      row.due_on ?? '',
      labelOf(STATUS_LABEL, row.status),
      labelOf(SEV_LABEL, row.severity),
      Number(row.is_manual_override) ? '是' : '否',
      row.basis ?? '',
    ]),
  ));
  lines.push('');
  lines.push('#### 待办');
  lines.push('');
  lines.push(mdTable(
    TASK_COLUMNS.map(([, label]) => label),
    (bundle.tasks || []).map((row) => [
      row.title ?? '',
      labelOf(TASK_STATUS_LABEL, row.status),
      labelOf(TASK_PRIORITY_LABEL, row.priority),
      row.plan_date ?? '',
      row.due_on ?? '',
      row.note ?? '',
    ]),
  ));
  lines.push('');
  lines.push('#### 工作日志');
  lines.push('');
  lines.push(mdTable(
    WORKLOG_COLUMNS.map(([, label]) => label),
    (bundle.worklog || []).map((row) => WORKLOG_COLUMNS.map(([key]) => row[key] ?? '')),
  ));
  lines.push('');

  lines.push('### 律师费与分成');
  lines.push('');
  lines.push('#### 律师费');
  lines.push('');
  lines.push(mdTable(
    FEE_COLUMNS.map(([, label]) => label),
    (bundle.fees || []).map((row) => [
      row.label ?? '',
      row.amount == null ? '待定' : row.amount,
      feeCollectionText(row),
      row.node ?? '',
      row.due_on ?? '',
      feeStatusText(row),
      row.paid_on ?? '',
      row.note ?? '',
    ]),
  ));
  lines.push('');
  lines.push('#### 分成约定');
  lines.push('');
  lines.push(mdTable(
    AGREEMENT_COLUMNS.map(([, label]) => label),
    (bundle.agreements || []).map((row) => [
      labelOf(SHARE_DIRECTION_LABEL, row.direction),
      row.counterpart ?? '',
      row.rate == null ? '' : row.rate,
      row.flat_amount == null ? '' : row.flat_amount,
      row.note ?? '',
    ]),
  ));
  lines.push('');
  lines.push('#### 分成台账');
  lines.push('');
  lines.push(mdTable(
    SHARE_COLUMNS.map(([, label]) => label),
    (bundle.shares || []).map((row) => [
      labelOf(SHARE_DIRECTION_LABEL, row.direction),
      row.counterpart ?? '',
      row.fee_label ?? '',
      row.amount ?? '',
      row.due_month ?? '',
      shareStatusText(row),
      row.settled_on ?? '',
      row.note ?? '',
    ]),
  ));
  lines.push('');
  return lines.join('\n');
}

export function renderAllCasesMarkdown({ version, exportedAt, cases }) {
  const toc = cases.map((bundle, i) => `${i + 1}. [${bundle.case.name}](#${slugify(bundle.case.name)})`).join('\n');
  const body = cases.map((bundle) => renderCaseMarkdown(bundle)).join('\n---\n\n');
  return [
    buildExportHeader({ version, exportedAt, scope: `全部案件（${cases.length} 件）` }),
    '## 目录',
    '',
    toc || '（无案件）',
    '',
    '---',
    '',
    body,
  ].join('\n');
}

export function renderSingleCaseMarkdown({ version, exportedAt, bundle }) {
  return [
    buildExportHeader({ version, exportedAt, scope: `单个案件：${bundle.case.name}` }),
    renderCaseMarkdown(bundle),
  ].join('\n');
}

export function exportFilename(scopeName, day = todayCN()) {
  const stamp = String(day).replace(/-/g, '');
  return `案齐台账-${scopeName}-${stamp}.md`;
}

export function contentDisposition(filename) {
  return `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

function slugify(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\w\u4e00-\u9fff-]+/g, '');
}

/** 从数据库装配单案导出 bundle（不含文件、AI 候选、参考期限计算过程）。 */
export function loadCaseExportBundle(db, caseId) {
  const c = db.prepare('SELECT * FROM cases WHERE id = ?').get(caseId);
  if (!c) return null;
  const money = loadCaseSharesForRead(caseId);
  return {
    case: c,
    contacts: db.prepare('SELECT role, name, phone, org, note FROM contacts WHERE case_id = ? ORDER BY id').all(caseId),
    participants: db.prepare(
      `SELECT cp.role, p.name, p.phone, p.org, cp.note
         FROM case_participants cp JOIN people p ON p.id = cp.person_id
        WHERE cp.case_id = ? ORDER BY p.name COLLATE NOCASE, cp.id`
    ).all(caseId),
    events: db.prepare(
      'SELECT occurred_on, occurred_time, location, type, service_method, instrument, note FROM events WHERE case_id = ? ORDER BY occurred_on, id'
    ).all(caseId),
    deadlines: db.prepare(
      `SELECT name, due_on, status, severity, is_manual_override, basis, advisory
         FROM deadlines WHERE case_id = ? ORDER BY due_on, id`
    ).all(caseId),
    tasks: db.prepare(
      `SELECT title, status, priority, plan_date, due_on, note
         FROM tasks WHERE case_id = ? ORDER BY status = 'open' DESC, id`
    ).all(caseId),
    worklog: db.prepare(
      'SELECT worked_on, content, minutes FROM worklog WHERE case_id = ? ORDER BY worked_on DESC, id DESC'
    ).all(caseId),
    fees: loadCaseFeesForRead(caseId),
    agreements: money.agreements,
    shares: money.items,
  };
}
