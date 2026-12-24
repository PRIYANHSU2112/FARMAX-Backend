import Joi from 'joi';

import { IF_VERSION, wmsDoc } from '../../docs/shared.js';

export const QUARANTINE_AREA = 'Quarantine, expiry & returns to vendor';

const any = Joi.object().unknown(true);
const VERSIONED = `${IF_VERSION} 409 INVALID_STATE outside the allowed statuses.`;
const hold = Joi.object({
  id: Joi.string(),
  holdNo: Joi.string().example('QH-2612-0003'),
  warehouseId: Joi.string(),
  variantId: Joi.string(),
  batchId: Joi.string(),
  binId: Joi.string().allow(null),
  qty: Joi.number().integer(),
  reasonCode: Joi.string().example('DAMAGE'),
  source: Joi.string().example('MANUAL'),
  sourceRef: Joi.string().allow(null),
  notes: Joi.string(),
  status: Joi.string().valid('ACTIVE', 'UNDER_INVESTIGATION', 'DISPOSITION_PENDING', 'CLOSED', 'CANCELLED'),
  statusLabel: Joi.string(),
  investigationId: Joi.string().allow(null),
  dispositionType: Joi.string().valid('RELEASE', 'RTV', 'DISPOSAL').allow(null),
  dispositionId: Joi.string().allow(null).description('Open write-off / return carrying the disposition'),
  outcome: Joi.string().valid('RELEASED', 'RTV', 'DISPOSED', 'CANCELLED').allow(null),
  exceptionId: Joi.string().allow(null),
  createdBy: Joi.string(),
  createdAt: Joi.string(),
  closedAt: Joi.string().allow(null),
  closeReason: Joi.string().allow(null),
  version: Joi.number().integer(),
  product: Joi.object({ sku: Joi.string(), name: Joi.string().allow(null) }).allow(null).description('D-78 (list)'),
  batchNo: Joi.string().allow(null),
  expiryDate: Joi.string().allow(null),
}).meta({ className: 'QualityHold' });

const investigation = Joi.object({
  id: Joi.string(),
  qiNo: Joi.string().example('QI-2612-0001'),
  warehouseId: Joi.string(),
  source: Joi.string().valid('HOLD', 'EXCURSION', 'RETURN', 'COA'),
  sourceId: Joi.string(),
  batchId: Joi.string().allow(null),
  status: Joi.string().valid('OPEN', 'SUBMITTED', 'DECIDED', 'CANCELLED'),
  statusLabel: Joi.string(),
  checklist: Joi.array().items(any),
  findings: Joi.string().allow(null),
  rootCause: Joi.string().allow(null),
  evidenceKeys: Joi.array().items(Joi.string()),
  decision: Joi.string().valid('RELEASE', 'RTV', 'DISPOSAL').allow(null),
  decisionNote: Joi.string().allow(null),
  openedBy: Joi.string(),
  openedAt: Joi.string(),
  submittedBy: Joi.string().allow(null),
  submittedAt: Joi.string().allow(null),
  decidedBy: Joi.string().allow(null),
  decidedAt: Joi.string().allow(null),
  cancelReason: Joi.string().allow(null),
  version: Joi.number().integer(),
}).meta({ className: 'Investigation' });

const expiryRow = Joi.object({
  positionId: Joi.string(),
  warehouseId: Joi.string(),
  product: any,
  batch: any,
  binId: Joi.string().allow(null),
  ownerType: Joi.string().valid('SOR', 'FARMX', 'JIT'),
  vendorId: Joi.string().allow(null),
  expiryDate: Joi.string().example('2027-01-15'),
  daysToExpiry: Joi.number().integer(),
  ladder: Joi.object({ tier: Joi.string(), label: Joi.string() }),
  available: Joi.number().integer(),
  qcHold: Joi.number().integer(),
  reserved: Joi.number().integer(),
  quarantined: Joi.number().integer(),
  damaged: Joi.number().integer(),
  expired: Joi.number().integer(),
  onHand: Joi.number().integer(),
  rtvEligible: Joi.boolean().description('Vendor-owned (SOR / JIT) with a known vendor'),
}).meta({ className: 'ExpiryPosition' });

const writeOff = Joi.object({
  id: Joi.string(),
  woNo: Joi.string().example('WO-2612-0002'),
  warehouseId: Joi.string(),
  variantId: Joi.string(),
  batchId: Joi.string(),
  source: Joi.string().valid('HOLD', 'EXPIRY', 'DAMAGE'),
  sourceId: Joi.string().allow(null),
  reasonCode: Joi.string().valid('EXPIRY', 'AGEING', 'VENDOR_CAUSED', 'DAMAGE', 'LOSS'),
  reason: Joi.string(),
  qty: Joi.number().integer(),
  valuePaise: Joi.number().integer(),
  vendorBornePaise: Joi.number().integer(),
  farmxBornePaise: Joi.number().integer(),
  manualCost: Joi.boolean(),
  status: Joi.string().valid('DRAFT', 'PENDING_QA', 'PENDING_FINANCE', 'APPROVED', 'POSTED', 'REJECTED', 'CANCELLED'),
  statusLabel: Joi.string(),
  approvalTier: Joi.number().integer().allow(null),
  requiredPermission: Joi.string().allow(null),
  lines: Joi.array().items(any).description('Per position: owner, unit cost (PO price / manual), value, borneBy FARMX | VENDOR'),
  version: Joi.number().integer(),
})
  .unknown(true)
  .meta({ className: 'WriteOff' });

const vendorReturn = Joi.object({
  id: Joi.string(),
  rtvNo: Joi.string().example('RTV-2612-0001'),
  warehouseId: Joi.string(),
  vendorId: Joi.string(),
  source: Joi.string().valid('HOLD', 'EXPIRY', 'DAMAGE', 'SOR_AGEING', 'RETURN'),
  sourceId: Joi.string().allow(null),
  reason: Joi.string(),
  status: Joi.string().valid('DRAFT', 'APPROVED', 'DISPATCHED', 'CLOSED', 'CANCELLED'),
  statusLabel: Joi.string(),
  qty: Joi.number().integer(),
  valuePaise: Joi.number().integer(),
  ewayRequired: Joi.boolean(),
  ewayNo: Joi.string().allow(null),
  debitNoteId: Joi.string().allow(null).description('FarmX-owned lines only (D-84)'),
  challanNo: Joi.string().allow(null).example('RDC-2627-0001').description('Delivery challan of the vendor-owned lines, issued at approval (D-84)'),
  challanAt: Joi.string().allow(null),
  vendorRef: Joi.string().allow(null),
  lines: Joi.array().items(any),
  version: Joi.number().integer(),
})
  .unknown(true)
  .meta({ className: 'VendorReturn' });

const kpis = Joi.object({
  holds: Joi.object({ open: Joi.number().integer(), units: Joi.number().integer(), byReason: Joi.array().items(any) }),
  investigationsOpen: Joi.number().integer(),
  releasePending: Joi.number().integer().description('Holds decided RELEASE, waiting for Super Admin'),
  nearExpiry: Joi.object({ '0-30': Joi.number().integer(), '31-60': Joi.number().integer(), '61-90': Joi.number().integer() }).description(
    'Available units per bucket (days to expiry, non-overlapping)',
  ),
  expired: Joi.object({ units: Joi.number().integer(), batches: Joi.number().integer() }),
  recallActive: Joi.number().integer().description('Recalled batches still in stock'),
  rtvPending: Joi.number().integer(),
  disposalPending: Joi.number().integer(),
}).meta({ className: 'QuarantineKpis' });

/** D-77 W14 quarantine, expiry, write-offs, returns to vendor. */
export const quarantineDocs = (aud: 'panel' | 'admin') => {
  const d = (s: string, p: string, o: Parameters<typeof wmsDoc>[4] = {}) => wmsDoc(aud, QUARANTINE_AREA, s, p, o);
  const wo = (s: string, p: string, description: string) => d(s, p, { data: writeOff, errors: [404, 409, 422], description });
  const rtv = (s: string, p: string, description: string) => d(s, p, { data: vendorReturn, errors: [404, 409, 422], description });
  return {
    kpis: d('W14.01 Quarantine dashboard KPIs', 'quality.view', { data: kpis }),
    holds: d('W14.01 Quality holds', 'quality.view', {
      paginated: true,
      data: Joi.array().items(hold),
      description: 'status OPEN = active, under investigation or disposition pending. Newest first.',
    }),
    hold: d('W14.02 Quality hold detail', 'quality.view', {
      data: any,
      errors: [404],
      description: 'Positions held, batch quality state, investigation and the audit trail.',
    }),
    holdCreate: d('W14.03 Place a quality hold', 'quality.hold_create', {
      status: 201,
      data: any,
      errors: [404, 409, 422],
      description: 'AVAILABLE units of one batch (optionally one bin) → QUARANTINED; QH- number. 409 INSUFFICIENT_STOCK.',
    }),
    holdEscalate: d('W14.02 Escalate a hold to QA', 'quality.hold_create', {
      data: any,
      errors: [404, 409, 422],
      description: 'Raises one HIGH QUALITY exception (W15, linked to the hold; deduped) so its SLA clock and escalation apply.',
    }),
    holdInvestigation: d('W14.02 Start the investigation of a hold', 'quality.hold_create', {
      status: 201,
      data: any,
      errors: [404, 409],
      description: 'ACTIVE → UNDER_INVESTIGATION with a new QI-. 409 INVESTIGATION_EXISTS.',
    }),
    holdCancel: d('Cancel a hold raised in error', 'inventory.quarantine_release (GLOBAL)', {
      data: any,
      errors: [404, 409, 422],
      description: `ACTIVE only: stock back to AVAILABLE in the same positions. Super Admin. ${VERSIONED}`,
    }),
    holdDisposition: d('W14.08 Release / return / dispose a hold', 'RELEASE: inventory.quarantine_release (GLOBAL) · RTV / DISPOSAL: quality.hold_create', {
      data: any,
      errors: [404, 409, 422],
      description: `DISPOSITION_PENDING only, \`type\` = the investigation decision (409 DISPOSITION_MISMATCH). RELEASE: Super Admin, batch not blocked by quality-service (409 BATCH_BLOCKED) → QUARANTINED → AVAILABLE, hold CLOSED. RTV / DISPOSAL: opens the return (RTV-) or write-off (WO-) that closes the hold when dispatched / posted (409 DISPOSITION_OPEN while one is open). ${VERSIONED}`,
    }),
    investigations: d('W14.07 Investigations', 'quality.view', { paginated: true, data: Joi.array().items(investigation) }),
    investigation: d('W14.07 Investigation detail (= W10.07)', 'quality.view', { data: any, errors: [404] }),
    investigationPatch: d('W14.07 Update an investigation', 'quality.hold_create', {
      data: any,
      errors: [404, 409, 422],
      description: `OPEN only: checklist, findings, root cause, evidence (≤ 12 files). ${VERSIONED}`,
    }),
    investigationSubmit: d('Submit an investigation', 'quality.hold_create', {
      data: any,
      errors: [404, 409, 422],
      description: `OPEN → SUBMITTED; findings required (422 FINDINGS_REQUIRED). ${VERSIONED}`,
    }),
    investigationDecide: d('W14.07 QA decision', 'quality.deviation_close (GLOBAL)', {
      data: any,
      errors: [404, 409, 422],
      description: `SUBMITTED → DECIDED: RELEASE / RTV / DISPOSAL; its hold → DISPOSITION_PENDING. The opener / submitter may decide. ${VERSIONED}`,
    }),
    investigationCancel: d('Cancel an investigation', 'quality.hold_create', {
      data: any,
      errors: [404, 409, 422],
      description: `OPEN / SUBMITTED → CANCELLED; the hold is ACTIVE again. ${VERSIONED}`,
    }),
    expiry: d('W14.04 / W14.05 Near-expiry and expired stock', 'quality.view', {
      paginated: true,
      data: Joi.array().items(expiryRow),
      description: 'Positions per bucket 0-30 / 31-60 / 61-90 days (inclusive, non-overlapping) or expired, soonest first, with the action ladder.',
    }),
    dispositionCreate: d('W14.05 Return or dispose expired / damaged stock', 'DISPOSAL: quality.hold_create · RTV: receiving.debit_note_manage', {
      status: 201,
      data: any,
      errors: [404, 409, 422],
      description:
        'Free EXPIRED / DAMAGED units of a batch (minus open write-offs / returns; 409 INSUFFICIENT_STOCK) → a write-off draft (reasonCode decides who pays; 422 COST_REQUIRED without a purchase price or unitCostPaise) or a return-to-vendor draft (409 VENDOR_UNKNOWN / MIXED_VENDORS).',
    }),
    writeOffs: d('W14.09 Write-offs', 'quality.view', { paginated: true, data: Joi.array().items(writeOff) }),
    writeOff: d('W14.09 Write-off detail', 'quality.view', { data: writeOff, errors: [404] }),
    writeOffSubmit: wo('Submit a write-off', 'quality.hold_create', `DRAFT → PENDING_QA; fixes the WRITE_OFF approval tier (units, ₹). ${VERSIONED}`),
    writeOffQa: wo('QA approval of a write-off', 'quality.deviation_close (GLOBAL)', `PENDING_QA → PENDING_FINANCE (the maker may approve). ${VERSIONED}`),
    writeOffFinance: wo(
      'Finance approval of a write-off',
      'WRITE_OFF tier (GLOBAL)',
      `PENDING_FINANCE → APPROVED (the maker or the QA approver may approve). ${VERSIONED}`,
    ),
    writeOffReject: wo('Reject a write-off', 'quality.deviation_close / WRITE_OFF tier (GLOBAL)', `PENDING_QA / PENDING_FINANCE → REJECTED; a hold disposition is free again. ${VERSIONED}`),
    writeOffCancel: wo('Cancel a draft write-off', 'quality.hold_create', `DRAFT → CANCELLED. ${VERSIONED}`),
    writeOffCertificate: wo(
      'Destruction certificate → post the write-off',
      'quality.hold_create',
      `APPROVED → POSTED: stock → WRITTEN_OFF, the hold closes, the vendor is paid for its units that FarmX lost (LOSS title event). Vendor-borne lines have no money side: those goods are simply never paid for (D-84). ${VERSIONED}`,
    ),
    vendorReturns: d('W14.10 Returns to vendor', 'quality.view', { paginated: true, data: Joi.array().items(vendorReturn) }),
    vendorReturn: d('W14.10 Return-to-vendor detail', 'quality.view', { data: vendorReturn, errors: [404] }),
    vendorReturnApprove: rtv(
      'Approve a return to vendor',
      'receiving.debit_note_approve (GLOBAL)',
      `DRAFT → APPROVED with the papers: a delivery challan (RDC-, per financial year) for goods the vendor owns, a debit-note draft at cost (DN-) for FarmX-owned ones. The maker may approve unless the DEBIT_NOTE approval tier (units / ₹ value) is 2 or higher (then 403 SOD_VIOLATION; Super Admin exempt). ${VERSIONED}`,
    ),
    vendorReturnDispatch: rtv(
      'Dispatch a return to vendor',
      'receiving.debit_note_manage',
      `APPROVED → DISPATCHED: stock leaves (VENDOR_RETURN). 422 EWAY_REQUIRED above the e-way threshold without a number. ${VERSIONED}`,
    ),
    vendorReturnClose: rtv('Close a return to vendor', 'receiving.debit_note_manage', `DISPATCHED → CLOSED with the vendor acknowledgement / credit reference. ${VERSIONED}`),
    vendorReturnCancel: rtv(
      'Cancel a return to vendor',
      'receiving.debit_note_manage',
      `DRAFT / APPROVED → CANCELLED (cancel its debit note first, 409 DEBIT_NOTE_OPEN). ${VERSIONED}`,
    ),
    vendorReturnPdf: d('Return-to-vendor PDF', 'quality.view', { errors: [404], description: 'application/pdf. The delivery challan once it has a number.' }),
  };
};
