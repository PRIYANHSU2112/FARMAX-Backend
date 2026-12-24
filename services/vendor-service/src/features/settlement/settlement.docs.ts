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
  kind: Joi.string()
    .valid('TRANSFER', 'REVERSAL', 'LOSS', 'KEPT')
    .description(
      'TRANSFER = sold · REVERSAL = back to the vendor · LOSS = FarmX pays for goods it lost before they were sold · KEPT = units of a sale FarmX or the carrier lost: the vendor keeps its money, so the amount is 0 and only the cost is shown',
    ),
  borneBy: Joi.string()
    .valid('VENDOR', 'FARMX', 'LOGISTICS', 'BUYER')
    .allow(null)
    .description('who pays for the units; BUYER = they were delivered after all'),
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
  amountPaise: paise.description('gross − commission + GST; negative for a REVERSAL, 0 for KEPT'),
  occurredAt: at.allow(null),
  accruedAt: at.allow(null),
  dueAt: at
    .allow(null)
    .description(
      'when it may be paid: at delivery, or when FarmX accepts the loss of the units; null = not delivered yet, no run takes it',
    ),
  runId: id.allow(null),
  billId: id.allow(null).description('the daily bill it is on; null = priced before daily bills'),
  gstStatus: Joi.string()
    .valid('NONE', 'WITH_VALUE', 'WAITING', 'RELEASED', 'IN_PAYOUT')
    .description(
      'WAITING = the GST part waits for the vendor’s invoice · RELEASED = the invoice matched, the next run pays it · IN_PAYOUT = in the run `gstRunId` · WITH_VALUE = priced before daily bills',
    ),
  gstReleasedAt: at.allow(null),
  gstRunId: id.allow(null).description('the run that pays the GST part; can be a later one'),
  tdsPaise: paise
    .allow(null)
    .description('TDS taken when the goods left; null = worked out when the run is made'),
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
  gstPaise: paise.description('GST of these payables'),
  gstHeldPaise: paise.description('part of that GST not paid yet: no matching vendor invoice'),
  gstReleasedPaise: paise.description('GST of earlier runs paid now: its invoice matched since'),
  deductionsPaise: paise,
  tdsPaise: paise.description('TDS taken off (the CA’s rule; 0 while it is off)'),
  netPaise: paise.description('what is paid: gross + GST − held + released − deductions − TDS'),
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
  attempt: Joi.number().integer().description('2, 3 … = paid again after the bank returned it'),
  vendorId: id,
  utr: Joi.string(),
  paidAt: at,
  amountPaise: paise,
  last4: Joi.string().allow(null).description('account it was sent to'),
  payerId: id,
  createdAt: at,
  hasProof: Joi.boolean(),
  returnNo: Joi.string().allow(null).description('set when the bank returned it'),
  returnStatus: Joi.string().valid('PENDING', 'APPROVED').allow(null),
}).meta({ className: 'SettlementPayment' });

const paymentReturn = Joi.object({
  id,
  returnNo: Joi.string().example('PRT-2612-0001'),
  paymentId: id,
  runId: id,
  vendorId: id,
  amountPaise: paise,
  returnedAt: at,
  reference: Joi.string().allow(null),
  reason: Joi.string(),
  status: Joi.string().valid('PENDING', 'APPROVED', 'REJECTED'),
  raisedBy: id,
  decidedBy: id.allow(null),
  decidedAt: at.allow(null),
  decisionNote: Joi.string().allow(null),
  version: Joi.number().integer(),
  createdAt: at,
  updatedAt: at,
}).meta({ className: 'SettlementPaymentReturn' });

const billHead = {
  id,
  billNo: Joi.string().example('VDB-2612-0001'),
  vendorId: id,
  buyerGstin: Joi.string().allow('').description('FarmX GSTIN the goods were bought for'),
  billDate: at,
  kind: Joi.string()
    .valid('INVOICE', 'CREDIT_NOTE')
    .description('CREDIT_NOTE = goods of earlier days that came back; its amounts are negative'),
  status: Joi.string()
    .valid('OPEN', 'WAITING', 'MISMATCH', 'MATCHED', 'ACCEPTED')
    .description(
      'OPEN = its day is not over · WAITING = for the vendor’s invoice · ACCEPTED = matched after finance accepted a difference',
    ),
  units: Joi.number().integer(),
  valuePaise: paise.description('before GST'),
  gstPaise: paise,
  invoiceId: id.allow(null),
  settledAt: at.allow(null),
  version: Joi.number().integer(),
  createdAt: at,
  updatedAt: at,
};
const bill = Joi.object(billHead).meta({ className: 'VendorBill' });
const billDetail = Joi.object({
  ...billHead,
  totalPaise: paise,
  interState: Joi.boolean()
    .allow(null)
    .description('IGST instead of CGST + SGST; null = a GSTIN is missing'),
  igstPaise: paise,
  cgstPaise: paise,
  sgstPaise: paise,
  vendor: Joi.object({
    name: Joi.string(),
    code: Joi.string(),
    gstin: Joi.string().allow(null),
  }),
  buyer: Joi.object({
    name: Joi.string().allow(null),
    gstin: Joi.string().allow(null),
    address: Joi.string().allow(null),
  }),
  lines: Joi.array().items(
    Joi.object({
      variantId: id.allow(null),
      sku: Joi.string().allow(null),
      productName: Joi.string().allow(null),
      hsnCode: Joi.string().allow(null),
      gstBps: Joi.number().integer(),
      units: Joi.number().integer(),
      valuePaise: paise,
      gstPaise: paise,
    }),
  ),
  invoices: Joi.array()
    .items(
      Joi.object({
        id,
        invNo: Joi.string(),
        number: Joi.string(),
        invoiceDate: at,
        amountPaise: paise,
        status: Joi.string(),
        mismatch: Joi.string().allow(null),
      }),
    )
    .description('every invoice sent for it, newest first'),
}).meta({ className: 'VendorBillDetail' });

const position = Joi.object({
  id,
  vendorId: id,
  deliveredPaise: paise.description('delivered goods not paid yet, with GST'),
  returnsPaise: paise,
  feesPaise: paise.description('approved deductions'),
  tdsPaise: paise.description('in the runs already made'),
  gstHeldPaise: paise.description('GST of these goods that waits for the vendor’s invoice'),
  gstReleasedPaise: paise.description('GST of goods paid earlier, now to be paid'),
  payoutPaise: paise.description(
    'delivered − returns − fees − TDS − GST held + GST released (never below 0)',
  ),
  owesPaise: paise.description('what the next payouts recover from the vendor'),
  gstWaitingPaise: paise.description('GST of goods already paid that still waits for an invoice'),
  openRuns: Joi.number().integer(),
  bank: Joi.string().valid('OK', 'MISSING', 'CHANGE_PENDING'),
  status: Joi.string().valid('READY', 'NO_INVOICE', 'OWES', 'CLEAR'),
}).meta({ className: 'VendorPosition' });

const batchResult = Joi.object({
  approved: Joi.number().integer(),
  results: Joi.array().items(
    Joi.object({
      id,
      runNo: Joi.string().allow(null),
      status: Joi.string().allow(null),
      ok: Joi.boolean(),
      problem: Joi.string().allow(null),
    }),
  ),
}).meta({ className: 'RunBatchResult' });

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
    tdsPaise: paise.optional().description('missing in statements made before D-84'),
    netPaise: paise,
    paidPaise: paise.description('payments less the ones the bank returned'),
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
  updatedBy: id.description('who asked for this account'),
  version: Joi.number().integer(),
  updatedAt: at,
};
const payeeChange = Joi.object({
  id,
  vendorId: id,
  accountName: Joi.string(),
  accountMasked: Joi.string().example('XXXXXX4321'),
  last4: Joi.string(),
  ifsc: Joi.string(),
  bankName: Joi.string().allow(null),
  reason: Joi.string(),
  status: Joi.string().valid('PENDING', 'APPROVED', 'REJECTED'),
  requestedBy: id,
  decidedBy: id.allow(null),
  decidedAt: at.allow(null),
  decisionNote: Joi.string().allow(null).description('the call that confirmed it, or why not'),
  version: Joi.number().integer(),
  createdAt: at,
  updatedAt: at,
}).meta({ className: 'VendorPayeeChange' });
const payee = Joi.object({
  ...payeeFields,
  checkedBy: id
    .allow(null)
    .description('second person who checked it; null = set before two people were needed'),
  checkedAt: at.allow(null),
  pendingChange: payeeChange.allow(null).description('a new account that waits for its check'),
}).meta({ className: 'VendorPayee' });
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
  gstHeldPaise: paise.description('GST of goods in runs or paid that waits for vendor invoices'),
  vendorsDue: Joi.number().integer(),
  runsAwaitingApproval: Joi.number().integer(),
  runsAwaitingDual: Joi.number().integer(),
  runsApprovedUnpaid: Joi.number().integer(),
  paidTodayPaise: paise,
  reversalsPending: Joi.number().integer(),
  deductionsPending: Joi.number().integer(),
  returnsPending: Joi.number().integer().description('returned payments to confirm'),
  bankChangesPending: Joi.number().integer(),
  sameDayPayoutPct: Joi.number()
    .allow(null)
    .description('K2: runs of the last 30 days paid on their run day'),
  exposurePaise: paise.description('accrued + in runs + GST held (unpaid vendor money)'),
  exposureCeilingPaise: paise,
  exposureState: Joi.string().valid('OK', 'ALERT'),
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
    'Audit trail (oldest first) of a term, payable, deduction, run, reversal, returned payment, tax invoice, bank change or statement id, or a vendor id for its payout account and the reads of it.',
    'settlements.view',
    history,
    { errors: [] },
  ),

  positions: doc(
    'What each vendor gets now',
    'Unpaid money per vendor: delivered goods, returns, fees, TDS, GST held, the payout and why it waits (`NO_INVOICE` = the value is paid, the GST waits; `OWES` = the next payouts recover it). In vendor order.',
    'settlements.view',
    position,
    { paginated: true },
  ),

  listBills: doc(
    'Daily vendor bills',
    'One per vendor, FarmX GSTIN and day (and one for returns of earlier days), drafted by the system from priced sales. Newest first.',
    'settlements.view',
    bill,
    { paginated: true },
  ),
  getBill: doc(
    'Daily vendor bill',
    'With its lines per product, the tax split and the invoices sent for it.',
    'settlements.view',
    billDetail,
    { errors: [404] },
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
    'With its payments (a second one follows a payment the bank returned) and its history. Its payables and deductions: list them with `runId`.',
    'settlements.view',
    withHistory(run, { payments: Joi.array().items(payment) }),
  ),
  paymentFile: doc(
    'Payment advice',
    'The proof kept with a payment (404 when none was given).',
    'settlements.view',
    undefined,
    { errors: [404], headers: FILE('application/pdf or image') },
  ),
  generateRuns: doc(
    'Generate settlement runs',
    'Per vendor and IST day: payables due by the cut-off (goods delivered), GST whose invoice matched since its goods were paid, minus approved deductions and TDS. GST without a matching invoice stays out. The daily job does it at the cut-off; this tops up a DRAFT run or creates it. Net ≤ 0 is skipped and recovered later. Job and manual runs of one vendor-day never double (advisory lock + unique vendor-day).',
    'settlements.manage',
    generated,
    { money: true, errors: [422] },
  ),
  submitRun: doc('Submit a run', 'DRAFT → PENDING_APPROVAL.', 'settlements.manage', run, {
    money: true,
  }),
  approveRun: doc(
    'Approve a run',
    'PENDING_APPROVAL → APPROVED, or PENDING_DUAL at or above the dual-control amount; PENDING_DUAL → APPROVED by a Super Admin (403 `DUAL_CONTROL`). Never the person who generated, submitted or first approved it, a Super Admin included (403 `SAME_PERSON`). 409 `BANK_CHANGE_PENDING` while a new bank account of the vendor waits for its check.',
    'settlements.approve',
    run,
    { money: true },
  ),
  approveRuns: doc(
    'Approve several runs',
    'The approval of one run, for up to 50 at once. Each one succeeds or fails on its own; `results` says why.',
    'settlements.approve',
    batchResult,
    { money: true, errors: [422] },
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
    'APPROVED → PAID with the bank UTR (unique: 409 `UTR_USED`) and payment time; payables become SETTLED. Not an approver of the run, a Super Admin included. Needs a checked bank account (409 `NO_BANK_ACCOUNT`, `BANK_CHANGE_PENDING`).',
    'settlements.manage',
    run,
    { money: true },
  ),
  runPayee: doc(
    'Bank account to pay a run',
    'Full account number of the vendor of an APPROVED run, for the manual transfer. Refused to the run’s approvers (403 `SAME_PERSON`) and while a bank change waits (409 `BANK_CHANGE_PENDING`); every read is audited.',
    'settlements.manage',
    payeeFull,
  ),

  listReturns: doc(
    'Returned payments',
    'Vendor payments the bank sent back. Newest first; `status=PENDING` = waiting for the second person.',
    'settlements.view',
    paymentReturn,
    { paginated: true },
  ),
  getReturn: doc(
    'Returned payment',
    'With the payment it is about and its history.',
    'settlements.view',
    withHistory(paymentReturn, {
      runNo: Joi.string().allow(null),
      utr: Joi.string().allow(null),
      paidAt: at.allow(null),
      last4: Joi.string().allow(null),
    }),
    { errors: [404] },
  ),
  returnFile: doc(
    'Proof of a returned payment',
    'The bank’s paper, streamed.',
    'settlements.view',
    undefined,
    { errors: [404], headers: FILE('application/pdf or image') },
  ),
  raiseReturn: doc(
    'Report a returned payment',
    'The bank sent the last payment of a PAID run back. With the bank’s proof; a second person confirms it. 409 `RETURN_EXISTS`.',
    'settlements.manage',
    paymentReturn,
    { status: 201, money: true },
  ),
  approveReturn: doc(
    'Confirm a returned payment',
    'Not the person who reported it, a Super Admin included. The run is APPROVED again and is paid once more under a new UTR; nothing is taken from the vendor.',
    'settlements.approve',
    paymentReturn,
    { money: true },
  ),
  rejectReturn: doc(
    'Reject a returned payment',
    'The money did go through: the run stays PAID.',
    'settlements.approve',
    paymentReturn,
    { money: true },
  ),
  listReversals: doc('Reversals', 'Newest first.', 'settlements.view', reversal, {
    paginated: true,
  }),
  getReversal: doc('Reversal', 'With its history.', 'settlements.view', withHistory(reversal)),
  raiseReversal: doc(
    'Raise a reversal',
    'Take money back from a PAID run (never more than was paid minus pending / approved reversals: 409 `OVER_REVERSAL`). When the bank sent the payment back use “returned payment” instead (409 `RETURN_PENDING`).',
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
    'Immutable snapshot of the IST days `from`–`to` (≤ 92): priced payables, applied deductions, TDS, payments and returned payments.',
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
    'Payout account, masked (last 4 + IFSC); `configured: false` when none is set yet. With who checked it and the change that waits for its check.',
    'settlements.view',
    payee,
    { errors: [] },
  ),
  putPayee: doc(
    'Ask for a payout account',
    'The first account or a new one, with its proof. Stored AES-256-GCM encrypted, shown masked. It is used only after a second person checks it; the vendor is told, and its payouts wait until then. 409 `CHANGE_PENDING`.',
    'settlements.manage',
    payeeChange,
    { write: true },
  ),
  listPayeeChanges: doc(
    'Bank account changes',
    'Newest first; `status=PENDING` = waiting for the second person.',
    'settlements.view',
    payeeChange,
    { paginated: true },
  ),
  getPayeeChange: doc(
    'Bank account change',
    'With the account in use now, the vendor contact FarmX already had (the number to call) and the history.',
    'settlements.view',
    withHistory(payeeChange, {
      current: Joi.object(payeeFields).allow(null),
      contact: Joi.object({
        name: Joi.string().allow(null),
        phone: Joi.string().allow(null),
        email: Joi.string().allow(null),
      }).allow(null),
    }),
    { errors: [404] },
  ),
  payeeChangeFile: doc(
    'Proof of a bank account',
    'Cancelled cheque or bank letter, streamed.',
    'settlements.view',
    undefined,
    { errors: [404], headers: FILE('application/pdf or image') },
  ),
  approvePayeeChange: doc(
    'Approve a bank account',
    'After checking the proof and calling the vendor on the number FarmX already had: write down who confirmed it. Not the person who asked, a Super Admin included (403 `SAME_PERSON`). Payouts go there from now on.',
    'settlements.approve',
    payeeChange,
    { money: true },
  ),
  rejectPayeeChange: doc(
    'Reject a bank account',
    'The account in use stays; the vendor is told.',
    'settlements.approve',
    payeeChange,
    { money: true },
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
  gstHeld: inr.description('GST that waits for your tax invoices'),
  account: Joi.object({ accountMasked: Joi.string(), ifsc: Joi.string() })
    .allow(null)
    .description('payout account in use'),
  accountChange: Joi.object({ accountMasked: Joi.string(), askedAt: at })
    .allow(null)
    .description('a new account FarmX still checks; payouts wait until then'),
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
  gstHeld: inr.description('GST not paid in this run: it waits for your invoice'),
  gstReleased: inr.description('GST of earlier runs paid now'),
  deductions: inr,
  tds: inr,
  tcs: Joi.valid(null).description('does not apply: FarmX buys and sells in its own name'),
  net: inr,
  rail: Joi.valid(null).description('manual bank transfer; the rail is not recorded'),
  status: runStatus,
  returned: Joi.boolean().description('your bank returned the payment; FarmX pays it again'),
  utr: Joi.string().allow(null),
  heldReason: Joi.string().allow(null),
  paidAt: at.allow(null),
}).meta({ className: 'VendorPayoutRun' });

const vendorRunDetail = vendorRun
  .keys({
    timeline: Joi.array().items(
      Joi.object({
        at,
        status: runStatus.valid('RETURNED').description('RETURNED = your bank sent it back'),
        note: Joi.string().allow(null),
      }),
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
  tds: inr,
  tcs: Joi.valid(null),
  payouts: inr.description('payments less the ones your bank returned'),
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
  status: Joi.string()
    .valid('MATCHED', 'MISMATCH', 'RESOLVED', 'REJECTED', 'REPLACED', 'CHECKING')
    .description(
      'RESOLVED = FarmX accepted the difference · REJECTED = sent back · REPLACED = you uploaded it again',
    ),
  mismatch: Joi.string().allow(null),
  note: Joi.string().allow(null).description('why it was sent back'),
  billed: Joi.object({ units: Joi.number().integer(), amount: inr }).description(
    'what its daily bills say',
  ),
  bills: Joi.array().items(Joi.object({ billId: id, billNo: Joi.string() })),
}).meta({ className: 'VendorTaxInvoice' });

const vendorBillHead = {
  billId: id,
  billNo: Joi.string(),
  billDate: Joi.string(),
  kind: Joi.string()
    .valid('INVOICE', 'CREDIT_NOTE')
    .description('CREDIT_NOTE = goods of earlier days that came back; amounts are negative'),
  buyerGstin: Joi.string().allow(null).description('make the invoice out to this GSTIN'),
  status: Joi.string().valid('OPEN', 'WAITING', 'MISMATCH', 'MATCHED', 'ACCEPTED'),
  units: Joi.number().integer(),
  value: inr.description('before GST'),
  gst: inr,
  total: inr,
  open: Joi.boolean().description('you can upload an invoice for it'),
};
const vendorBill = Joi.object(vendorBillHead).meta({ className: 'VendorDailyBill' });
const vendorBillDetail = Joi.object({
  ...vendorBillHead,
  interState: Joi.boolean().allow(null).description('IGST instead of CGST + SGST'),
  igst: inr,
  cgst: inr,
  sgst: inr,
  vendor: Joi.object({ name: Joi.string(), gstin: Joi.string().allow(null) }),
  buyer: Joi.object({
    name: Joi.string().allow(null),
    gstin: Joi.string().allow(null),
    address: Joi.string().allow(null),
  }),
  lines: Joi.array().items(
    Joi.object({
      sku: Joi.string().allow(null),
      product: Joi.string(),
      hsnCode: Joi.string().allow(null),
      gstPercent: Joi.number(),
      units: Joi.number().integer(),
      value: inr,
      gst: inr,
    }),
  ),
  invoices: Joi.array().items(
    Joi.object({
      invoiceId: id,
      number: Joi.string(),
      status: Joi.string(),
      mismatch: Joi.string().allow(null),
      note: Joi.string().allow(null),
    }),
  ),
}).meta({ className: 'VendorDailyBillDetail' });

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
  status: Joi.string()
    .valid('CHECKING', 'MATCHED', 'MISMATCH', 'RESOLVED', 'REJECTED', 'REPLACED')
    .description(
      'RESOLVED = difference accepted · REJECTED = sent back · REPLACED = uploaded again · CHECKING = only on invoices from before daily bills',
    ),
  billIds: Joi.array().items(id),
  billNos: Joi.array().items(Joi.string()).description('the daily bills it covers'),
  soldUnits: Joi.number().integer().description('units on those bills'),
  soldPaise: paise.description('their total with GST'),
  mismatch: Joi.string().allow(null),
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
  bills: vdoc(
    'Daily bills',
    'What FarmX bought from you per day and FarmX GSTIN, ready the next morning. Make your tax invoice (or credit note) from it. `status=WAITING` = your invoice is awaited.',
    'vendor_finance.view',
    vendorBill,
    { paginated: true },
  ),
  bill: vdoc(
    'Daily bill',
    'With the lines for your invoice (HSN, units, value, GST), whom to make it out to and the tax split.',
    'vendor_finance.view',
    vendorBillDetail,
    { errors: [404] },
  ),
  summary: vdoc(
    'Settlement summary',
    '#79: settled, pending, in transit, reversals and deductions this month, GST that waits for your invoices, the payout account and a change of it, and the next payout.',
    'vendor_finance.view',
    vendorSummary,
    { errors: [] },
  ),
  runs: vdoc(
    'Payout runs',
    '#80: daily payout runs, newest first, with GST held and released, and TDS.',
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
    '#82: opening, sales, reversals, deductions, TDS, payouts and closing of an IST month; sales by product (top 20).',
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
    '#84: your invoice for one or several daily bills (of one kind and one FarmX GSTIN), the file uploaded first with `POST /v1/upload?purpose=vendor_document`. Checked at once: equal units and a total within the tolerance → MATCHED, and the GST part goes into your next payout; otherwise MISMATCH: only that GST waits. A corrected upload replaces the one that did not match. 409 `DUPLICATE_INVOICE`, `BILL_OPEN` (its day is not over), `BILL_SETTLED`.',
    'vendor_finance.manage',
    vendorInvoice,
    { status: 201, write: true, errors: [409, 422] },
  ),
  invoices: vdoc(
    'Tax invoices',
    '#85: your invoices with the check result and the daily bills each covers.',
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
  enter: doc(
    'Enter a vendor invoice',
    'For a vendor that sent its invoice for a daily bill by mail or on paper. Checked at once, like an upload by the vendor.',
    'settlements.manage',
    taxInvoice,
    { status: 201, money: true },
  ),
  list: doc(
    'Vendor tax invoices',
    'Invoices against the daily bills, newest first; `status=MISMATCH` = finance decides.',
    'settlements.view',
    taxInvoice,
    { paginated: true },
  ),
  get: doc(
    'Vendor tax invoice',
    'With the numbers of the daily bills it covers.',
    'settlements.view',
    taxInvoice,
  ),
  file: doc(
    'Vendor tax invoice file',
    'The uploaded file, streamed (no storage link).',
    'settlements.view',
    undefined,
    { errors: [404] },
  ),
  resolve: doc(
    'Decide on an invoice that does not match',
    '`accept: true` → RESOLVED: the difference is accepted, its bills are closed and their GST is paid (not by the person who entered the invoice: 403 `SAME_PERSON`). `accept: false` → REJECTED: it goes back to the vendor with the note, and the bills wait for a new invoice. Audited; the vendor is told.',
    'settlements.approve',
    taxInvoice,
    { money: true },
  ),
} satisfies Record<string, RouteDocs>;
