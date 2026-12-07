import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BASIC_FIELDS,
  DEADLINE_COLUMNS,
  EVENT_COLUMNS,
  FEE_COLUMNS,
  escapeCell,
  exportFilename,
  loadCaseExportBundle,
  mdTable,
  renderAllCasesMarkdown,
  renderSingleCaseMarkdown,
} from '../src/lib/case-export-md.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'anjian-export-md-'));
process.env.DB_PATH = path.join(scratch, 'export.db');
const { db } = await import('../src/db.js');

assert.equal(escapeCell('a|b\nc'), 'a\\|b<br>c');
assert.match(mdTable(['A', 'B'], [['x|y', '1']]), /x\\\|y/);

const caseId = db.prepare(
  "INSERT INTO cases (name, case_no, cause, court, client, client_role, opponent, procedure, stage, status, accepted_at, note) VALUES ('张三诉李四民间借贷纠纷（虚构）','(2099)测0001号','民间借贷纠纷','测试人民法院','张三','原告','李四','一审','审理中','active','2023-03-15','备注含|竖线')"
).run().lastInsertRowid;

db.prepare("INSERT INTO contacts (case_id, role, name, phone, org, note) VALUES (?, '当事人', '张三', '13800000000', '', '')").run(caseId);
db.prepare("INSERT INTO events (case_id, type, occurred_on, note) VALUES (?, 'filed', '2023-03-16', '立案')").run(caseId);
db.prepare(
  "INSERT INTO deadlines (case_id, name, due_on, status, severity, is_manual_override, basis, advisory, calc_note) VALUES (?, '上诉期（判决）', '2023-04-01', 'pending', 'high', 1, '民诉法', 0, 'SECRET_CALC_NOTE')"
).run(caseId);
db.prepare(
  "INSERT INTO deadlines (case_id, name, due_on, status, severity, is_manual_override, basis, advisory, calc_note) VALUES (?, '参考提示', '2023-04-02', 'pending', 'normal', 0, '', 1, 'ADVISORY_SHOULD_HIDE')"
).run(caseId);
db.prepare("INSERT INTO tasks (case_id, title, status, priority, note) VALUES (?, '整理证据', 'open', 'high', '')").run(caseId);
db.prepare("INSERT INTO worklog (case_id, worked_on, content, minutes) VALUES (?, '2023-03-17', '会见当事人', 60)").run(caseId);
db.prepare(
  "INSERT INTO fee_items (case_id, label, amount, node, due_on, status, paid_on, note) VALUES (?, '签约首款', 10000, '签约', '2023-03-15', 'paid', '2023-03-16', '')"
).run(caseId);
db.prepare(
  "INSERT INTO fee_share_agreements (case_id, direction, counterpart, rate, note) VALUES (?, 'payable', '周律师', 20, '')"
).run(caseId);
db.prepare(
  "INSERT INTO fee_shares (case_id, direction, counterpart, amount, due_month, status, note) VALUES (?, 'payable', '周律师', 2000, '2023-03', 'pending', '')"
).run(caseId);

// 这些表若存在，故意塞脏数据，确保导出不会带出
try {
  db.prepare(
    "INSERT INTO inbox (kind, payload, source, source_ref, case_id) VALUES ('task', '{\"title\":\"AI 提议\"}', 'llm', 'secret-inbox', ?)"
  ).run(caseId);
} catch { /* optional */ }
try {
  db.prepare(
    "INSERT INTO attachments (case_id, filename, path) VALUES (?, 'secret.pdf', 'secret.pdf')"
  ).run(caseId);
} catch { /* optional / schema may differ */ }

const bundle = loadCaseExportBundle(db, caseId);
assert.ok(bundle);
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
for (const [, label] of BASIC_FIELDS) assert.match(md, new RegExp(label));
for (const [, label] of EVENT_COLUMNS) assert.match(md, new RegExp(label));
for (const [, label] of DEADLINE_COLUMNS) assert.match(md, new RegExp(label));
for (const [, label] of FEE_COLUMNS) assert.match(md, new RegExp(label));

assert.match(md, /上诉期（判决）/);
assert.match(md, /人工指定/);
assert.match(md, /\| 是 \|/);
assert.doesNotMatch(md, /参考提示/);
assert.doesNotMatch(md, /SECRET_CALC_NOTE/);
assert.doesNotMatch(md, /ADVISORY_SHOULD_HIDE/);
assert.doesNotMatch(md, /secret-inbox|AI 提议|secret\.pdf/);
assert.match(md, /备注含\\\|竖线/);
assert.match(md, /立案/);
assert.match(md, /整理证据/);
assert.match(md, /会见当事人/);
assert.match(md, /签约首款/);
assert.match(md, /周律师/);

const all = renderAllCasesMarkdown({
  version: '9.9.9-test',
  exportedAt: '2099-01-01 12:00:00',
  cases: [bundle],
});
assert.match(all, /## 目录/);
assert.match(all, /全部案件（1 件）/);

assert.equal(exportFilename('全部', '2026-05-06'), '案齐台账-全部-20260506.md');
assert.equal(exportFilename('张三案', '2026-05-06'), '案齐台账-张三案-20260506.md');

console.log('export md: structure, labels, exclusions and escaping locked');
db.close();
