import type { RouteDocs } from '@farmx/common/server';

import type { Audience } from '../../middleware/guards.js';
import { AUTH_DRIVER, AUTH_GLOBAL, AUTH_STAFF, DRIVER_TAG, IDS, tagOf } from '../../docs/shared.js';

export const WALLET_AREA = 'Wallet';
export const STATEMENTS_AREA = 'Statements';

const summary = {
  statementId: IDS.document,
  statementNo: 'ES-261203-3C4D9C01',
  date: '2026-12-03',
  status: 'AWAITING_APPROVAL',
  calculating: false,
  payablePaise: 148_210,
  grossPaise: 149_710,
  tdsPaise: 1_500,
  trips: 2,
  stops: 14,
  paidKm: 86.4,
  kmReview: false,
  holdReason: null,
  payoutHoldReason: null,
  paidAt: null,
  utr: null,
};
const detail = {
  ...summary,
  driverId: IDS.driver,
  warehouseId: IDS.warehouse,
  driverType: 'PARTNER',
  km: { gps: 88.1, planned: 79.5, odometer: 97, paid: 86.4, review: false, reasons: [] },
  lines: [
    {
      type: 'BASE',
      label: 'TRP-2612-0042 trip',
      tripId: IDS.trip,
      rateCardId: IDS.checklist,
      qty: 1,
      ratePaise: 25_000,
      amountPaise: 25_000,
    },
    {
      type: 'KM',
      label: 'TRP-2612-0042 distance',
      tripId: IDS.trip,
      rateCardId: IDS.checklist,
      qty: 46.2,
      ratePaise: 1_400,
      amountPaise: 64_680,
    },
  ],
  adjustments: [],
  deductionsPaise: 0,
  adjustmentsPaise: 0,
  carryInPaise: 0,
  tdsBasePaise: 149_710,
  tds: { section: '194C', basis: 'ANNUAL', ratePct: 1, tdsPaise: 1_500, panVerified: true },
  carryForwardPaise: 0,
  payments: [
    {
      paymentId: IDS.checklist,
      attempt: 1,
      amountPaise: 148_210,
      utr: 'SBIN326120312345',
      method: 'BANK_TRANSFER',
      paidAt: '2026-12-04T00:00:00.000Z',
      paidBy: IDS.staff,
      note: null,
      returnStatus: null,
      returnedOn: null,
      returnReference: null,
      returnReason: null,
      reportedBy: null,
      reportedAt: null,
      decidedBy: null,
      decidedAt: null,
      decisionNote: null,
    },
  ],
};
/** One reported payment (the statement's payment row with its statement and driver). */
const returned = {
  paymentId: IDS.checklist,
  attempt: 1,
  amountPaise: 148_210,
  utr: 'SBIN326120312345',
  method: 'BANK_TRANSFER',
  paidAt: '2026-12-04T00:00:00.000Z',
  paidBy: IDS.staff,
  note: null,
  returnedOn: '2026-12-05',
  returnReference: 'SBINR52026120500012345',
  returnReason: 'Account closed; NEFT returned by the bank',
  reportedBy: IDS.staff,
  reportedAt: '2026-12-05T05:10:00.000Z',
  decidedBy: null,
  decidedAt: null,
  decisionNote: null,
  status: 'REQUESTED',
  statementId: IDS.document,
  statementNo: 'ES-261203-3C4D9C01',
  date: '2026-12-03',
  driverId: IDS.driver,
  warehouseId: IDS.warehouse,
};

const STATUSES =
  'DRAFT ("Calculating", rebuilt with late data) → AWAITING_APPROVAL (settled ≥ 6 h after the day\'s last shift, every stop resolved, asset returns confirmed or 24 h passed) ⇄ ON_HOLD (finance, or `NO_RATE_CARD` by the system) → APPROVED → PAYOUT_PROCESSING → PAID / PAYOUT_FAILED (retry); PAID → APPROVED when the bank sent the payment back; REJECTED.';

export const walletDocs: Record<'wallet' | 'chart' | 'transactions' | 'statement', RouteDocs> = {
  wallet: {
    tag: DRIVER_TAG(WALLET_AREA),
    summary: 'My wallet',
    description:
      "Balances in paise: available (approved, payout on the way), paid this month, awaiting approval, calculating (DRAFT estimates); today's statement, the 5 latest, the payout bank (last 4 digits) and why payouts wait. Paid daily after finance approval, usually the next working day.",
    auth: AUTH_DRIVER,
    rateLimit: '120 reads per user per minute',
    success: {
      status: 200,
      description: 'Wallet',
      example: {
        success: true,
        data: {
          balance: {
            availablePaise: 148_210,
            paidThisMonthPaise: 902_400,
            awaitingApprovalPaise: 0,
            calculatingPaise: 61_300,
          },
          today: { ...summary, status: 'DRAFT', calculating: true },
          recent: [summary],
          bank: { account: { last4: '9012', bankName: 'State Bank of India' }, payoutsHeld: null },
          payoutNote: 'Approved earnings are paid to your bank, usually the next working day.',
        },
      },
    },
    errors: [403],
  },
  chart: {
    tag: DRIVER_TAG(WALLET_AREA),
    summary: 'Earnings chart',
    description:
      'DAY = last 7 days, WEEK = last 8 weeks (Monday start), MONTH = last 6 months. Rejected statements are left out.',
    auth: AUTH_DRIVER,
    rateLimit: '120 reads per user per minute',
    success: {
      status: 200,
      description: 'Bars',
      example: {
        success: true,
        data: {
          period: 'DAY',
          totalPaise: 512_000,
          bars: [{ label: '2026-12-03', amountPaise: 148_210 }],
        },
      },
    },
    errors: [403],
  },
  transactions: {
    tag: DRIVER_TAG(WALLET_AREA),
    summary: 'My statements',
    description: `Newest first, optional status filter. ${STATUSES}`,
    auth: AUTH_DRIVER,
    rateLimit: '120 reads per user per minute',
    success: { status: 200, description: 'Page', example: { success: true, data: [summary] } },
    errors: [403],
  },
  statement: {
    tag: DRIVER_TAG(WALLET_AREA),
    summary: 'Payout breakdown',
    description:
      'Lines per trip (base, km, deliveries, attempts, node drops, lost shipper deductions), adjustments, carry-in from a negative day, the TDS line (section, rate, basis incl. the yearly catch-up), hold reason and km review.',
    auth: AUTH_DRIVER,
    rateLimit: '120 reads per user per minute',
    success: { status: 200, description: 'Statement', example: { success: true, data: detail } },
    errors: [403, 404],
  },
};

const RELEASE_AUTH = (aud: Audience) =>
  `${AUTH_STAFF(aud)} Permission \`logistics.payout_release\` at the driver's home warehouse${aud === 'admin' ? ' (GLOBAL)' : ' (pool drivers: GLOBAL only)'}.`;

export const statementsDocs = (
  aud: Audience,
): Record<'list' | 'detail' | 'payee' | 'markPaid' | 'paymentReturned', RouteDocs> => ({
  paymentReturned: {
    tag: tagOf(aud, STATEMENTS_AREA),
    summary: 'Report a returned payment',
    description:
      "The bank sent a payment made by hand back (closed account, wrong number): report the last payment of a PAID statement with the date, the bank's reference, a reason and a proof (photo or PDF of the bank message; upload with `purpose=bank_proof`). The statement stays PAID until **another person** confirms it in finance (`/v1/admin/logistics/payment-returns`). 409 `INVALID_STATE` / `RETURN_EXISTS` / `PAID_BY_RAZORPAYX` / `NOTHING_PAID`. Audited.",
    auth: RELEASE_AUTH(aud),
    rateLimit: '60 writes per user per minute',
    requestExample: {
      returnedOn: '2026-12-05',
      reference: 'SBINR52026120500012345',
      reason: 'Account closed; NEFT returned by the bank',
      proofReceipt: 'eyJrZXkiOiJ...sig',
    },
    success: {
      status: 200,
      description: 'Reported',
      example: { success: true, data: { ...returned, proofUrl: 'https://…' } },
    },
    errors: [403, 404, 409, 422],
  },
  payee: {
    tag: tagOf(aud, STATEMENTS_AREA),
    summary: 'Pay to (driver account)',
    description:
      "Manual payouts: the driver's ACTIVE bank account or UPI id **in full** (decrypted) for the person paying an APPROVED statement. Every read is audited. 409 `BANK_NOT_VERIFIED` / `BANK_CHANGE_PENDING` while the driver has no account to pay into.",
    auth: RELEASE_AUTH(aud),
    rateLimit: 'none',
    success: {
      status: 200,
      description: 'Payee',
      example: {
        success: true,
        data: {
          statementId: IDS.document,
          statementNo: 'ES-261203-3C4D9C01',
          date: '2026-12-03',
          payablePaise: 148_210,
          payee: {
            bankAccountId: IDS.checklist,
            accountType: 'BANK_ACCOUNT',
            accountName: 'Sanaka Ramesh',
            bankName: 'State Bank of India',
            branch: 'Tanuku',
            ifsc: 'SBIN0001234',
            accountNumber: '123456789012',
            vpa: null,
          },
        },
      },
    },
    errors: [403, 404, 409],
  },
  markPaid: {
    tag: tagOf(aud, STATEMENTS_AREA),
    summary: 'Mark paid (manual payout)',
    description:
      'After paying the driver from FarmX\'s bank (transfer or UPI), record it: APPROVED → PAID with the bank reference (UTR), method and date; the driver gets the "paid" push and sees the reference in the wallet. Four eyes: never by the person who approved or adjusted it (403 `SAME_PERSON`). Only into the driver\'s ACTIVE account (409 `BANK_NOT_VERIFIED` / `BANK_CHANGE_PENDING`); once (409 `INVALID_STATE`). After the bank sent a payment back it is paid again under a new reference (409 `REFERENCE_USED` for the old one). 409 `PAYOUT_MODE_AUTOMATIC` when payouts go through RazorpayX. Audited.',
    auth: RELEASE_AUTH(aud),
    rateLimit: '60 writes per user per minute',
    requestExample: {
      reference: 'SBIN326120312345',
      method: 'BANK_TRANSFER',
      paidOn: '2026-12-04',
      note: 'NEFT from FarmX current account',
    },
    success: {
      status: 200,
      description: 'Paid',
      example: { success: true, data: { ...detail, status: 'PAID', utr: 'SBIN326120312345' } },
    },
    errors: [403, 404, 409, 422],
  },
  list: {
    tag: tagOf(aud, STATEMENTS_AREA),
    summary: 'Driver statements',
    description: `Daily earning statements in a date range (\`from\` / \`to\` required, ≤ 93 days), newest first. ${STATUSES} Permission \`logistics.statements_view\`${aud === 'admin' ? ' (GLOBAL)' : ' (pool drivers: GLOBAL only)'}.`,
    auth: AUTH_STAFF(aud),
    rateLimit: 'none',
    success: {
      status: 200,
      description: 'Page',
      example: {
        success: true,
        data: [{ ...summary, driverId: IDS.driver, warehouseId: IDS.warehouse }],
      },
    },
    errors: [403, 422],
  },
  detail: {
    tag: tagOf(aud, STATEMENTS_AREA),
    summary: 'Statement detail',
    description:
      'Lines, km (GPS / planned / odometer cap), adjustments, TDS, approval and payout state.',
    auth: AUTH_STAFF(aud),
    rateLimit: 'none',
    success: { status: 200, description: 'Statement', example: { success: true, data: detail } },
    errors: [403, 404],
  },
});

const TAG = tagOf('admin', STATEMENTS_AREA);
const APPROVE_KEY = '`logistics.statements_approve` (GLOBAL)';
const write = (
  summaryText: string,
  description: string,
  requestExample?: object,
  errors: RouteDocs['errors'] = [403, 404, 409],
): RouteDocs => ({
  tag: TAG,
  summary: summaryText,
  description: `${description} Audited. ${APPROVE_KEY}.`,
  auth: AUTH_GLOBAL,
  rateLimit: '60 writes per user per minute',
  ...(requestExample === undefined ? {} : { requestExample }),
  success: { status: 200, description: 'Statement', example: { success: true, data: detail } },
  errors,
});

export const financeDocs: Record<
  | 'approve'
  | 'hold'
  | 'release'
  | 'reject'
  | 'adjust'
  | 'retry'
  | 'returns'
  | 'returnDetail'
  | 'returnApprove'
  | 'returnReject'
  | 'tdsExempt'
  | 'tdsReport',
  RouteDocs
> = {
  returns: {
    tag: TAG,
    summary: 'Returned driver payments',
    description:
      'Payments the bank sent back, newest report first: REQUESTED (waits for a decision) → RETURNED (the statement is paid again) or REJECTED (the driver did get it). `logistics.statements_view` (GLOBAL).',
    auth: AUTH_GLOBAL,
    rateLimit: 'none',
    success: { status: 200, description: 'Page', example: { success: true, data: [returned] } },
    errors: [403, 422],
  },
  returnDetail: {
    tag: TAG,
    summary: 'Returned payment with its proof',
    description:
      'The report and a 5-minute link to the proof. `logistics.statements_view` (GLOBAL).',
    auth: AUTH_GLOBAL,
    rateLimit: 'none',
    success: {
      status: 200,
      description: 'Returned payment',
      example: { success: true, data: { ...returned, proofUrl: 'https://…' } },
    },
    errors: [403, 404],
  },
  returnApprove: {
    ...write(
      'Confirm a returned payment',
      "The money is back in FarmX's account: the statement is APPROVED again and is paid under a new bank reference; the driver is told to check the account. Never by the person who reported it (403 `SAME_PERSON`, Super Admin included).",
      { note: 'Seen on the bank statement of 5 Dec' },
    ),
    success: {
      status: 200,
      description: 'Confirmed',
      example: { success: true, data: { ...returned, status: 'RETURNED', proofUrl: null } },
    },
  },
  returnReject: {
    ...write(
      'Refuse a returned payment',
      'The driver did get the money: the statement stays PAID. Never by the person who reported it (403 `SAME_PERSON`).',
      { reason: 'The credit is on the bank statement of the driver' },
      [403, 404, 409, 422],
    ),
    success: {
      status: 200,
      description: 'Refused',
      example: { success: true, data: { ...returned, status: 'REJECTED', proofUrl: null } },
    },
  },
  approve: {
    ...write(
      'Approve statements for payout',
      "Up to 100 AWAITING_APPROVAL statements in one transaction (409 `INVALID_STATE` lists the others). TDS becomes final here, under each driver's row lock (financial-year totals include statements approved earlier in the same batch). The approver must not have adjusted any of them (403 `SAME_PERSON`, Super Admin included). Payouts start right after (RazorpayX, to the verified bank).",
      { statementIds: [IDS.document] },
      [403, 404, 409, 422],
    ),
    success: {
      status: 200,
      description: 'Approved',
      example: { success: true, data: { approved: 1 } },
    },
  },
  hold: write(
    'Hold a statement',
    'AWAITING_APPROVAL → ON_HOLD with a reason (shown to the driver).',
    { reason: 'GPS gap on TRP-2612-0042; checking with the driver' },
  ),
  release: write(
    'Release a held statement',
    'ON_HOLD → AWAITING_APPROVAL (409 `SYSTEM_HOLD` for `NO_RATE_CARD`: add the card and the statement settles again on its own).',
  ),
  reject: write(
    'Reject a statement',
    'AWAITING_APPROVAL / ON_HOLD → REJECTED with a reason; nothing is paid.',
    { reason: 'Duplicate shift recorded by mistake' },
  ),
  adjust: write(
    'Add an adjustment',
    "Signed paise (± ₹50,000) with a reason, while AWAITING_APPROVAL / ON_HOLD; TDS and payable are recalculated. Late corrections after approval go to the driver's next statement automatically (e.g. lost shippers).",
    { amountPaise: 20_000, reason: 'Night delivery incentive (ops approval #44)' },
    [403, 404, 409, 422],
  ),
  retry: write(
    'Retry a failed payout',
    'PAYOUT_FAILED → APPROVED: a new payout attempt (new idempotency key) is sent.',
  ),
  tdsExempt: {
    tag: TAG,
    summary: 'Set the 194C(6) TDS exemption',
    description: `Transporter declaration accepted (TDS 0 %); needs a verified PAN (422 \`PAN_NOT_VERIFIED\`). Audited with a reason. ${APPROVE_KEY}.`,
    auth: AUTH_GLOBAL,
    rateLimit: '60 writes per user per minute',
    requestExample: {
      tdsExempt: true,
      reason: 'Form 194C(6) declaration received, owns ≤ 10 vehicles',
    },
    success: {
      status: 200,
      description: 'Set',
      example: {
        success: true,
        data: { driverId: IDS.driver, tdsExempt: true, panMasked: 'ABCPR****F' },
      },
    },
    errors: [403, 404, 422],
  },
  tdsReport: {
    tag: TAG,
    summary: 'TDS report (CSV)',
    description:
      'TDS deducted on approved statements of a month (statement, driver, PAN masked, section, basis, rate, base and TDS in rupees) for the quarterly 26Q return; EMPLOYEE rows (TDS off) serve the payroll incentive report. `logistics.statements_view` (GLOBAL).',
    auth: AUTH_GLOBAL,
    rateLimit: 'none',
    success: {
      status: 200,
      description: 'text/csv',
      example:
        'statementNo,date,driverId,driverName,driverType,panMasked,section,basis,ratePct,tdsBaseRupees,tdsRupees,status\n',
    },
    errors: [403, 422],
  },
};
