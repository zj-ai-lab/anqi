// 案件页资金区与台账导出共用的款项 / 分成只读装配。
import { db } from '../db.js';
import { enrichFeeForRead, enrichShareAgreementForRead } from './settlement-service.js';

const FEE_ORDER = `ORDER BY COALESCE(NULLIF(due_on,''),'9999'), id`;

/** 已取出的款项行 → 读面整形（voided / is_external_collected 等）。 */
export function feesForCaseReadFromRows(rows) {
  return rows.map((fee) => enrichFeeForRead(fee));
}

/** 单案款项（含 enrichFeeForRead）。 */
export function loadCaseFeesForRead(caseId) {
  return feesForCaseReadFromRows(
    db.prepare(`SELECT * FROM fee_items WHERE case_id = ? ${FEE_ORDER}`).all(caseId)
  );
}

/** 单案分成约定 + 有效分成台账（排除作废 / 已撤销）。 */
export function loadCaseSharesForRead(caseId) {
  const agreements = db.prepare(
    'SELECT * FROM fee_share_agreements WHERE case_id = ? ORDER BY id'
  ).all(caseId).map((agreement) => enrichShareAgreementForRead(agreement));
  const items = db.prepare(
    `SELECT s.*, fi.label AS fee_label FROM fee_shares s
       LEFT JOIN fee_items fi ON fi.id = s.fee_item_id
      WHERE s.case_id = ? AND s.is_void = 0 AND s.cancelled_at = ''
      ORDER BY s.status = 'pending' DESC, s.due_month, s.id`
  ).all(caseId);
  return { agreements, items };
}
