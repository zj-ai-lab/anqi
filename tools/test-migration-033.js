// migration 033：cases.closed_on + 审计触发器；回填只覆盖已结案件。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const migrationsDir = path.join(root, 'src', 'migrations');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'anjian-migration-033-'));
const files32 = fs.readdirSync(migrationsDir).filter((name) => Number(name.slice(0, 3)) <= 32).sort();
const files33 = fs.readdirSync(migrationsDir).filter((name) => Number(name.slice(0, 3)) <= 33).sort();

function copy(files, target) {
  fs.mkdirSync(target, { recursive: true });
  for (const file of files) fs.copyFileSync(path.join(migrationsDir, file), path.join(target, file));
}
const dir32 = path.join(scratch, 'v32');
const dir33 = path.join(scratch, 'v33');
copy(files32, dir32);
copy(files33, dir33);

if (!process.env.DB_PATH) process.env.DB_PATH = path.join(scratch, 'guard.db');
const { runMigrations } = await import('../src/db.js');

const db = new Database(path.join(scratch, 'fixture.db'));
db.pragma('foreign_keys = ON');
runMigrations(db, dir32);
assert.equal(db.pragma('user_version', { simple: true }), 32);

const ins = db.prepare("INSERT INTO cases (name, procedure, stage, status, updated_at, created_at) VALUES (?, '一审', '审理中', ?, ?, ?)");
const idWithLog = ins.run('有日志已结案', 'closed', '2024-08-15 10:00:00', '2023-01-01 09:00:00').lastInsertRowid;
const idNoLog = ins.run('无日志已结案', 'closed', '2024-06-20 18:00:00', '2023-02-01 09:00:00').lastInsertRowid;
const idActive = ins.run('在办案', 'active', '2025-01-01 12:00:00', '2024-12-01 09:00:00').lastInsertRowid;

const insLog = db.prepare(
  "INSERT INTO change_log(entity,entity_id,case_id,action,field,old_value,new_value,origin,actor,changed_at) VALUES ('case',?,?, 'update','status',?,?, 'local','web',?)"
);
// 较早一次改成 closed，回填应取后面那条
insLog.run(idWithLog, idWithLog, 'active', 'closed', '2023-03-20 11:00:00');
insLog.run(idWithLog, idWithLog, 'shelved', 'closed', '2023-05-01 08:30:00');

runMigrations(db, dir33);
assert.equal(db.pragma('user_version', { simple: true }), 33);

const rows = Object.fromEntries(
  db.prepare('SELECT id, closed_on, status FROM cases WHERE id IN (?,?,?)').all(idWithLog, idNoLog, idActive)
    .map((r) => [r.id, r])
);
assert.equal(rows[idWithLog].closed_on, '2023-05-01', '有变更日志时取最后一次改成 closed 的日期');
assert.equal(rows[idNoLog].closed_on, '2024-06-20', '无变更日志时回退 updated_at 日期部分');
assert.equal(rows[idActive].closed_on, '', '非结案案件不得回填');

db.prepare("UPDATE cases SET closed_on='2023-05-02' WHERE id=?").run(idWithLog);
const log = db.prepare(
  "SELECT field, old_value, new_value FROM change_log WHERE entity='case' AND entity_id=? AND field='closed_on' ORDER BY id DESC"
).get(idWithLog);
assert.equal(log?.old_value, '2023-05-01');
assert.equal(log?.new_value, '2023-05-02');

db.close();
console.log('PASS: migration 033 closed_on column, backfill from change_log/updated_at, change_log trigger');
