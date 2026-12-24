import { ymd } from '../../middleware/http.js';
import type { AdjustmentRow, PaymentRow, StatementRow } from './statements.repository.js';
import type { Line } from './statements.rules.js';

/** The app shows "Calculating" while a statement is DRAFT (amounts are estimates). */
export const summaryView = (s: StatementRow) => ({
  statementId: s.id,
  statementNo: s.statementNo,
  date: ymd(s.date),
  status: s.status,
  calculating: s.status === 'DRAFT',
  payablePaise: s.payablePaise,
  grossPaise: s.grossPaise,
  tdsPaise: s.tdsPaise,
  trips: s.tripIds.length,
  stops: s.stops,
  paidKm: Number(s.paidKm),
  kmReview: s.kmReview,
  holdReason: s.holdReason,
  payoutHoldReason: s.payoutHoldReason,
  paidAt: s.paidAt?.toISOString() ?? null,
  utr: s.utr,
  payoutMethod: s.payoutMethod,
});

const adjustmentView = (a: AdjustmentRow) => ({
  adjustmentId: a.id,
  kind: a.kind,
  amountPaise: a.amountPaise,
  reason: a.reason,
  createdBy: a.createdBy,
  refId: a.refId,
  createdAt: a.createdAt.toISOString(),
});

/** One payment and, when the bank sent it back, how that was reported and decided. */
export const paymentView = (p: PaymentRow) => ({
  paymentId: p.id,
  attempt: p.attempt,
  amountPaise: p.amountPaise,
  utr: p.utr,
  method: p.method,
  paidAt: p.paidAt.toISOString(),
  paidBy: p.paidBy,
  note: p.note,
  returnStatus: p.returnStatus,
  returnedOn: ymd(p.returnedOn),
  returnReference: p.returnReference,
  returnReason: p.returnReason,
  reportedBy: p.returnBy,
  reportedAt: p.returnAt?.toISOString() ?? null,
  decidedBy: p.decidedBy,
  decidedAt: p.decidedAt?.toISOString() ?? null,
  decisionNote: p.decisionNote,
});

/** Payout breakdown: earning lines, deductions, adjustments, carry-in, the TDS line, payments. */
export const detailView = (
  s: StatementRow,
  adjustments: readonly AdjustmentRow[],
  payments: readonly PaymentRow[],
) => ({
  ...summaryView(s),
  driverId: s.driverId,
  warehouseId: s.warehouseId,
  driverType: s.driverType,
  shiftIds: s.shiftIds,
  tripIds: s.tripIds,
  failedStops: s.failedStops,
  drops: s.drops,
  km: {
    gps: Number(s.gpsKm),
    planned: Number(s.plannedKm),
    odometer: s.odometerKm,
    paid: Number(s.paidKm),
    review: s.kmReview,
    reasons: s.kmReviewReasons,
  },
  lines: s.lines as unknown as Line[],
  adjustments: adjustments.map(adjustmentView),
  deductionsPaise: s.deductionsPaise,
  adjustmentsPaise: s.adjustmentsPaise,
  carryInPaise: s.carryInPaise,
  tdsBasePaise: s.tdsBasePaise,
  tds: s.tdsRule,
  carryForwardPaise: s.carryForwardPaise,
  assetsUnconfirmed: s.assetsUnconfirmed,
  settleAfter: s.settleAfter?.toISOString() ?? null,
  settledAt: s.settledAt?.toISOString() ?? null,
  rebuildCount: s.rebuildCount,
  heldBy: s.heldBy,
  approvedBy: s.approvedBy,
  approvedAt: s.approvedAt?.toISOString() ?? null,
  rejectedBy: s.rejectedBy,
  rejectReason: s.rejectReason,
  payoutAttempt: s.payoutAttempt,
  payoutId: s.payoutId,
  payoutError: s.payoutError,
  releasedBy: s.releasedBy,
  payoutNote: s.payoutNote,
  payeeBankAccountId: s.payeeBankAccountId,
  payments: payments.map(paymentView),
  version: s.version,
});
