-- 034: 案件状态联动字段（inbox 所属阶段/关联对象/收起方；tasks 来源收件与关联收费节点）。
-- 不重建 inbox 表、不动既有 status CHECK；系统自动收起统一用 status='declined' + closed_by='system' 区分。

ALTER TABLE inbox ADD COLUMN stage TEXT NOT NULL DEFAULT '';
ALTER TABLE inbox ADD COLUMN subject_entity TEXT NOT NULL DEFAULT ''
  CHECK (subject_entity IN ('','deadline','fee','task'));
ALTER TABLE inbox ADD COLUMN subject_entity_id INTEGER;
ALTER TABLE inbox ADD COLUMN closed_by TEXT NOT NULL DEFAULT ''
  CHECK (closed_by IN ('','user','system'));

CREATE INDEX IF NOT EXISTS idx_inbox_case_status ON inbox(case_id, status);
CREATE INDEX IF NOT EXISTS idx_inbox_subject ON inbox(subject_entity, subject_entity_id, status);

-- 回填既有 inbox 关联对象（从稳定 intent_key 解析）与收起方
UPDATE inbox
   SET subject_entity = 'fee',
       subject_entity_id = CAST(substr(intent_key, 16) AS INTEGER)
 WHERE intent_key LIKE 'v1:fee.collect:%'
   AND substr(intent_key, 16) GLOB '[0-9]*'
   AND CAST(substr(intent_key, 16) AS INTEGER) > 0
   AND subject_entity = '';

UPDATE inbox
   SET subject_entity = 'task',
       subject_entity_id = CAST(substr(intent_key, 19) AS INTEGER)
 WHERE intent_key LIKE 'v1:task.follow_up:%'
   AND substr(intent_key, 19) GLOB '[0-9]*'
   AND CAST(substr(intent_key, 19) AS INTEGER) > 0
   AND subject_entity = '';

UPDATE inbox
   SET closed_by = 'user'
 WHERE status = 'declined'
   AND closed_by = ''
   AND decision_reason NOT LIKE '系统收起%'
   AND decision_reason NOT LIKE '系统自动收起%';

UPDATE inbox
   SET closed_by = 'system'
 WHERE status = 'declined'
   AND closed_by = ''
   AND (decision_reason LIKE '系统收起%' OR decision_reason LIKE '系统自动收起%');

-- tasks 保留来源收件与关联收费节点（tasks 已有 stage / deadline_id / note）
ALTER TABLE tasks ADD COLUMN source_inbox_id INTEGER REFERENCES inbox(id) ON DELETE SET NULL;
ALTER TABLE tasks ADD COLUMN fee_item_id INTEGER REFERENCES fee_items(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_tasks_fee_item ON tasks(fee_item_id) WHERE fee_item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_source_inbox ON tasks(source_inbox_id) WHERE source_inbox_id IS NOT NULL;

-- 先建变更日志触发器再回填，与 migration 033 同口径
CREATE TRIGGER IF NOT EXISTS trg_log_tasks_linkage_update
AFTER UPDATE OF source_inbox_id, fee_item_id ON tasks
WHEN OLD.source_inbox_id IS NOT NEW.source_inbox_id OR OLD.fee_item_id IS NOT NEW.fee_item_id
BEGIN
  INSERT INTO change_log(entity, entity_id, case_id, action, field, old_value, new_value, origin, actor, rule_id)
  SELECT
    'task', NEW.id, NEW.case_id, 'update', d.field, d.old_value, d.new_value,
    COALESCE((SELECT origin FROM change_context WHERE id=1),'local'),
    COALESCE((SELECT actor FROM change_context WHERE id=1),'system'),
    (SELECT rule_id FROM change_context WHERE id=1)
  FROM (
    SELECT 'source_inbox_id' AS field, CAST(OLD.source_inbox_id AS TEXT) AS old_value, CAST(NEW.source_inbox_id AS TEXT) AS new_value
     WHERE OLD.source_inbox_id IS NOT NEW.source_inbox_id
    UNION ALL
    SELECT 'fee_item_id' AS field, CAST(OLD.fee_item_id AS TEXT) AS old_value, CAST(NEW.fee_item_id AS TEXT) AS new_value
     WHERE OLD.fee_item_id IS NOT NEW.fee_item_id
  ) d;
END;

UPDATE tasks
   SET source_inbox_id = (
     SELECT i.id FROM inbox i
      WHERE i.accepted_entity = 'task' AND i.accepted_entity_id = tasks.id
      ORDER BY i.id DESC LIMIT 1
   )
 WHERE source_inbox_id IS NULL
   AND EXISTS (
     SELECT 1 FROM inbox i
      WHERE i.accepted_entity = 'task' AND i.accepted_entity_id = tasks.id
   );

UPDATE tasks
   SET fee_item_id = (
     SELECT i.subject_entity_id FROM inbox i
       JOIN fee_items f ON f.id = i.subject_entity_id
      WHERE i.id = tasks.source_inbox_id AND i.subject_entity = 'fee'
   )
 WHERE fee_item_id IS NULL
   AND source_inbox_id IS NOT NULL
   AND EXISTS (
     SELECT 1 FROM inbox i
       JOIN fee_items f ON f.id = i.subject_entity_id
      WHERE i.id = tasks.source_inbox_id AND i.subject_entity = 'fee'
   );
