-- 035: 语义自动核销（Phase 3）—— tasks AI 核销溯源列 + 中置信度待确认提示表。
-- 不重建 tasks 表、不动既有 status CHECK。

ALTER TABLE tasks ADD COLUMN settled_by TEXT NOT NULL DEFAULT ''
  CHECK (settled_by IN ('','user','ai'));
ALTER TABLE tasks ADD COLUMN settled_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE tasks ADD COLUMN settled_source_entity TEXT NOT NULL DEFAULT ''
  CHECK (settled_source_entity IN ('','worklog','event'));
ALTER TABLE tasks ADD COLUMN settled_source_id INTEGER;

CREATE INDEX IF NOT EXISTS idx_tasks_settled_ai
  ON tasks(case_id, status, settled_by) WHERE settled_by = 'ai';

-- 变更日志触发器：与 migration 033 / 034 同口径
CREATE TRIGGER IF NOT EXISTS trg_log_tasks_settled_update
AFTER UPDATE OF settled_by, settled_reason ON tasks
WHEN OLD.settled_by IS NOT NEW.settled_by OR OLD.settled_reason IS NOT NEW.settled_reason
BEGIN
  INSERT INTO change_log(entity, entity_id, case_id, action, field, old_value, new_value, origin, actor, rule_id)
  SELECT
    'task', NEW.id, NEW.case_id, 'update', d.field, d.old_value, d.new_value,
    COALESCE((SELECT origin FROM change_context WHERE id=1),'local'),
    COALESCE((SELECT actor FROM change_context WHERE id=1),'system'),
    (SELECT rule_id FROM change_context WHERE id=1)
  FROM (
    SELECT 'settled_by' AS field, OLD.settled_by AS old_value, NEW.settled_by AS new_value
     WHERE OLD.settled_by IS NOT NEW.settled_by
    UNION ALL
    SELECT 'settled_reason' AS field, OLD.settled_reason AS old_value, NEW.settled_reason AS new_value
     WHERE OLD.settled_reason IS NOT NEW.settled_reason
  ) d;
END;

CREATE TABLE IF NOT EXISTS task_reconcile_hints (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id       INTEGER NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  task_id       INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  source_entity TEXT NOT NULL CHECK (source_entity IN ('worklog', 'event')),
  source_id     INTEGER NOT NULL,
  confidence    TEXT NOT NULL DEFAULT 'medium' CHECK (confidence IN ('medium')),
  reason        TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'dismissed')),
  created_at    TEXT NOT NULL DEFAULT (datetime('now', '+8 hours')),
  decided_at    TEXT NOT NULL DEFAULT ''
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_task_reconcile_hints_dedup
  ON task_reconcile_hints(task_id, source_entity, source_id);
CREATE INDEX IF NOT EXISTS idx_task_reconcile_hints_case_status
  ON task_reconcile_hints(case_id, status);
CREATE INDEX IF NOT EXISTS idx_task_reconcile_hints_task_status
  ON task_reconcile_hints(task_id, status);
