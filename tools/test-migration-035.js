// migration 035：tasks AI 核销溯源列 + task_reconcile_hints 中置信度确认提示表。
// 覆盖：v34 → v35 升级、CHECK 约束、change_log 触发器、唯一索引、级联删除、完整性校验、失败原子回滚。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const migrationsDir = path.join(root, 'src', 'migrations');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'anjian-migration-035-'));
const files34 = fs.readdirSync(migrationsDir).filter((name) => Number(name.slice(0, 3)) <= 34).sort();
const files35 = fs.readdirSync(migrationsDir).filter((name) => Number(name.slice(0, 3)) <= 35).sort();

function copy(files, target) {
  fs.mkdirSync(target, { recursive: true });
  for (const file of files) fs.copyFileSync(path.join(migrationsDir, file), path.join(target, file));
}

const dir34 = path.join(scratch, 'v34');
const dir35 = path.join(scratch, 'v35');
const dirFail = path.join(scratch, 'v35-fail');
copy(files34, dir34);
copy(files35, dir35);
copy(files35, dirFail);
fs.appendFileSync(
  path.join(dirFail, '035_semantic_reconcile.sql'),
  '\nSELECT * FROM non_existent_table_for_rollback_test;\n'
);

if (!process.env.DB_PATH) process.env.DB_PATH = path.join(scratch, 'guard.db');
const { runMigrations } = await import('../src/db.js');

try {
  // 1) v34 -> v35 upgrade
  const db = new Database(path.join(scratch, 'fixture.db'));
  db.pragma('foreign_keys = ON');
  runMigrations(db, dir34);
  assert.equal(db.pragma('user_version', { simple: true }), 34);

  const caseId = db.prepare(
    "INSERT INTO cases (name, procedure, stage) VALUES ('语义核销迁移测试案（虚构）', '一审', '已立案')"
  ).run().lastInsertRowid;
  const taskId = db.prepare(
    "INSERT INTO tasks (case_id, title, origin) VALUES (?, '寄送补充证据材料', 'manual')"
  ).run(caseId).lastInsertRowid;

  runMigrations(db, dir35);
  assert.equal(db.pragma('user_version', { simple: true }), 35);

  const taskRow = db.prepare('SELECT settled_by, settled_reason, settled_source_entity, settled_source_id FROM tasks WHERE id = ?').get(taskId);
  assert.deepEqual(taskRow, {
    settled_by: '',
    settled_reason: '',
    settled_source_entity: '',
    settled_source_id: null,
  });

  // CHECK 约束
  assert.throws(() => {
    db.prepare("UPDATE tasks SET settled_by = 'robot' WHERE id = ?").run(taskId);
  });
  assert.throws(() => {
    db.prepare("UPDATE tasks SET settled_source_entity = 'note' WHERE id = ?").run(taskId);
  });

  // 触发器验证：更新 settled_by / settled_reason 写入 change_log
  db.prepare(
    "UPDATE tasks SET status='done', settled_by='ai', settled_reason='日志确认已寄出', settled_source_entity='worklog', settled_source_id=12 WHERE id=?"
  ).run(taskId);
  const logs = db.prepare(
    "SELECT field, old_value, new_value FROM change_log WHERE entity='task' AND entity_id=? AND field IN ('settled_by','settled_reason') ORDER BY id"
  ).all(taskId);
  assert.deepEqual(logs, [
    { field: 'settled_by', old_value: '', new_value: 'ai' },
    { field: 'settled_reason', old_value: '', new_value: '日志确认已寄出' },
  ]);

  // task_reconcile_hints 表与去重约束 + 级联删除
  const hintId = db.prepare(
    `INSERT INTO task_reconcile_hints (case_id, task_id, source_entity, source_id, confidence, reason)
     VALUES (?, ?, 'worklog', 12, 'medium', '表述接近完成')`
  ).run(caseId, taskId).lastInsertRowid;
  assert.ok(hintId > 0);
  assert.throws(() => {
    db.prepare(
      `INSERT INTO task_reconcile_hints (case_id, task_id, source_entity, source_id, confidence, reason)
       VALUES (?, ?, 'worklog', 12, 'medium', '重复插入')`
    ).run(caseId, taskId);
  });
  assert.throws(() => {
    db.prepare(
      `INSERT INTO task_reconcile_hints (case_id, task_id, source_entity, source_id, confidence, reason)
       VALUES (?, ?, 'worklog', 13, 'high', '不允许的高置信度进提示表')`
    ).run(caseId, taskId);
  });

  db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM task_reconcile_hints').get().c, 0, '删待办应级联删提示');

  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  db.close();

  // 2) 失败 migration 必须整体回滚
  const failing = new Database(path.join(scratch, 'failing.db'));
  failing.pragma('foreign_keys = ON');
  runMigrations(failing, dir34);
  assert.throws(() => runMigrations(failing, dirFail));
  assert.equal(failing.pragma('user_version', { simple: true }), 34);
  const taskCols = failing.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
  assert.equal(taskCols.includes('settled_by'), false);
  const hintTable = failing.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='task_reconcile_hints'").get();
  assert.equal(hintTable, undefined);
  failing.close();

  console.log('PASS: migration 035 semantic reconcile columns, trigger, hints table, cascade, and atomic rollback');
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
