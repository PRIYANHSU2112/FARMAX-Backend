import type { RouteDocs } from '@farmx/common/server';

import { AUTH_GLOBAL, IDS, VERSION_CONFLICT, tagOf } from '../../docs/shared.js';
import type { Audience } from '../../middleware/guards.js';

export const RECALLS_AREA = 'Batch recalls (W14.06 / W14.11)';

const RECALL_ID = '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d8b0c';
const RECALL = {
  id: RECALL_ID,
  recallNo: 'REC-2612-0001',
  batchId: IDS.batch,
  batchNo: 'B2408',
  status: 'APPROVED',
  statusLabel: 'Recall active: buyers notified',
  reason: 'Manufacturer recall notice MR-118: potency below spec',
  auto: false,
  recallDecisionId: IDS.decision,
  initiatedBy: IDS.user,
  initiatedAt: '2026-12-11T09:00:00.000Z',
  decidedBy: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d8b0d',
  decidedAt: '2026-12-11T09:20:00.000Z',
  decisionNote: null,
  closedAt: null,
  closeNote: null,
  notices: { total: 14, acknowledged: 9 },
  completenessPct: 64,
  version: 2,
};
const STATE = {
  summary: 'Wrong state',
  message: 'The recall is Recall active: buyers notified',
  details: { reason: 'INVALID_STATE' },
};

export const recallsDocs = (aud: Audience) => {
  const tag = tagOf(aud, RECALLS_AREA);
  return {
    open: {
      tag,
      summary: 'Initiate batch recall',
      description: [
        'W14.06. One transaction: the batch is **quarantined everywhere at once** (a QUARANTINE decision, BL-20: blocking never waits for approval) and a recall case `REC-` opens in PENDING_APPROVAL.',
        'A Super Admin (`quality.recall_approve`, not the initiator) then approves it (RECALL: buyers are notified) or rejects it (the batch stays quarantined for normal QA).',
        'One open case per batch: 409 RECALL_OPEN. A recalled batch: 409 ALREADY_RECALLED.',
      ].join('\n\n'),
      auth: AUTH_GLOBAL,
      permission: 'quality.recall_initiate (GLOBAL)',
      errors: [404, 409, 422],
      requestExample: { batchId: IDS.batch, reason: 'Manufacturer recall notice MR-118: potency below spec', evidence: [] },
      errorExamples: {
        409: [
          { summary: 'Already open', message: 'A recall of this batch is already open', details: { reason: 'RECALL_OPEN' } },
          { summary: 'Recalled', message: 'This batch is already recalled', details: { reason: 'ALREADY_RECALLED' } },
        ],
      },
      success: {
        status: 201,
        description: 'Recall case opened; batch quarantined',
        example: {
          success: true,
          data: { ...RECALL, status: 'PENDING_APPROVAL', statusLabel: 'Waiting for Super Admin approval (batch quarantined)', recallDecisionId: null, decidedBy: null, decidedAt: null, notices: { total: 0, acknowledged: 0 }, completenessPct: null, version: 1, evidenceKeys: [], quarantineDecisionId: IDS.decision },
        },
      },
    } satisfies RouteDocs,
    list: {
      tag,
      summary: 'Recall cases',
      description: 'Newest first. Filters: `status`, `batchId`. `completenessPct` = acknowledged ÷ notified buyers.',
      auth: AUTH_GLOBAL,
      permission: 'quality.view',
      success: { status: 200, description: 'Page of recall cases', paginated: true, example: { success: true, data: [RECALL], meta: { nextCursor: null, limit: 50 } } },
    } satisfies RouteDocs,
    get: {
      tag,
      summary: 'Recall case',
      auth: AUTH_GLOBAL,
      permission: 'quality.view',
      errors: [404],
      success: { status: 200, description: 'Recall case', example: { success: true, data: { ...RECALL, evidenceKeys: [], quarantineDecisionId: IDS.decision } } },
    } satisfies RouteDocs,
    trace: {
      tag,
      summary: 'Where the batch is',
      description:
        'In stock per warehouse and in transit come from warehouse-service (3 s timeout; `NOT_AVAILABLE` when it does not answer). Delivered = shipments to buyers recorded by quality-service.',
      auth: AUTH_GLOBAL,
      permission: 'quality.view',
      errors: [404],
      success: {
        status: 200,
        description: 'Trace',
        example: {
          success: true,
          data: {
            recallId: RECALL_ID,
            batchId: IDS.batch,
            warehouses: [{ warehouseId: IDS.warehouse, qcHold: 0, available: 0, reserved: 0, picked: 0, packed: 0, quarantined: 120, damaged: 0, expired: 0, returned: 0 }],
            inTransit: 0,
            delivered: { units: 38, buyers: 14, shipments: [{ shipmentId: IDS.receipt, orderId: IDS.sample, orderNo: 'ORD-2612-0042', warehouseId: IDS.warehouse, qty: 4, dispatchedAt: '2026-12-02T08:00:00.000Z' }] },
          },
        },
      },
    } satisfies RouteDocs,
    approve: {
      tag,
      summary: 'Approve recall',
      description:
        'Super Admin only, not the initiator. Applies RECALL (terminal) and sends a notice to every buyer (push + in-app, mandatory). 10 approvers at once: one wins, the rest get 409.',
      auth: AUTH_GLOBAL,
      permission: 'quality.recall_approve (GLOBAL)',
      errors: [404, 409, 422],
      requestExample: { expectedVersion: 1, note: 'Manufacturer notice verified' },
      errorExamples: { 409: [STATE, VERSION_CONFLICT] },
      success: { status: 200, description: 'Recall approved', example: { success: true, data: RECALL } },
    } satisfies RouteDocs,
    reject: {
      tag,
      summary: 'Reject recall',
      description: 'Super Admin only, not the initiator. The batch stays QUARANTINED for normal QA (investigation, then release by a Super Admin).',
      auth: AUTH_GLOBAL,
      permission: 'quality.recall_approve (GLOBAL)',
      errors: [404, 409, 422],
      requestExample: { expectedVersion: 1, reason: 'Notice was for another lot; potency within spec' },
      errorExamples: { 409: [STATE, VERSION_CONFLICT] },
      success: { status: 200, description: 'Recall rejected', example: { success: true, data: { ...RECALL, status: 'REJECTED', statusLabel: 'Rejected (batch stays quarantined)', recallDecisionId: null } } },
    } satisfies RouteDocs,
    close: {
      tag,
      summary: 'Close recall',
      description: 'APPROVED → CLOSED. `note` is required (422 NOTE_REQUIRED) while some buyers have not acknowledged.',
      auth: AUTH_GLOBAL,
      permission: 'quality.recall_initiate (GLOBAL)',
      errors: [404, 409, 422],
      requestExample: { expectedVersion: 2, note: 'Remaining 5 buyers reached by phone; stock collected' },
      errorExamples: { 409: [STATE, VERSION_CONFLICT] },
      success: { status: 200, description: 'Closed', example: { success: true, data: { ...RECALL, status: 'CLOSED', statusLabel: 'Closed', version: 3 } } },
    } satisfies RouteDocs,
    notices: {
      tag,
      summary: 'Recall notices',
      description: 'W14.11: one row per buyer: channel, SENT / ACKNOWLEDGED, re-send count.',
      auth: AUTH_GLOBAL,
      permission: 'quality.view',
      errors: [404],
      success: {
        status: 200,
        description: 'Notices',
        example: {
          success: true,
          data: { items: [{ userId: IDS.user, orderNo: 'ORD-2612-0042', channel: 'PUSH', status: 'SENT', sentAt: '2026-12-11T09:20:01.000Z', lastSentAt: '2026-12-11T09:20:01.000Z', resendCount: 0, ackAt: null }] },
        },
      },
    } satisfies RouteDocs,
    resend: {
      tag,
      summary: 'Re-send unacknowledged notices',
      description: 'Only notices last sent 10 minutes ago or more are sent again (one guarded update: double clicks never spam). `resent: 0` = nothing due yet.',
      auth: AUTH_GLOBAL,
      permission: 'quality.recall_initiate (GLOBAL)',
      errors: [404, 409],
      errorExamples: { 409: STATE },
      success: { status: 200, description: 'Re-sent', example: { success: true, data: { recallId: RECALL_ID, resent: 5, cooldownMinutes: 10 } } },
    } satisfies RouteDocs,
    report: {
      tag,
      summary: 'Recall completeness report (CSV)',
      description: '`text/csv` for the regulator: one row per buyer notice. Cells starting with = + - @ are neutralised.',
      auth: AUTH_GLOBAL,
      permission: 'quality.view',
      errors: [404],
      success: { status: 200, description: 'CSV file' },
    } satisfies RouteDocs,
  };
};
