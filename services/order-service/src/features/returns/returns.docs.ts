import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_ADMIN, IDS } from '../../docs/shared.js';

export const ADMIN_RETURNS_TAG = 'Admin Returns';
export const ADMIN_CREDIT_NOTES_TAG = 'Admin Credit-note requests';

const IDEM = {
  'Idempotency-Key': {
    required: true,
    description: '8–64 chars `[A-Za-z0-9._:-]`; a retry with the same key returns the same record',
    schema: { type: 'string', example: 'ret-7f3a9c21-01' },
  },
} as const;
const VERSION_NOTE =
  ' Send the `version` you read as `expectedVersion`: **409 VERSION_CONFLICT** when it changed. **409 INVALID_STATE** when the status does not allow it.';

const Line = Joi.object({
  orderLineNo: Joi.number().integer(),
  variantId: Joi.string().uuid(),
  sku: Joi.string(),
  name: Joi.string(),
  qty: Joi.number().integer().description('Units approved to come back'),
  receivedQty: Joi.number().integer().description('Units the warehouse received'),
  acceptedQty: Joi.number().integer().description('Received units graded eligible for credit'),
});

const CreditNoteRequest = Joi.object({
  id: Joi.string().uuid(),
  requestNo: Joi.string().example('CNR-26-0000012'),
  status: Joi.string().valid('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'CANCELLED'),
  mode: Joi.string().valid('REFUND', 'CREDIT_ONLY'),
  orderId: Joi.string().uuid(),
  orderNo: Joi.string(),
  shipmentId: Joi.string().uuid(),
  returnId: Joi.string().uuid().allow(null),
  reasonCode: Joi.string(),
  reason: Joi.string(),
  lines: Joi.array().items(
    Joi.object({ orderLineNo: Joi.number().integer(), qty: Joi.number().integer() }),
  ),
  estimate: Joi.string().description('Rupees: line shares of what was paid (preview)'),
  creditOutcome: Joi.string()
    .valid('ISSUED', 'NO_INVOICE', 'TIME_BARRED')
    .allow(null)
    .description('Set at approval'),
  creditNoteNo: Joi.string().allow(null),
  creditNoteAmount: Joi.string()
    .allow(null)
    .description('Rupees; the credit note decides the amount'),
  refundAmount: Joi.string()
    .allow(null)
    .description(
      'Rupees requested from payment-service (the failed-delivery charge already taken off)',
    ),
  chargeAmount: Joi.string()
    .example('141.60')
    .description(
      'D-80: failed-delivery charge incl. GST taken from the refund; a preview until approval',
    ),
  chargeDocNo: Joi.string().allow(null).description('Tax invoice of that charge (set at approval)'),
  makerId: Joi.string().uuid(),
  submittedAt: Joi.date().allow(null),
  decidedBy: Joi.string().uuid().allow(null),
  decidedAt: Joi.date().allow(null),
  decisionNote: Joi.string().allow(null),
  version: Joi.number().integer(),
  createdAt: Joi.date(),
}).meta({ className: 'CreditNoteRequest' });

const OrderReturn = Joi.object({
  id: Joi.string().uuid(),
  returnNo: Joi.string().example('RET-26-0000042'),
  type: Joi.string().valid('CUSTOMER_RETURN', 'RTO'),
  status: Joi.string().valid(
    'REQUESTED',
    'APPROVED',
    'PICKUP_SCHEDULED',
    'PICKED_UP',
    'RECEIVED',
    'INSPECTED',
    'SETTLEMENT_PENDING',
    'SETTLED',
    'CLOSED',
    'REJECTED',
    'CANCELLED',
  ),
  orderId: Joi.string().uuid(),
  orderNo: Joi.string(),
  shipmentId: Joi.string().uuid(),
  userId: Joi.string().uuid(),
  warehouseReturnId: Joi.string().uuid().allow(null),
  warehouseStatus: Joi.string()
    .allow(null)
    .description('Last warehouse status (pickup, receiving, grading)'),
  reasonCode: Joi.string(),
  remarks: Joi.string().allow(null),
  biological: Joi.boolean().description(
    'A cold-chain line: approval needs returns.biological_approve',
  ),
  buyerFault: Joi.boolean().description(
    'RTO: the warehouse checked that the buyer caused the failed delivery',
  ),
  integrityNote: Joi.string().allow(null),
  requestedBy: Joi.string().uuid().allow(null),
  decidedBy: Joi.string().uuid().allow(null),
  decidedAt: Joi.date().allow(null),
  decisionNote: Joi.string().allow(null),
  settledAt: Joi.date().allow(null),
  closedAt: Joi.date().allow(null),
  closedBy: Joi.string().uuid().allow(null),
  units: Joi.number().integer(),
  lines: Joi.array().items(Line),
  version: Joi.number().integer(),
  createdAt: Joi.date(),
  updatedAt: Joi.date(),
}).meta({ className: 'OrderReturn' });

const History = Joi.array().items(
  Joi.object({
    id: Joi.string().uuid(),
    actorUserId: Joi.string().uuid(),
    action: Joi.string(),
    reason: Joi.string().allow(null),
    createdAt: Joi.date(),
  }),
);

const ret = (d: Omit<RouteDocs, 'tag' | 'auth'> & { permission: string }): RouteDocs => ({
  tag: ADMIN_RETURNS_TAG,
  auth: AUTH_ADMIN,
  ...d,
});
const cnr = (d: Omit<RouteDocs, 'tag' | 'auth'> & { permission: string }): RouteDocs => ({
  tag: ADMIN_CREDIT_NOTES_TAG,
  auth: AUTH_ADMIN,
  ...d,
});
const one = (description: string) => ({ status: 200 as const, description, data: OrderReturn });
const oneCnr = (description: string) => ({
  status: 200 as const,
  description,
  data: CreditNoteRequest,
});

export const RETURN_DOCS = {
  kpis: ret({
    summary: 'Returns dashboard counts (W17.01)',
    description:
      'Awaiting approval, with the warehouse, to settle, settlement pending, open RTOs, credit-note requests waiting for approval, and counts per status.',
    permission: 'returns.view',
    success: {
      status: 200,
      description: 'Counts',
      data: Joi.object({
        awaitingApproval: Joi.number().integer(),
        withWarehouse: Joi.number().integer(),
        toSettle: Joi.number().integer(),
        settlementPending: Joi.number().integer(),
        rtoOpen: Joi.number().integer(),
        creditNotesPendingApproval: Joi.number().integer(),
        byStatus: Joi.object().pattern(Joi.string(), Joi.number().integer()),
      }),
    },
  }),
  list: ret({
    summary: 'Returns (W17.01)',
    description:
      'Newest first, keyset paging (`cursor`, `limit` ≤ 100). Filters: `status`, `type` (CUSTOMER_RETURN · RTO), `orderId`, `q` (exact RET- or ORD- number), `from` / `to` (IST dates, inclusive).',
    permission: 'returns.view',
    success: {
      status: 200,
      description: 'A page of returns',
      paginated: true,
      data: Joi.array().items(OrderReturn),
    },
    errors: [422],
  }),
  detail: ret({
    summary: 'Return detail',
    description:
      'Lines with received / accepted quantities, its credit-note requests and the audit history.',
    permission: 'returns.view',
    success: {
      status: 200,
      description: 'The return',
      data: OrderReturn.keys({
        creditNoteRequests: Joi.array().items(CreditNoteRequest),
        history: History,
      }),
    },
    errors: [404],
  }),
  create: ret({
    summary: 'Raise a customer return (W17.02)',
    description:
      'Units of a **delivered** shipment (DELIVERED / FULFILLED). Per line `qty` ≤ delivered − units in other live returns of that shipment (**409 QTY_EXCEEDS_DELIVERED** with `returnable`). A cold-chain line marks the return `biological`. Starts REQUESTED; a second person approves.',
    permission: 'returns.manage',
    headers: IDEM,
    requestExample: {
      orderId: IDS.order,
      shipmentId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d7e01',
      lines: [{ orderLineNo: 1, qty: 2 }],
      reasonCode: 'DAMAGED_IN_TRANSIT',
      remarks: 'Two cartons crushed on arrival',
    },
    success: { status: 201, description: 'Created', data: OrderReturn },
    errors: [404, 409, 422],
  }),
  approve: ret({
    summary: 'Approve a return (W17.03)',
    description: `REQUESTED → APPROVED; the warehouse is told to expect the goods (\`order.return_approved.v1\`). The requester cannot approve (**403 SOD_VIOLATION**). A biological return also needs \`returns.biological_approve\` (**403 BIOLOGICAL_APPROVAL_REQUIRED**) and \`integrityNote\` (cold-chain integrity assessment).${VERSION_NOTE}`,
    permission: 'returns.approve',
    requestExample: {
      expectedVersion: 0,
      integrityNote: 'Logger shows 2–8 °C throughout; seal intact',
    },
    success: one('Approved'),
    errors: [403, 404, 409, 422],
  }),
  reject: ret({
    summary: 'Reject a return (W17.03)',
    description: `REQUESTED → REJECTED (terminal) with a reason.${VERSION_NOTE}`,
    permission: 'returns.approve',
    requestExample: { expectedVersion: 0, reason: 'Outside the agreed return conditions' },
    success: one('Rejected'),
    errors: [404, 409, 422],
  }),
  cancel: ret({
    summary: 'Cancel a return request',
    description: `REQUESTED → CANCELLED with a reason. After approval the warehouse cancels its pickup instead (the return follows).${VERSION_NOTE}`,
    permission: 'returns.manage',
    requestExample: { expectedVersion: 0, reason: 'Raised on the wrong shipment' },
    success: one('Cancelled'),
    errors: [404, 409, 422],
  }),
  settle: ret({
    summary: 'Settle a return: refund / credit (W17.09)',
    description: `Creates a **credit-note request** in PENDING_APPROVAL for the eligible units (customer return: graded \`acceptedQty\`, after INSPECTED; RTO: \`qty\`, all units sent out, from RECEIVED) → the return is SETTLEMENT_PENDING. Approving the request (another person) issues the credit note and the refund. **409 QTY_NOT_ELIGIBLE** with \`eligible\`.\n\n**Failed-delivery charge (D-80):** for an RTO with \`buyerFault: true\` settled as REFUND, the share of the delivery fee before discounts shown at checkout (60 %) + GST is taken from the refund, once per order; \`waiveCharge: true\` skips it (give the reason).${VERSION_NOTE}`,
    permission: 'returns.manage',
    requestExample: {
      expectedVersion: 3,
      mode: 'REFUND',
      lines: [{ orderLineNo: 1, qty: 2 }],
      reason: 'Damaged in transit; refund to the original payment',
    },
    success: one('Settlement requested'),
    errors: [404, 409, 422],
  }),
  close: ret({
    summary: 'Close a return',
    description: `SETTLED → CLOSED, or RECEIVED / INSPECTED → CLOSED when no credit is due (\`reason\` required then).${VERSION_NOTE}`,
    permission: 'returns.manage',
    requestExample: { expectedVersion: 5 },
    success: one('Closed'),
    errors: [404, 409, 422],
  }),
};

export const CNR_DOCS = {
  list: cnr({
    summary: 'Credit-note requests (W20.04)',
    description:
      'Newest first, keyset paging. Filters: `status`, `orderId`, `returnId`, `q` (exact CNR- or ORD- number), `from` / `to` (IST dates).',
    permission: 'invoices.view',
    success: {
      status: 200,
      description: 'A page of requests',
      paginated: true,
      data: Joi.array().items(CreditNoteRequest),
    },
    errors: [422],
  }),
  detail: cnr({
    summary: 'Credit-note request detail',
    description: 'The request with its audit history.',
    permission: 'invoices.view',
    success: {
      status: 200,
      description: 'The request',
      data: CreditNoteRequest.keys({ history: History }),
    },
    errors: [404],
  }),
  create: cnr({
    summary: 'Draft a credit note without a return',
    description:
      'Price correction, short supply, quality issue… on a shipment that left the warehouse (**409 NOT_INVOICED** otherwise). Lines are checked against the order (**409 INVALID_LINES**); the final cap is the invoice itself (never more than invoiced). Returns use `POST /admin/orders/returns/{id}/settle` instead.',
    permission: 'invoices.manage',
    headers: IDEM,
    requestExample: {
      orderId: IDS.order,
      shipmentId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d7e01',
      lines: [{ orderLineNo: 1, qty: 1 }],
      mode: 'REFUND',
      reasonCode: 'PRICE_CORRECTION',
      reason: 'Billed at the old list price',
    },
    success: { status: 201, description: 'Draft created', data: CreditNoteRequest },
    errors: [404, 409, 422],
  }),
  submit: cnr({
    summary: 'Submit a draft for approval',
    description: `DRAFT → PENDING_APPROVAL.${VERSION_NOTE}`,
    permission: 'invoices.manage',
    requestExample: { expectedVersion: 0 },
    success: oneCnr('Submitted'),
    errors: [404, 409, 422],
  }),
  approve: cnr({
    summary: 'Approve: issue the credit note and the refund',
    description: `PENDING_APPROVAL → APPROVED by someone other than the maker (**403 SOD_VIOLATION**). In one transaction: the GST credit note against the shipment invoice (cumulative, never above invoiced) and — mode REFUND — the refund decision for the credit-note amount, capped at what is still refundable (payment-service runs it; its own approval threshold still applies). No invoice / past the CGST s.34 deadline: REFUND proceeds on the line shares (alerted), CREDIT_ONLY answers **409 NO_INVOICE / TIME_BARRED**. A repeat by the same approver returns the approved request. A linked return becomes SETTLED. A failed-delivery charge is computed again on the final refund, billed with its own tax invoice (\`chargeDocNo\`) and taken off the refund (never more than the refund).${VERSION_NOTE}`,
    permission: 'invoices.approve',
    headers: IDEM,
    requestExample: { expectedVersion: 1, note: 'Checked against the GRN photos' },
    success: oneCnr('Approved'),
    errors: [403, 404, 409, 422],
  }),
  reject: cnr({
    summary: 'Reject a request',
    description: `PENDING_APPROVAL → REJECTED (not by the maker). A linked return goes back to RECEIVED / INSPECTED so it can be settled again.${VERSION_NOTE}`,
    permission: 'invoices.approve',
    requestExample: { expectedVersion: 1, reason: 'Quantity does not match the inspection' },
    success: oneCnr('Rejected'),
    errors: [403, 404, 409, 422],
  }),
  cancel: cnr({
    summary: 'Cancel a request',
    description: `DRAFT / PENDING_APPROVAL → CANCELLED. A linked return goes back to RECEIVED / INSPECTED.${VERSION_NOTE}`,
    permission: 'invoices.manage',
    requestExample: { expectedVersion: 0, reason: 'Raised on the wrong order line' },
    success: oneCnr('Cancelled'),
    errors: [404, 409, 422],
  }),
};
