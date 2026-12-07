import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'anjian-export-md-'));
process.env.DB_PATH = path.join(scratch, 'export.db');

const {
  BASIC_FIELDS,
  DEADLINE_COLUMNS,
  EVENT_COLUMNS,
  FEE_COLUMNS,
  escapeCell,
  exportFilename,
  exportTimestamp,
  loadCaseExportBundle,
  mdTable,
  renderAllCasesMarkdown,
  renderSingleCaseMarkdown,
} = await import('../src/lib/case-export-md.js');
const { db } = await import('../src/db.js');

assert.equal(escapeCell('a|b\nc'), 'a\\|b<br>c');
assert.match(mdTable(['A', 'B'], [['x|y', '1']]), /x\\\|y/);

const caseId = db.prepare(
  "INSERT INTO cases (name, case_no, cause, court, client, client_role, opponent, procedure, stage, status, accepted_at, note, case_side, crime_type, reconsideration_precondition) VALUES ('张三诉李四民间借贷纠纷（虚构）','(2099)测0001号','民间借贷纠纷','测试人民法院','张三','原告','李四','一审','审理中','active','2023-03-15','备注含|竖线','辩护','普通','unknown')"
).run().lastInsertRowid;

db.prepare("INSERT INTO contacts (case_id, role, name, phone, org, note) VALUES (?, '当事人', '张三', '13800000000', '', '')").run(caseId);
db.prepare(
  "INSERT INTO events (case_id, type, occurred_on, occurred_time, location, service_method, instrument, note) VALUES (?, 'hearing', '2023-03-16', '09:30', '第五法庭', '直接送达', '传票', '开庭')"
).run(caseId);
db.prepare(
  "INSERT INTO deadlines (case_id, name, due_on, status, severity, is_manual_override, basis, advisory, calc_note) VALUES (?, '上诉期（判决）', '2023-04-01', 'pending', 'high', 1, '民诉法', 0, 'SECRET_CALC_NOTE')"
).run(caseId);
db.prepare(
  "INSERT INTO deadlines (case_id, name, due_on, status, severity, is_manual_override, basis, advisory, calc_note) VALUES (?, '参考提示', '2023-04-02', 'pending', 'normal', 0, '', 1, 'ADVISORY_SHOULD_HIDE')"
).run(caseId);
db.prepare("INSERT INTO tasks (case_id, title, status, priority, note) VALUES (?, '整理证据', 'open', 'high', '')").run(caseId);
db.prepare("INSERT INTO worklog (case_id, worked_on, content, minutes) VALUES (?, '2023-03-17', '会见当事人', 60)").run(caseId);

const normalFeeId = db.prepare(
  "INSERT INTO fee_items (case_id, label, amount, amount_fen, node, due_on, status, paid_on, note) VALUES (?, '签约首款', 10000, 1000000, '签约', '2023-03-15', 'paid', '2023-03-16', '')"
).run(caseId).lastInsertRowid;

// 作废 = 结算链末端已 reversal（target unpaid）且款项 waived；须先有 receipt 再冲销。
const voidFeeId = db.prepare(
  "INSERT INTO fee_items (case_id, label, amount, amount_fen, node, due_on, status, paid_on, note, version) VALUES (?, '作废试款项', 5000, 500000, '签约', '2023-03-15', 'waived', '', '作废样例', 2)"
).run(caseId).lastInsertRowid;
const voidReceiptId = db.prepare(
  `INSERT INTO fee_share_settlement_runs
     (case_id, fee_item_id, run_kind, preview_hash, preview_inputs_json, base_amount_fen, fee_version, target_status, paid_on, reason, confirmed_by)
   VALUES (?, ?, 'receipt', 'testhash-void-receipt', '{}', 500000, 1, 'paid', '2023-03-16', '', 'test')`
).run(caseId, voidFeeId).lastInsertRowid;
db.prepare(
  `INSERT INTO fee_share_settlement_runs
     (case_id, fee_item_id, run_kind, source_run_id, request_id, preview_hash, preview_inputs_json, base_amount_fen, fee_version, target_status, paid_on, reason, confirmed_by)
   VALUES (?, ?, 'reversal', ?, 'void-reversal-1', 'testhash-void-reversal', '{}', 500000, 2, 'unpaid', '', '撤销收款', 'test')`
).run(caseId, voidFeeId, voidReceiptId);
db.prepare(
  "INSERT INTO audit_log (actor, action, entity, entity_id, detail) VALUES ('test', 'void', 'fee', ?, '测试作废')"
).run(voidFeeId);

const externalFeeId = db.prepare(
  "INSERT INTO fee_items (case_id, label, amount, amount_fen, node, due_on, status, paid_on, note) VALUES (?, '他方代收款', 8000, 800000, '签约', '2023-03-18', 'paid', '2023-03-19', '')"
).run(caseId).lastInsertRowid;
db.prepare(
  "INSERT INTO fee_shares (case_id, fee_item_id, direction, counterpart, amount, amount_fen, due_month, status, settled_on, note, entry_kind) VALUES (?, ?, 'receivable', '外部合作方', 8000, 800000, '2023-03', 'settled', '2023-03-19', '', 'manual')"
).run(caseId, externalFeeId);

const agreementId = db.prepare(
  "INSERT INTO fee_share_agreements (case_id, direction, counterpart, rate, note) VALUES (?, 'payable', '周律师', 20, '')"
).run(caseId).lastInsertRowid;
db.prepare(
  "INSERT INTO fee_shares (case_id, fee_item_id, agreement_id, direction, counterpart, amount, amount_fen, due_month, status, note) VALUES (?, ?, ?, 'payable', '周律师', 2000, 200000, '2023-03', 'pending', '')"
).run(caseId, normalFeeId, agreementId);

const voidShareId = db.prepare(
  "INSERT INTO fee_shares (case_id, fee_item_id, direction, counterpart, amount, amount_fen, due_month, status, note) VALUES (?, ?, 'payable', '作废对象', 100, 10000, '2023-03', 'pending', 'VOID_SHARE_MARKER')"
).run(caseId, normalFeeId).lastInsertRowid;
db.prepare(
  "UPDATE fee_shares SET is_void = 1, voided_at = datetime('now','+8 hours'), void_reason = '重复' WHERE id = ?"
).run(voidShareId);
const cancelledShareId = db.prepare(
  "INSERT INTO fee_shares (case_id, fee_item_id, direction, counterpart, amount, amount_fen, due_month, status, note) VALUES (?, ?, 'payable', '撤销对象', 200, 20000, '2023-03', 'pending', 'CANCELLED_SHARE_MARKER')"
).run(caseId, normalFeeId).lastInsertRowid;
// 引擎取消链太重；测试库临时摘掉生命周期触发器，只验证导出口径会排除 cancelled_at≠''。
db.exec('DROP TRIGGER IF EXISTS trg_share_cancel_once_update');
db.prepare(
  "UPDATE fee_shares SET cancelled_at = datetime('now','+8 hours'), cancel_reason = '冲销' WHERE id = ?"
).run(cancelledShareId);

const bundle = loadCaseExportBundle(db, caseId);
assert.ok(bundle);
assert.ok(bundle.fees.some((f) => f.id === voidFeeId && f.voided), '作废款项须标 voided');
assert.ok(bundle.fees.some((f) => f.id === externalFeeId && f.is_external_collected), '他方代收须可识别');
assert.equal(bundle.shares.some((s) => String(s.note || '').includes('VOID_SHARE_MARKER')), false);
assert.equal(bundle.shares.some((s) => String(s.note || '').includes('CANCELLED_SHARE_MARKER')), false);

const md = renderSingleCaseMarkdown({
  version: '9.9.9-test',
  exportedAt: '2099-01-01 12:00:00',
  bundle,
});

assert.match(md, /导出格式版本: 1/);
assert.match(md, /案齐版本: 9\.9\.9-test/);
assert.match(md, /范围: 单个案件：张三诉李四民间借贷纠纷（虚构）/);
assert.match(md, /### 基本信息/);
assert.match(md, /### 联系人与案件参与人/);
assert.match(md, /### 时间线/);
assert.match(md, /### 律师费与分成/);
for (const [, label] of BASIC_FIELDS) assert.match(md, new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
for (const [, label] of EVENT_COLUMNS) assert.match(md, new RegExp(label));
for (const [, label] of DEADLINE_COLUMNS) assert.match(md, new RegExp(label));
for (const [, label] of FEE_COLUMNS) assert.match(md, new RegExp(label));

assert.match(md, /09:30/);
assert.match(md, /第五法庭/);
assert.match(md, /直接送达/);
assert.match(md, /上诉期（判决）/);
assert.doesNotMatch(md, /参考提示/);
assert.doesNotMatch(md, /SECRET_CALC_NOTE/);
assert.doesNotMatch(md, /ADVISORY_SHOULD_HIDE/);
assert.doesNotMatch(md, /VOID_SHARE_MARKER|CANCELLED_SHARE_MARKER|作废对象|撤销对象/);
assert.match(md, /已作废/);
assert.match(md, /他方代收/);
assert.match(md, /他方已收/);
assert.match(md, /我方实收/);
assert.match(md, /备注含\\\|竖线/);
assert.match(md, /办案方向/);
assert.match(md, /复议前置/);

const all = renderAllCasesMarkdown({
  version: '9.9.9-test',
  exportedAt: '2099-01-01 12:00:00',
  cases: [bundle],
});
assert.match(all, /## 目录/);
assert.match(all, /全部案件（1 件）/);

assert.equal(exportFilename('全部', '2026-05-06'), '案齐台账-全部-20260506.md');
assert.equal(exportFilename('张三案', '2026-05-06'), '案齐台账-张三案-20260506.md');

// 导出时间与正文日期同写法；复议前置只对行政案件显示（与案件页 isAdminCase 同判定）。
assert.match(exportTimestamp(new Date('2026-05-06T01:02:03Z')), /^2026-05-06 09:02:03$/);
assert.match(md, /\| 复议前置 \|  \|/, '非行政案件复议前置留空');
const adminMd = renderSingleCaseMarkdown({
  version: '9.9.9-test',
  exportedAt: '2099-01-01 12:00:00',
  bundle: { ...bundle, case: { ...bundle.case, case_type: '行政', reconsideration_precondition: 'yes' } },
});
assert.match(adminMd, /\| 复议前置 \| 是 \|/, '行政案件复议前置转中文');
assert.match(md, /\| 款项 \| 金额 \| 收付主体 \| 节点 \| 到期日 \| 状态 \| 收款日 \| 备注 \|/, '款项表头与案件页用词一致');

console.log('export md: structure, labels, exclusions and escaping locked');
db.close();
