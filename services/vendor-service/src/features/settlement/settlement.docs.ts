import { metricValueSchema } from '@farmx/common/metrics';
import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import {
  ADMIN_SETTLEMENT_TAG,
  AUTH_ADMIN,
  AUTH_VENDOR,
  IDEMPOTENCY_HEADER,
  MONEY_IDEMPOTENCY_HEADER,
  VENDOR_PORTAL_TAG,
  docOf,
} from '../../docs/shared.js';

const id = Joi.string().guid();
const at = Joi.date().iso();
const paise = Joi.number().integer().description('integer paise');
const history = Joi.array().items(
  Joi.object({
    action: Joi.string(),
    actorUserId: id.allow(null),
    reason: Joi.string().allow(null),
    after: Joi.object().allow(null),
    createdAt: at,
  }),
);

const term = Joi.object({
  id,
  termNo: Joi.string(),
  vendorId: id,
  scopeKey: Joi.string().description('ALL or a variant id'),
  basis: Joi.string().valid('RATE', 'COMMISSION'),
  ratePaise: paise.allow(null),
  commissionBps: Joi.number().integer().allow(null),
  minFeePaise: paise.allow(null),
  gstRateBps: Joi.number().integer().allow(null),
  note: Joi.string().allow(null),
  status: Joi.string().valid('DRAFT', 'PENDING_APPROVAL', 'ACTIVE', 'SUPERSEDED', 'REJECTED'),
  effectiveFrom: at.allow(null),
  supersededAt: at.allow(null),
  makerId: id,
  submittedAt: at.allow(null),
  decidedBy: id.allow(null),
  decidedAt: at.allow(null),
  decisionNote: Joi.string().allow(null),
  version: Joi.number().integer(),
  createdAt: at,
  updatedAt: at,
}).meta({ className: 'VendorTerm' });

const payable = Joi.object({
  id,
  titleEventId: id,
  part: Joi.number()
    .integer()
    .description(
      '0 = the payable of the title event; 1, 2 … = its units that were not delivered with the rest',
    ),
  kind: Joi.string().valid('TRANSFER', 'REVERSAL', 'LOSS'),
  vendorId: id,
  warehouseId: id.allow(null),
  variantId: id.allow(null),
  batchId: id.allow(null),
  orderId: id.allow(null),
  shipmentId: id.allow(null),
  refNo: Joi.string().allow(null),
  reversesTitleId: id.allow(null),
  qty: Joi.number().integer(),
  status: Joi.string()
    .valid('PENDING_PRICING', 'ACCRUED', 'ON_HOLD', 'IN_RUN', 'SETTLED', 'CLOSED')
    .description(
      'CLOSED = a sale that never reached the buyer and its reversal, closed against each other and never paid',
    ),
  prevStatus: Joi.string().allow(null),
  holdReason: Joi.string().allow(null).description('NO_PRICE / NO_RATE when the system held it'),
  termId: id.allow(null),
  basis: Joi.string().allow(null),
  basisSnapshot: Joi.object()
    .allow(null)
    .description('title facts, term version and GST rate it was priced with'),
  unitPaise: paise.allow(null),
  grossPaise: paise,
  commissionPaise: paise,
  gstPaise: paise,
  amountPaise: paise.description('gross − commission + GST; negative for a REVERSAL'),
  occurredAt: at.allow(null),
  accruedAt: at.allow(null),
  dueAt: at
    .allow(null)
    .description(
      'when it may be paid: at delivery, or at once for a loss FarmX bears; null = not delivered yet, no run takes it',
    ),
  runId: id.allow(null),
  attempts: Joi.number().integer(),
  lastError: Joi.string()
    .allow(null)
    .description('NO_TERM, ORIGINAL_PENDING, ORIGINAL_NOT_DUE or the last read failure'),
  version: Joi.number().integer(),
  createdAt: at,
  updatedAt: at,
}).meta({ className: 'VendorPayable' });

const deduction = Joi.object({
  id,
  dedNo: Joi.string(),
  vendorId: id,
  kind: Joi.string().valid(
    'WRITE_OFF',
    'STORAGE',
    'RTV_FREIGHT',
    'DEBIT_NOTE',
    'REVERSAL',
    'OTHER',
  ),
  sourceRef: Joi.string(),
  sourceNo: Joi.string().allow(null),
  warehouseId: id.allow(null),
  amountPaise: paise,
  reason: Joi.string(),
  status: Joi.string().valid(
    'DRAFT',
    'PENDING_APPROVAL',
    'APPROVED',
    'APPLIED',
    'REJECTED',
    'CANCELLED',
  ),
  makerId: id.allow(null).description('null = raised by a warehouse vendor charge'),
  decidedBy: id.allow(null),
  decidedAt: at.allow(null),
  decisionNote: Joi.string().allow(null),
  runId: id.allow(null),
  appliedAt: at.allow(null),
  version: Joi.number().integer(),
  createdAt: at,
  updatedAt: at,
}).meta({ className: 'VendorDeduction' });

const run = Joi.object({
  id,
  runNo: Joi.string(),
  vendorId: id,
  runDate: at,
  status: Joi.string().valid(
    'DRAFT',
    'PENDING_APPROVAL',
    'PENDING_DUAL',
    'APPROVED',
    'ON_HOLD',
    'PAID',
    'REJECTED',
  ),
  prevStatus: Joi.string().allow(null),
  holdReason: Joi.string().allow(null),
  payableCount: Joi.number().integer(),
  deductionCount: Joi.number().integer(),
  grossPaise: paise.description('payables after commission, before GST'),
  gstPaise: paise,
  deductionsPaise: paise,
  netPaise: paise.description('what is paid'),
  generatedBy: id.allow(null).description('null = the daily job'),
  submittedBy: id.allow(null),
  submittedAt: at.allow(null),
  approvedBy: id.allow(null),
  approvedAt: at.allow(null),
  dualBy: id.allow(null),
  dualAt: at.allow(null),
  decisionNote: Joi.string().allow(null),
  rejectedBy: id.allow(null),
  rejectedAt: at.allow(null),
  rejectReason: Joi.string().allow(null),
  paidAt: at.allow(null),
  version: Joi.number().integer(),
  createdAt: at,
  updatedAt: at,
}).meta({ className: 'SettlementRun' });

const payment = Joi.object({
  id,
  runId: id,
  vendorId: id,
  utr: Joi.string(),
  paidAt: at,
  amountPaise: paise,
  proofKey: Joi.string().allow(null),
  payerId: id,
  createdAt: at,
});

const reversal = Joi.object({
  id,
  revNo: Joi.string(),
  runId: id,
  vendorId: id,
  amountPaise: paise,
  reason: Joi.string(),
  status: Joi.string().valid('PENDING_APPROVAL', 'APPROVED', 'REJECTED'),
  raisedBy: id,
  decidedBy: id.allow(null),
  decidedAt: at.allow(null),
  decisionNote: Joi.string().allow(null),
  deductionId: id.allow(null),
  version: Joi.number().integer(),
  createdAt: at,
  updatedAt: at,
}).meta({ className: 'SettlementReversal' });

const statementHead = {
  id,
  stmtNo: Joi.string(),
  vendorId: id,
  fromDay: at,
  toDay: at,
  totals: Joi.object({
    vendorCode: Joi.string().allow(null),
    vendorName: Joi.string().allow(null),
    payablesPaise: paise,
    commissionPaise: paise,
    gstPaise: paise,
    deductionsPaise: paise,
    netPaise: paise,
    paidPaise: paise,
    lines: Joi.number().integer(),
    truncated: Joi.boolean(),
  }),
  createdBy: id,
  createdAt: at,
};
const statementSummary = Joi.object(statementHead).meta({ className: 'VendorStatementSummary' });
const statement = Joi.object({
  ...statementHead,
  lines: Joi.array().items(
    Joi.object({
      at,
      type: Joi.string(),
      ref: Joi.string().allow(null),
      qty: Joi.number().integer().allow(null),
      grossPaise: paise,
      commissionPaise: paise,
      gstPaise: paise,
      amountPaise: paise,
      status: Joi.string().allow(null),
      runId: id.allow(null),
    }),
  ),
}).meta({ className: 'VendorStatement' });

const payeeFields = {
  vendorId: id,
  configured: Joi.boolean().description('false = no payout account yet (fields null, version 0)'),
  accountName: Joi.string(),
  accountMasked: Joi.string().example('XXXXXX4321'),
  last4: Joi.string(),
  ifsc: Joi.string(),
  bankName: Joi.string().allow(null),
  proofKey: Joi.string().allow(null),
  updatedBy: id,
  version: Joi.number().integer(),
  updatedAt: at,
};
const payee = Joi.object(payeeFields).meta({ className: 'VendorPayee' });
const payeeFull = Joi.object({
  runId: id,
  runNo: Joi.string(),
  netPaise: paise,
  ...payeeFields,
  accountNumber: Joi.string(),
}).meta({
  className: 'VendorPayeeForRun',
});

const kpis = Joi.object({
  asOf: at,
  pendingPricing: Joi.number().integer(),
  payablesOnHold: Joi.number().integer(),
  accruedPaise: paise,
  notDuePaise: paise.description('part of accrued: goods not delivered yet'),
  inRunPaise: paise,
  vendorsDue: Joi.number().integer(),
  runsAwaitingApproval: Joi.number().integer(),
  runsAwaitingDual: Joi.number().integer(),
  runsApprovedUnpaid: Joi.number().integer(),
  paidTodayPaise: paise,
  reversalsPending: Joi.number().integer(),
  deductionsPending: Joi.number().integer(),
  sameDayPayoutPct: Joi.number()
    .allow(null)
    .description('K2: runs of the last 30 days paid on their run day'),
  exposurePaise: paise.description('accrued + in runs (unpaid vendor money)'),
  exposureCeilingPaise: paise,
  exposureState: Joi.string().valid('OK', 'ALERT'),
  tds: Joi.string().valid('NOT_AVAILABLE').description('TDS 194Q / TCS 52 wait for CA sign-off'),
}).meta({ className: 'SettlementKpis' });

const generated = Joi.object({
  day: Joi.string(),
  cutoff: at,
  runs: Joi.array().items(run),
  skipped: Joi.array().items(
    Joi.object({
      vendorId: id,
      reason: Joi.string().description(
        'NOTHING_DUE · NET_NOT_POSITIVE · RUN_<status> (the day’s run is past DRAFT)',
      ),
    }),
  ),
});

const metricsReport = Joi.object({
  from: Joi.string(),
  to: Joi.string(),
  metrics: Joi.array().items(metricValueSchema),
  asOf: at,
}).meta({
  className: 'SettlementMetricsReport',
});

const withHistory = (schema: Joi.ObjectSchema, extra: Record<string, Joi.Schema> = {}) =>
  schema.keys({ history, ...extra });

interface Opts {
  status?: 200 | 201;
  paginated?: boolean;
  money?: boolean;
  write?: boolean;
  errors?: RouteDocs['errors'];
  headers?: RouteDocs['success']['headers'];
}

const doc = (
  summary: string,
  description: string,
  permission: string,
  data: Joi.Schema | undefined,
  o: Opts = {},
): RouteDocs => ({
  tag: ADMIN_SETTLEMENT_TAG,
  summary,
  description,
  auth: AUTH_ADMIN,
  permission,
  ...(o.money === true
    ? { headers: MONEY_IDEMPOTENCY_HEADER }
    : o.write === true
      ? { headers: IDEMPOTENCY_HEADER }
      : {}),
  success: {
    status: o.status ?? 200,
    description: summary,
    ...(data === undefined ? {} : { data }),
    paginated: o.paginated,
    ...(o.headers === undefined ? {} : { headers: o.headers }),
  },
  errors: o.errors ?? (o.paginated === true ? [422] : [404, 409, 422]),
});

const FILE = (type: string) => ({
  'Content-Type': { description: type, schema: { type: 'string' } },
});

export const SETTLEMENT_DOCS = {
  kpis: doc(
    'Settlement KPIs',
    'Payables pending pricing / on hold, accrued (and its not-due part) and in-run ₹, runs awaiting approval / dual / payment, paid today, same-day payout % (K2, 30 days), exposure vs the alert ceiling (`ALERT` also raises `settlement.exposure_alert.v1` once a day). Cached 30 s.',
    'settlements.view',
    kpis,
    { errors: [] },
  ),
  metrics: doc(
    'Settlement metrics (D-76)',
    '`from`–`to` IST days (≤ 92). `k2` (#47, K2 ≥ 98 %): PAID runs of those run days paid on their own run day. `settlementLagHours` (#48): mean hours from the due date (delivery) to the payout, payouts in the period, against the period before. `exposurePct` / `exposureValue` (#21): unpaid vendor money now ÷ the alert ceiling.',
    'settlements.view',
    metricsReport,
    { errors: [422] },
  ),
  reversalMetrics: doc(
    'Reversal metrics (D-76 #51)',
    'Count and ₹ of payout reversals approved in the period, against the period before. Super Admin only.',
    'settlements.reverse',
    metricsReport,
    { errors: [422] },
  ),
  history: doc(
    'History of a settlement record',
    'Audit trail (oldest first) of a term, payable, deduction, run, reversal or statement id, or a vendor id for payee changes and reads.',
    'settlements.view',
    history,
    { errors: [] },
  ),

  listTerms: doc(
    'Vendor terms',
    'Newest first. Filter by vendor and status.',
    'settlements.view',
    term,
    { paginated: true },
  ),
  getTerm: doc('Vendor term', 'One term version.', 'settlements.view', term),
  createTerm: doc(
    'Draft a vendor term',
    'RATE (consignment rate × qty) or COMMISSION (price − max(commission %, min fee × qty)), vendor GST at the term rate or the SKU rate. Scope `ALL` or one variant (wins). One open draft per vendor × scope (409 `DRAFT_EXISTS`). Never retroactive: payables keep the term they were priced with.',
    'settlements.manage',
    term,
    { status: 201, write: true },
  ),
  patchTerm: doc(
    'Edit a draft term',
    'DRAFT only, with `expectedVersion`. 409 `VERSION_CONFLICT`, `BAD_STATUS`.',
    'settlements.manage',
    term,
    { write: true },
  ),
  submitTerm: doc(
    'Send a term for approval',
    'DRAFT → PENDING_APPROVAL.',
    'settlements.manage',
    term,
    { write: true },
  ),
  approveTerm: doc(
    'Approve a vendor term',
    'PENDING_APPROVAL → ACTIVE now; the ACTIVE term of the same vendor × scope becomes SUPERSEDED in the same transaction. Not the maker (403 `SAME_PERSON`).',
    'settlements.approve',
    term,
    { write: true },
  ),
  rejectTerm: doc(
    'Reject a vendor term',
    'PENDING_APPROVAL → REJECTED with a note. Not the maker.',
    'settlements.approve',
    term,
    { write: true },
  ),

  listPayables: doc(
    'Payable ledger',
    'One row per warehouse title event, newest first. Filter by vendor, status, kind, run or due / not due. A payable is due (`dueAt`) only once its goods are delivered, for the delivered units; the rest stays as a separate, undue part.',
    'settlements.view',
    payable,
    { paginated: true },
  ),
  getPayable: doc(
    'Payable',
    'With the basis snapshot and its history.',
    'settlements.view',
    withHistory(payable),
  ),
  holdPayable: doc(
    'Hold a payable',
    'ACCRUED → ON_HOLD (a discrepancy): kept out of runs until released. Reason required.',
    'settlements.manage',
    payable,
    { write: true },
  ),
  releasePayable: doc(
    'Release a payable',
    'ON_HOLD → back. A payable never priced (system hold NO_PRICE / NO_RATE) is priced now with `unitPricePaise`, or goes back to PENDING_PRICING for the 15-min sweep.',
    'settlements.approve',
    payable,
    { money: true },
  ),

  listDeductions: doc(
    'Deductions',
    'Newest first. Warehouse vendor charges arrive PENDING_APPROVAL; finance raises the rest.',
    'settlements.view',
    deduction,
    { paginated: true },
  ),
  getDeduction: doc('Deduction', 'With its history.', 'settlements.view', withHistory(deduction)),
  createDeduction: doc(
    'Raise a deduction',
    'DRAFT (RTV freight, debit note, other …), taken off the vendor’s next run once approved.',
    'settlements.manage',
    deduction,
    { status: 201, money: true },
  ),
  submitDeduction: doc(
    'Send a deduction for approval',
    'DRAFT → PENDING_APPROVAL.',
    'settlements.manage',
    deduction,
    { money: true },
  ),
  approveDeduction: doc(
    'Approve a deduction',
    'PENDING_APPROVAL → APPROVED; the next run applies it once. Not the maker.',
    'settlements.approve',
    deduction,
    { money: true },
  ),
  rejectDeduction: doc(
    'Reject a deduction',
    'PENDING_APPROVAL → REJECTED with a note. Not the maker.',
    'settlements.approve',
    deduction,
    { money: true },
  ),
  cancelDeduction: doc(
    'Withdraw a deduction',
    'DRAFT / PENDING_APPROVAL → CANCELLED (hand-raised only; 409 `EVENT_RAISED`).',
    'settlements.manage',
    deduction,
    { money: true },
  ),

  listRuns: doc(
    'Settlement runs',
    'Newest first. Filter by vendor, status and run day.',
    'settlements.view',
    run,
    { paginated: true },
  ),
  getRun: doc(
    'Settlement run',
    'With the payment (when PAID) and its history. Its payables and deductions: list them with `runId`.',
    'settlements.view',
    withHistory(run, { payment: payment.allow(null) }),
  ),
  generateRuns: doc(
    'Generate settlement runs',
    'Per vendor and IST day: payables due by the cut-off (goods delivered) minus approved deductions. The daily job does it at the cut-off; this tops up a DRAFT run or creates it. Net ≤ 0 is skipped. Job and manual runs of one vendor-day never double (advisory lock + unique vendor-day).',
    'settlements.manage',
    generated,
    { money: true, errors: [422] },
  ),
  submitRun: doc('Submit a run', 'DRAFT → PENDING_APPROVAL.', 'settlements.manage', run, {
    money: true,
  }),
  approveRun: doc(
    'Approve a run',
    'PENDING_APPROVAL → APPROVED, or PENDING_DUAL at or above the dual-control amount; PENDING_DUAL → APPROVED by a Super Admin (403 `DUAL_CONTROL`). Never the person who generated, submitted or first approved it (403 `SAME_PERSON`).',
    'settlements.approve',
    run,
    { money: true },
  ),
  rejectRun: doc(
    'Reject a run',
    'DRAFT / pending → REJECTED with a note: its payables and deductions go to the next run.',
    'settlements.approve',
    run,
    { money: true },
  ),
  holdRun: doc(
    'Hold a run',
    'Pending or APPROVED → ON_HOLD with a note.',
    'settlements.approve',
    run,
    { money: true },
  ),
  releaseRun: doc('Release a run', 'ON_HOLD → its previous status.', 'settlements.approve', run, {
    money: true,
  }),
  markPaid: doc(
    'Record the payment of a run',
    'APPROVED → PAID with the bank UTR (unique: 409 `UTR_USED`) and payment time; payables become SETTLED. Not an approver of the run.',
    'settlements.manage',
    run,
    { money: true },
  ),
  runPayee: doc(
    'Bank account to pay a run',
    'Full account number of the vendor of an APPROVED run, for the manual transfer. Refused to the run’s approvers (403 `SAME_PERSON`); every read is audited.',
    'settlements.manage',
    payeeFull,
  ),

  listReversals: doc('Reversals', 'Newest first.', 'settlements.view', reversal, {
    paginated: true,
  }),
  getReversal: doc('Reversal', 'With its history.', 'settlements.view', withHistory(reversal)),
  raiseReversal: doc(
    'Raise a reversal',
    'Take money back from a PAID run (never more than was paid minus pending / approved reversals: 409 `OVER_REVERSAL`).',
    'settlements.manage',
    reversal,
    { status: 201, money: true },
  ),
  approveReversal: doc(
    'Approve a reversal',
    'Super Admin, not the raiser: becomes an APPROVED deduction netted in the next run.',
    'settlements.reverse',
    reversal,
    { money: true },
  ),
  rejectReversal: doc(
    'Reject a reversal',
    'Super Admin, not the raiser.',
    'settlements.reverse',
    reversal,
    { money: true },
  ),

  listStatements: doc(
    'Vendor statements',
    'Newest first (totals only).',
    'settlements.view',
    statementSummary,
    { paginated: true },
  ),
  getStatement: doc(
    'Vendor statement',
    'Totals and lines (immutable).',
    'settlements.view',
    statement,
  ),
  createStatement: doc(
    'Create a vendor statement',
    'Immutable snapshot of the IST days `from`–`to` (≤ 92): priced payables, applied deductions, payments.',
    'settlements.manage',
    statement,
    { status: 201, write: true },
  ),
  statementPdf: doc(
    'Statement PDF',
    'A4 PDF of the stored statement.',
    'settlements.export',
    undefined,
    { errors: [404], headers: FILE('application/pdf') },
  ),
  statementCsv: doc(
    'Statement CSV',
    'The stored lines as CSV (paise).',
    'settlements.export',
    undefined,
    { errors: [404], headers: FILE('text/csv') },
  ),

  getPayee: doc(
    'Vendor payee (masked)',
    'Payout account, masked (last 4 + IFSC); `configured: false` when none is set yet.',
    'settlements.view',
    payee,
    { errors: [] },
  ),
  putPayee: doc(
    'Set the vendor payee',
    'Account number stored AES-256-GCM encrypted; shown masked. Refused while a run of the vendor awaits approval or payment (409 `RUN_IN_FLIGHT`). Audited.',
    'settlements.manage',
    payee,
    { write: true },
  ),
} satisfies Record<string, RouteDocs>;

// ── D-79 vendor portal settlements (#79–#86) + staff invoice-mismatch queue ──

const vdoc = docOf(VENDOR_PORTAL_TAG, AUTH_VENDOR);
const inr = Joi.string()
  .pattern(/^-?\d+\.\d{2}$/)
  .description('rupees, 2 decimals');
const runStatus = Joi.string().valid('SCHEDULED', 'PROCESSING', 'PAID', 'HELD', 'FAILED');

const vendorSummary = Joi.object({
  month: Joi.string().description('current IST month YYYY-MM'),
  settled: inr.description('paid this month'),
  pending: inr.description('owed, not paid yet (accrued + runs before approval or on hold)'),
  notDue: inr.description('part of pending: goods not delivered yet; due at delivery'),
  inTransit: inr.description('approved runs waiting for the bank transfer'),
  creditNotes: inr.description('sale reversals this month'),
  deductions: inr.description('deductions applied this month'),
  nextPayout: Joi.object({
    date: Joi.string(),
    amount: inr,
    rail: Joi.valid(null),
    accountMasked: Joi.string().allow(null),
    ifsc: Joi.string().allow(null),
  }).allow(null),
}).meta({ className: 'VendorSettlementSummary' });

const vendorRun = Joi.object({
  runId: id,
  runNo: Joi.string(),
  runDate: Joi.string(),
  orders: Joi.number().integer(),
  units: Joi.number().integer(),
  gross: inr.description('payables incl. GST'),
  deductions: inr,
  tds: Joi.valid(null).description('not computed by FarmX yet'),
  tcs: Joi.valid(null).description('not computed by FarmX yet'),
  net: inr,
  rail: Joi.valid(null).description('manual bank transfer; the rail is not recorded'),
  status: runStatus,
  utr: Joi.string().allow(null),
  heldReason: Joi.string().allow(null),
  paidAt: at.allow(null),
}).meta({ className: 'VendorPayoutRun' });

const vendorRunDetail = vendorRun
  .keys({
    timeline: Joi.array().items(
      Joi.object({ at, status: runStatus, note: Joi.string().allow(null) }),
    ),
  })
  .meta({ className: 'VendorPayoutRunDetail' });

const vendorStatement = Joi.object({
  statementId: Joi.string().description('`statement-YYYY-MM`: download it with #86'),
  month: Joi.string(),
  opening: inr,
  sales: inr,
  reversals: inr,
  deductions: inr,
  tds: Joi.valid(null),
  tcs: Joi.valid(null),
  payouts: inr,
  closing: inr,
  byProduct: Joi.array().items(Joi.object({ product: Joi.string(), sales: inr })),
  creditNoteId: Joi.valid(null),
  gstDocumentId: Joi.valid(null),
}).meta({ className: 'VendorMonthStatement' });

const vendorDeduction = Joi.object({
  deductionId: id,
  dedNo: Joi.string(),
  type: Joi.string().valid('STORAGE', 'OTHER'),
  label: Joi.string(),
  reason: Joi.string(),
  amount: inr,
  gst: Joi.valid(null),
  status: Joi.string().valid('APPROVED', 'APPLIED'),
  at,
  documentId: Joi.valid(null),
}).meta({ className: 'VendorDeduction' });

const vendorInvoice = Joi.object({
  invoiceId: id,
  invNo: Joi.string(),
  number: Joi.string(),
  invoiceDate: Joi.string(),
  from: Joi.string(),
  to: Joi.string(),
  units: Joi.number().integer(),
  amount: inr,
  fileName: Joi.string(),
  uploadedAt: at,
  status: Joi.string().valid('CHECKING', 'MATCHED', 'MISMATCH'),
  resolved: Joi.boolean().description('FarmX finance reviewed the mismatch'),
  mismatch: Joi.string().allow(null),
  sold: Joi.object({
    units: Joi.number().integer(),
    amount: inr,
    unpriced: Joi.number().integer(),
  }),
  heldRuns: Joi.array().items(Joi.string()).description('run numbers held by this invoice'),
}).meta({ className: 'VendorTaxInvoice' });

const taxInvoice = Joi.object({
  id,
  invNo: Joi.string(),
  vendorId: id,
  number: Joi.string(),
  invoiceDate: at,
  fromDay: at,
  toDay: at,
  units: Joi.number().integer(),
  amountPaise: paise,
  fileName: Joi.string().allow(null),
  fileSha256: Joi.string().allow(null),
  status: Joi.string().valid('CHECKING', 'MATCHED', 'MISMATCH', 'RESOLVED'),
  soldUnits: Joi.number().integer(),
  soldPaise: paise,
  unpriced: Joi.number().integer(),
  mismatch: Joi.string().allow(null),
  holdNote: Joi.string().allow(null),
  heldRunIds: Joi.array().items(id),
  heldPayables: Joi.number().integer(),
  paidRunIds: Joi.array().items(id),
  uploadedBy: id,
  checkedAt: at.allow(null),
  resolvedBy: id.allow(null),
  resolvedAt: at.allow(null),
  resolveNote: Joi.string().allow(null),
  version: Joi.number().integer(),
  createdAt: at,
  updatedAt: at,
}).meta({ className: 'TaxInvoice' });

export const SETTLEMENT_VENDOR_DOCS = {
  summary: vdoc(
    'Settlement summary',
    '#79: settled, pending, in transit, reversals and deductions this month, and the next payout (masked account).',
    'vendor_finance.view',
    vendorSummary,
    { errors: [] },
  ),
  runs: vdoc(
    'Payout runs',
    '#80: daily payout runs, newest first. TDS / TCS are null (not computed by FarmX yet).',
    'vendor_finance.view',
    vendorRun,
    { paginated: true },
  ),
  run: vdoc(
    'Payout run',
    "#81: one run with its status steps (staff notes are never shown). Another vendor's run answers 404.",
    'vendor_finance.view',
    vendorRunDetail,
    { errors: [404] },
  ),
  statement: vdoc(
    'Monthly statement',
    '#82: opening, sales, reversals, deductions, payouts and closing of an IST month; sales by product (top 20).',
    'vendor_finance.view',
    vendorStatement,
    { errors: [422] },
  ),
  deductions: vdoc(
    'Deductions',
    '#83: approved and applied deductions raised in the month (GST documents: not available yet).',
    'vendor_finance.view',
    Joi.array().items(vendorDeduction),
    { errors: [422] },
  ),
  uploadInvoice: vdoc(
    'Upload a tax invoice',
    '#84: the invoice for a period (≤ 92 days), the file uploaded first with `POST /v1/upload?purpose=vendor_document`. Checked at once against sales of the period: units equal and total within the tolerance → MATCHED; otherwise MISMATCH and your UNPAID runs holding those sales (and the sales not in a run yet) go on hold until FarmX finance reviews it. Sales not priced yet → CHECKING (no hold). 409 `DUPLICATE_INVOICE`.',
    'vendor_finance.manage',
    vendorInvoice,
    { status: 201, write: true, errors: [409, 422] },
  ),
  invoices: vdoc(
    'Tax invoices',
    '#85: your invoices with the check result and the runs each holds.',
    'vendor_finance.view',
    vendorInvoice,
    { paginated: true },
  ),
  document: vdoc(
    'Download a settlement document',
    '#86: `statement-YYYY-MM` (the month as a PDF), a statement FarmX issued to you, or one of your uploaded tax invoices. Streamed by vendor-service (no storage link).',
    'vendor_finance.view',
    undefined,
    { errors: [404] },
  ),
} satisfies Record<string, RouteDocs>;

export const SETTLEMENT_INVOICE_DOCS = {
  list: doc(
    'Vendor tax invoices',
    'D-79 invoice-mismatch queue: filter `status=MISMATCH` (or CHECKING to re-check after pricing).',
    'settlements.view',
    taxInvoice,
    { paginated: true },
  ),
  get: doc(
    'Vendor tax invoice',
    'With the run numbers it holds.',
    'settlements.view',
    taxInvoice.keys({ heldRunNos: Joi.array().items(Joi.string()) }),
  ),
  file: doc(
    'Vendor tax invoice file',
    'The uploaded file, streamed (no storage link).',
    'settlements.view',
    undefined,
    { errors: [404] },
  ),
  recheck: doc(
    'Re-check a tax invoice',
    "CHECKING → MATCHED or MISMATCH once the period's sales are priced (a mismatch holds, as on upload).",
    'settlements.manage',
    taxInvoice,
    { write: true },
  ),
  resolve: doc(
    'Resolve a tax-invoice mismatch',
    'MISMATCH → RESOLVED with a reason (corrected invoice, credit note, accepted gap). `releaseRuns: true` gives back exactly what this invoice held (runs to their previous status, payables to ACCRUED); runs paid meanwhile stay paid. Manual and audited; the vendor is told.',
    'settlements.approve',
    taxInvoice.keys({
      released: Joi.object({ runs: Joi.number().integer(), payables: Joi.number().integer() }),
    }),
    { money: true },
  ),
} satisfies Record<string, RouteDocs>;
