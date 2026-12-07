// 前后端共用的中文标签（不碰 DOM）。案件页与台账导出必须从这里取同一套文案。

export const SEV_LABEL = { critical: '致命', high: '重要', normal: '一般' };
export const STATUS_LABEL = { pending: '在追', done: '已完成', missed: '已错过', waived: '已放弃' };
export const CASE_STATUS_LABEL = { active: '在办', shelved: '搁置', closed: '已结' };
export const TASK_STATUS_LABEL = { open: '待办', done: '已完成', dropped: '已放弃' };
export const TASK_PRIORITY_LABEL = { high: '高优先', normal: '一般', low: '低优先' };
export const SHARE_DIRECTION_LABEL = { payable: '应付', receivable: '应收' };
export const PRECONDITION_LABEL = { yes: '是', no: '否', unknown: '未确定' };

/** 款项状态文案：与案件页 / 费用页 chip 同源（他方前缀 + 已收/已作废/减免/待收）。 */
export function feeStatusText(fee) {
  const prefix = fee?.is_external_collected ? '他方' : '';
  if (fee?.status === 'paid') return `${prefix}已收`;
  if (fee?.status === 'waived') return `${prefix}${fee.voided ? '已作废' : '减免'}`;
  return `${prefix}待收`;
}

/** 分成状态文案：与案件页资金区分成行同源。 */
export function shareStatusText(share) {
  if (share?.status === 'waived') return '减免';
  const receivable = share?.direction === 'receivable';
  if (share?.status === 'settled') return receivable ? '已收' : '已分';
  return receivable ? '待收' : '待分';
}

export function feeCollectionText(fee) {
  return fee?.is_external_collected ? '他方代收' : '我方实收';
}
