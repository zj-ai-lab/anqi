-- 033: 结案日期 closed_on。统计结案改用本字段，不再拿 updated_at 冒充结案时间。
-- 回填只处理 status='closed'：优先取 change_log 里最后一次改成 closed 的日期；
-- 查不到再用 updated_at / created_at 的日期部分，保证升级后现有统计不跳变。
ALTER TABLE cases ADD COLUMN closed_on TEXT NOT NULL DEFAULT '';

CREATE TRIGGER IF NOT EXISTS trg_log_cases_closed_on_update AFTER UPDATE OF closed_on ON cases
WHEN OLD.closed_on IS NOT NEW.closed_on
BEGIN
  INSERT INTO change_log(entity,entity_id,case_id,action,field,old_value,new_value,origin,actor,rule_id)
  VALUES('case',NEW.id,NEW.id,'update','closed_on',OLD.closed_on,NEW.closed_on,COALESCE((SELECT origin FROM change_context WHERE id=1),'local'),COALESCE((SELECT actor FROM change_context WHERE id=1),'system'),(SELECT rule_id FROM change_context WHERE id=1));
END;

UPDATE cases
SET closed_on = COALESCE(
  (
    SELECT substr(changed_at, 1, 10)
    FROM change_log
    WHERE entity = 'case'
      AND entity_id = cases.id
      AND field = 'status'
      AND new_value = 'closed'
    ORDER BY id DESC
    LIMIT 1
  ),
  substr(COALESCE(NULLIF(updated_at, ''), created_at), 1, 10)
)
WHERE status = 'closed';
