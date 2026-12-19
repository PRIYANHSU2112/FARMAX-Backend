import Joi from 'joi';

import { IF_VERSION, wmsDoc } from '../../docs/shared.js';
import { EXCEPTIONS_AREA } from './fulfilment.docs.js';

const any = Joi.object().unknown(true);
const VERSIONED = `Body \`expectedVersion\` (409 VERSION_CONFLICT when stale); 409 INVALID_STATE outside the allowed statuses. ${IF_VERSION}`;
const rule = Joi.object({
  id: Joi.string().example('TRANSFER_VARIANCE:HIGH'),
  typeLabel: Joi.string().example('Transfer variance'),
  configured: Joi.boolean().description(
    'false = not saved yet: the fallback hours apply and saving creates it',
  ),
  type: Joi.string().example('TRANSFER_VARIANCE'),
  severity: Joi.string().example('HIGH'),
  ownerPermission: Joi.string().example('fulfilment.manage'),
  slaMinutes: Joi.number().integer().example(240),
  escalationPermission: Joi.string().example('inventory.exception_approve'),
  active: Joi.boolean(),
  version: Joi.number().integer().description('Absent until the rule is saved'),
  updatedBy: Joi.string().allow(null),
  updatedAt: Joi.string(),
}).meta({ className: 'ExceptionSlaRule' });
const group = Joi.array().items(
  Joi.object({
    key: Joi.string().allow(null),
    label: Joi.string().allow(null),
    raised: Joi.number().integer(),
    costImpactPaise: Joi.number().integer(),
  }),
);

/** D-77 W15 exception workflow, SLA rules and analysis (both audiences). */
export const exceptionFlowDocs = (aud: 'panel' | 'admin') => {
  const d = (s: string, p: string, o: Parameters<typeof wmsDoc>[4] = {}) =>
    wmsDoc(aud, EXCEPTIONS_AREA, s, p, o);
  return {
    assign: d('W15.04 Assign exception', 'fulfilment.manage', {
      data: any,
      errors: [404, 409, 422],
      description: `OPEN / IN_REVIEW → IN_REVIEW. The assignee must be on the warehouse team (422 NOT_A_MEMBER) and is notified (warehouse.user_notice.v1). ${VERSIONED}`,
    }),
    investigate: d('W15.04 Submit investigation', 'fulfilment.manage', {
      data: any,
      errors: [404, 409, 422],
      description: `Root cause, corrective action, inventory / cost impact (recorded only, never posted) → PENDING_APPROVAL. ${VERSIONED}`,
    }),
    approve: d('W15.05 Approve resolution', 'inventory.exception_approve', {
      data: any,
      errors: [404, 409, 422],
      description: `PENDING_APPROVAL → RESOLVED. The approver is neither the raiser nor the investigator (403 SOD_VIOLATION). Moves no stock (adjustments stay Super Admin, BL-16). ${VERSIONED}`,
    }),
    sendBack: d('W15.05 Return for rework', 'inventory.exception_approve', {
      data: any,
      errors: [404, 409, 422],
      description: `PENDING_APPROVAL → IN_REVIEW with a reason. ${VERSIONED}`,
    }),
    cancel: d('Cancel exception (raised in error)', 'fulfilment.manage', {
      data: any,
      errors: [404, 409, 422],
      description: `OPEN / IN_REVIEW → CANCELLED (terminal) with a reason. ${VERSIONED}`,
    }),
    escalate: d('Escalate exception', 'fulfilment.manage', {
      data: any,
      errors: [404, 409, 422],
      description: `One level up (max 3, 409 MAX_LEVEL) and a push to the rule's escalation permission at the warehouse (warehouse.exception_escalated.v1). Overdue cases escalate to level 1 by themselves within 5 minutes of the SLA. ${VERSIONED}`,
    }),
    history: d('W15.06 Exception history', 'fulfilment.view', {
      data: Joi.object({
        items: Joi.array().items(
          Joi.object({
            id: Joi.string(),
            action: Joi.string().example('exception.approved'),
            actorUserId: Joi.string().allow(null),
            after: any.allow(null),
            reason: Joi.string().allow(null),
            at: Joi.string(),
          }),
        ),
        nextCursor: Joi.string().allow(null),
      }),
      description: 'Append-only audit trail, newest first; pass `nextCursor` as `cursor`.',
    }),
    rules: d('W15.07 Exception SLA rules', 'fulfilment.view', {
      data: Joi.object({ items: Joi.array().items(rule) }),
      description:
        'Every type × severity (unsaved ones show the fallback, no `version`) → owner permission, SLA in WORKING minutes (warehouse W2.09 calendar; Mon–Sat 09:30–18:30 IST when none) and escalation permission. Without an active rule the `fulfilment.exceptionSlaHours` setting (24×7 hours) applies.',
    }),
    putRule: d('W15.07 Save exception SLA rule', 'warehouse.configure', {
      data: rule,
      errors: [404, 409, 422],
      description:
        'GLOBAL only. Omit `expectedVersion` to create (409 VERSION_CONFLICT if it exists); pass it to change. Permissions must be warehouse keys (422). A change applies to exceptions raised afterwards; open cases keep their due time.',
    }),
    analysis: d('W15.08 Root cause & cost analysis', 'fulfilment.view', {
      data: Joi.object({
        from: Joi.string(),
        to: Joi.string(),
        totals: Joi.object({
          raised: Joi.number().integer(),
          open: Joi.number().integer(),
          resolved: Joi.number().integer(),
          cancelled: Joi.number().integer(),
          resolvedWithinSlaPct: Joi.number().allow(null),
          impactQty: Joi.number().integer(),
          costImpactPaise: Joi.number().integer(),
        }),
        byType: group,
        byRootCause: group,
        byVendor: group,
      }),
      description:
        'Exceptions raised in `from`–`to` (IST days, both required, ≤ 92 days, 422 otherwise). Cost impact is the investigated figure in paise.',
    }),
    analysisCsv: d('W15.08 Analysis export (CSV)', 'fulfilment.view', {
      description: 'Type × root cause × vendor rows of the same range; rate-limited 5 / min.',
    }),
  };
};
