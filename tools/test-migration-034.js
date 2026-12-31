// migration 034：inbox 所属阶段/关联对象/收起方；tasks 来源收件与关联收费节点。
// 覆盖：空库与 v33 升级、回填、FK 完整性、触发器留痕、以及失败 migration 原子回滚。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const migrationsDir = path.join(root, 'src', 'migrations');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'anjian-migration-034-'));
const files33 = fs.readdirSync(migrationsDir).filter((name) => Number(name.slice(0, 3)) <= 33).sort();
const files34 = fs.readdirSync(migrationsDir).filter((name) => Number(name.slice(0, 3)) <= 34).sort();

function copy(files, target) {
  fs.mkdirSync(target, { recursive: true });
  for (const file of files) fs.copyFileSync(path.join(migrationsDir, file), path.join(target, file));
}
const dir33 = path.join(scratch, 'v33');
const dir34 = path.join(scratch, 'v34');
const dirFail = path.join(scratch, 'v34-fail');
copy(files33, dir33);
copy(files34, dir34);
copy(files34, dirFail);
fs.appendFileSync(
  path.join(dirFail, '034_case_linkage.sql'),
  "\nSELECT * FROM non_existent_table_for_rollback_test;\n"
);

if (!process.env.DB_PATH) process.env.DB_PATH = path.join(scratch, 'guard.db');
const { runMigrations } = await import('../src/db.js');

try {
  // 1) v33 -> v34 upgrade & backfill
  const db = new Database(path.join(scratch, 'fixture.db'));
  db.pragma('foreign_keys = ON');
  runMigrations(db, dir33);
  assert.equal(db.pragma('user_version', { simple: true }), 33);

  const caseId = db.prepare(
    "INSERT INTO cases (name, procedure, stage) VALUES ('联动迁移测试案（虚构）', '一审', '已立案')"
  ).run().lastInsertRowid;
  const feeId = db.prepare(
    "INSERT INTO fee_items (case_id, label, amount, amount_fen, status) VALUES (?, '首期律师费', 10000, 1000000, 'unpaid')"
  ).run(caseId).lastInsertRowid;
  const deletedFeeInboxId = db.prepare(
    `INSERT INTO inbox (kind, payload, source, case_id, status, intent_key, state_fingerprint, accepted_entity)
     VALUES ('task', '{"title":"已删收费节点催收"}', 'llm-suggest', ?, 'accepted', 'v1:fee.collect:999999', 'v1:del-fee', 'task')`
  ).run(caseId).lastInsertRowid;

  const taskFromFeeId = db.prepare(
    "INSERT INTO tasks (case_id, title, origin) VALUES (?, '催收首期款', 'llm')"
  ).run(caseId).lastInsertRowid;
  const taskFromDeletedFeeId = db.prepare(
    "INSERT INTO tasks (case_id, title, origin) VALUES (?, '旧催收', 'llm')"
  ).run(caseId).lastInsertRowid;

  const feeInboxId = db.prepare(
    `INSERT INTO inbox (kind, payload, source, case_id, status, intent_key, state_fingerprint, accepted_entity, accepted_entity_id)
     VALUES ('task', '{"title":"催收首期款"}', 'llm-suggest', ?, 'accepted', ?, 'v1:fee-fp', 'task', ?)`
  ).run(caseId, `v1:fee.collect:${feeId}`, taskFromFeeId).lastInsertRowid;
  db.prepare('UPDATE inbox SET accepted_entity_id=? WHERE id=?').run(taskFromDeletedFeeId, deletedFeeInboxId);

  const taskFollowInboxId = db.prepare(
    `INSERT INTO inbox (kind, payload, source, case_id, status, intent_key, state_fingerprint)
     VALUES ('task', '{"title":"跟进旧待办"}', 'llm-suggest', ?, 'pending', ?, 'v1:task-fp')`
  ).run(caseId, `v1:task.follow_up:${taskFromFeeId}`).lastInsertRowid;
  const userDeclinedId = db.prepare(
    `INSERT INTO inbox (kind, payload, source, case_id, status, decision_reason)
     VALUES ('task', '{"title":"人工弃置"}', 'llm-suggest', ?, 'declined', '现在不需要')`
  ).run(caseId).lastInsertRowid;
  const sysDeclinedId = db.prepare(
    `INSERT INTO inbox (kind, payload, source, case_id, status, decision_reason)
     VALUES ('task', '{"title":"系统收起"}', 'llm-suggest', ?, 'declined', '系统收起：当前状态已有历史裁决')`
  ).run(caseId).lastInsertRowid;

  runMigrations(db, dir34);
  assert.equal(db.pragma('user_version', { simple: true }), 34);

  const feeInbox = db.prepare('SELECT subject_entity, subject_entity_id FROM inbox WHERE id=?').get(feeInboxId);
  assert.equal(feeInbox.subject_entity, 'fee');
  assert.equal(feeInbox.subject_entity_id, feeId);

  const taskFollowInbox = db.prepare('SELECT subject_entity, subject_entity_id FROM inbox WHERE id=?').get(taskFollowInboxId);
  assert.equal(taskFollowInbox.subject_entity, 'task');
  assert.equal(taskFollowInbox.subject_entity_id, taskFromFeeId);

  assert.equal(db.prepare('SELECT closed_by FROM inbox WHERE id=?').get(userDeclinedId).closed_by, 'user');
  assert.equal(db.prepare('SELECT closed_by FROM inbox WHERE id=?').get(sysDeclinedId).closed_by, 'system');

  const taskFromFee = db.prepare('SELECT source_inbox_id, fee_item_id FROM tasks WHERE id=?').get(taskFromFeeId);
  assert.equal(taskFromFee.source_inbox_id, feeInboxId);
  assert.equal(taskFromFee.fee_item_id, feeId);

  const taskFromDeletedFee = db.prepare('SELECT source_inbox_id, fee_item_id FROM tasks WHERE id=?').get(taskFromDeletedFeeId);
  assert.equal(taskFromDeletedFee.source_inbox_id, deletedFeeInboxId);
  assert.equal(taskFromDeletedFee.fee_item_id, null, '已不存在的收费节点不得违反外键回填');

  // 触发器验证：更新 fee_item_id 会写入 change_log
  const manualTaskId = db.prepare(
    "INSERT INTO tasks (case_id, title, origin) VALUES (?, '手动待办', 'manual')"
  ).run(caseId).lastInsertRowid;
  db.prepare('UPDATE tasks SET fee_item_id=? WHERE id=?').run(feeId, manualTaskId);
  const log = db.prepare(
    "SELECT field, old_value, new_value FROM change_log WHERE entity='task' AND entity_id=? AND field='fee_item_id' ORDER BY id DESC"
  ).get(manualTaskId);
  assert.equal(log?.old_value, null);
  assert.equal(log?.new_value, String(feeId));

  // CHECK 约束保持完整
  assert.throws(() => {
    db.prepare("INSERT INTO inbox (kind, payload, source, closed_by) VALUES ('task','{}','llm-suggest','bad')").run();
  });

  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  db.close();

  // 2) 失败 migration 必须整体回滚
  const failing = new Database(path.join(scratch, 'failing.db'));
  failing.pragma('foreign_keys = ON');
  runMigrations(failing, dir33);
  assert.throws(() => runMigrations(failing, dirFail));
  assert.equal(failing.pragma('user_version', { simple: true }), 33);
  const inboxCols = failing.prepare('PRAGMA table_info(inbox)').all().map((c) => c.name);
  assert.equal(inboxCols.includes('closed_by'), false);
  failing.close();

  console.log('PASS: migration 034 case linkage columns, backfill, trigger, FK integrity, and atomic rollback');
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
