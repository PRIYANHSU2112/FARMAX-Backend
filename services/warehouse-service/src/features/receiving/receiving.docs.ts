import Joi from 'joi';

import { IF_VERSION, wmsDoc } from '../../docs/shared.js';
import type { Audience } from '../../middleware/guards.js';

export const RECEIVING_AREA = 'Receiving & GRN';
export const CLAIMS_AREA = 'Variances & debit notes';

const id = Joi.string().example('01940000-0000-7000-8000-000000000001');
const vendor = Joi.object({ id, name: Joi.string().allow(null).example('Venky Feeds') }).allow(
  null,
);

const row = Joi.object({
  id,
  rcvNo: Joi.string().example('RCV-2612-0007'),
  warehouseId: id,
  gateEntryId: id.allow(null),
  gateEntryNo: Joi.string().allow(null).example('GE-2612-0031'),
  vehicleRegNo: Joi.string().allow(null).example('AP39TB4521'),
  vendor,
  poNo: Joi.string().allow(null).example('PO-2612-0012'),
  asnNo: Joi.string().allow(null),
  mode: Joi.string().valid('STANDARD', 'BLIND'),
  lineCount: Joi.number().integer().example(3),
  expectedUnits: Joi.number().integer().example(240),
  countedUnits: Joi.number().integer().example(236),
  damagedUnits: Joi.number().integer().example(4),
  varianceCount: Joi.number().integer().example(1),
  status: Joi.string().example('RECEIVED'),
  statusLabel: Joi.string().example('CN confirmed · awaiting QC'),
  stage: Joi.string().example('INSPECTION'),
  queueStage: Joi.string()
    .valid('YET_TO_RECEIVE', 'IN_PROGRESS', 'PENDING_QC', 'QC_PASSED', 'QC_HOLD')
    .allow(null),
  qcStatus: Joi.string().valid('PENDING', 'PASSED', 'PARTIAL', 'FAILED').allow(null),
  grnStatus: Joi.string().valid('READY', 'PENDING_APPROVAL', 'BLOCKED', 'GENERATED').allow(null),
  grnNo: Joi.string().allow(null).example('GRN-2612-0009'),
  dockCode: Joi.string().allow(null).example('D-02'),
  receivedQty: Joi.number().integer().example(236),
  scheduledAt: Joi.string().allow(null),
  createdAt: Joi.string(),
  ageMins: Joi.number().integer().example(42),
}).meta({ className: 'WmsReceivingRow' });

const line = Joi.object({
  lineNo: Joi.number().integer(),
  restockRequestId: id.allow(null),
  poNo: Joi.string().allow(null),
  poMatch: Joi.boolean(),
  variantId: id,
  sku: Joi.string().allow(null),
  name: Joi.string().allow(null),
  packLabel: Joi.string().allow(null),
  batchNo: Joi.string().allow(null),
  mfgDate: Joi.string().allow(null),
  expiryDate: Joi.string().allow(null),
  expectedQty: Joi.number()
    .integer()
    .allow(null)
    .description('null while a blind count is not submitted'),
  countedQty: Joi.number().integer(),
  damagedQty: Joi.number().integer(),
  acceptedQty: Joi.number().integer(),
  ownerType: Joi.string().allow(null),
  mediaIds: Joi.array().items(id),
  remarks: Joi.string().allow(null),
  scanStatus: Joi.string().valid('SCANNED', 'PENDING'),
  tempC: Joi.number().allow(null).example(4.5),
  receipt: Joi.object({ receiptId: id, lineNo: Joi.number().integer() }).allow(null),
}).meta({ className: 'WmsReceivingLine' });

const detail = Joi.object({
  id,
  rcvNo: Joi.string(),
  status: Joi.string(),
  statusLabel: Joi.string(),
  step: Joi.string(),
  steps: Joi.array().items(Joi.string()),
  mode: Joi.string(),
  gateEntry: Joi.object().allow(null),
  vendor,
  poNo: Joi.string().allow(null),
  challan: Joi.object({
    no: Joi.string().allow(null),
    date: Joi.string().allow(null),
    mediaId: id.allow(null),
  }),
  staging: Joi.object(),
  inspection: Joi.object().allow(null),
  queueStage: Joi.string().allow(null),
  qcStatus: Joi.string().allow(null),
  documents: Joi.array().items(Joi.object()),
  dock: Joi.object(),
  driver: Joi.object().allow(null),
  grn: Joi.object({
    status: Joi.string().valid('READY', 'PENDING_APPROVAL', 'BLOCKED', 'GENERATED').allow(null),
    no: Joi.string().allow(null),
    nos: Joi.array().items(Joi.string()),
    postedAt: Joi.string().allow(null),
    postedBy: Joi.object().allow(null),
    approval: Joi.object().allow(null),
  }),
  cns: Joi.array().items(
    Joi.object({
      receiptId: id,
      cnNo: Joi.string(),
      grnNo: Joi.string().allow(null),
      voided: Joi.boolean(),
    }),
  ),
  lines: Joi.array().items(line),
  variances: Joi.object({
    open: Joi.number(),
    pendingApproval: Joi.number(),
    items: Joi.array().items(Joi.object()),
  }),
  version: Joi.number().integer(),
}).meta({ className: 'WmsReceivingDetail' });

const variance = Joi.object({
  id,
  varNo: Joi.string().example('VAR-2612-0004'),
  receivingId: id,
  type: Joi.string().valid('SHORT', 'EXCESS', 'DAMAGED', 'UNPLANNED', 'QUALITY'),
  typeLabel: Joi.string(),
  qty: Joi.number().integer(),
  value: Joi.string().example('1250.00'),
  status: Joi.string().valid('OPEN', 'PENDING_APPROVAL', 'APPROVED', 'RESOLVED', 'CANCELLED'),
  approvalTier: Joi.number().integer().allow(null),
  requiredPermission: Joi.string().allow(null),
  rejectionNote: Joi.string().allow(null),
  resolution: Joi.string().allow(null),
  debitNoteId: id.allow(null),
  version: Joi.number().integer(),
}).meta({ className: 'WmsReceivingVariance' });

const dn = Joi.object({
  id,
  dnNo: Joi.string().example('DN-2612-0002'),
  vendor,
  status: Joi.string().valid('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'CANCELLED'),
  subtotal: Joi.string().example('5000.00'),
  taxTotal: Joi.string().example('900.00'),
  total: Joi.string().example('5900.00'),
  lines: Joi.array().items(Joi.object()),
  ledgerPosting: Joi.string().valid('FUTURE'),
}).meta({ className: 'WmsDebitNote' });

const disposal = Joi.object({
  id,
  dspNo: Joi.string().example('DSP-2612-0001'),
  receivingId: id,
  status: Joi.string().valid('PENDING', 'APPROVED', 'REJECTED'),
  action: Joi.string().valid('WRITE_OFF'),
  totalQty: Joi.number().integer(),
  requiredPermission: Joi.string().allow(null),
}).meta({ className: 'WmsReceivingDisposal' });

const FLOW =
  'D-74 W6 (decision 1): CN at unload puts stock in custody (accepted → QC_HOLD, pending GRN; damaged → QUARANTINED, rejected unposted); the GRN after inspection, documents and variance approval posts accounting stock. Release before the GRN → 409 GRN_PENDING.';
const MATRIX =
  'Admin only, tiered by the approval matrix (`/admin/wms/approval-rules`); the approver holds the tier permission GLOBALLY (403 TIER_PERMISSION) and, from tier 2 up, is not the maker (403 SAME_PERSON; Super Admin exempt).';

export const receivingDocs = (aud: Audience) => {
  const d = (area: string, summary: string, perm: string, o: Parameters<typeof wmsDoc>[4] = {}) =>
    wmsDoc(aud, area, summary, perm, o);
  const A = RECEIVING_AREA;
  const C = CLAIMS_AREA;
  return {
    list: d(A, 'Receiving queue (tabs pending / received / variances)', 'inventory.view', {
      data: Joi.array().items(row),
      paginated: true,
      description: `${FLOW} \`q\` matches RCV, CN, GRN, PO, QC, vehicle or vendor. The received tab needs \`from\`+\`to\` (≤ 92 days). D-78: \`stage\` (queue tab) or \`grnStatus\` (GRN queue tab; GENERATED needs from+to; READY / BLOCKED look at the 500 newest inspected receivings), \`scheduledDate\`, \`categoryId\`; \`page\` instead of \`cursor\` returns \`meta.total\`.`,
    }),
    counts: d(A, 'Receiving tab badges', 'inventory.view', {
      data: Joi.object({
        pending: Joi.number(),
        received: Joi.number(),
        variances: Joi.number(),
        stages: Joi.object({
          YET_TO_RECEIVE: Joi.number(),
          IN_PROGRESS: Joi.number(),
          PENDING_QC: Joi.number(),
          QC_PASSED: Joi.number(),
          QC_HOLD: Joi.number(),
        }),
        grn: Joi.object({
          ready: Joi.number(),
          blocked: Joi.number(),
          pendingApproval: Joi.number(),
          generated: Joi.number(),
        }),
      }),
    }),
    export: d(A, 'Receiving export (CSV)', 'inventory.view', {
      description: 'Streams the tab by cursor (≤ 50k rows). from + to required.',
    }),
    start: d(A, 'Start a receiving without a gate entry', 'inventory.receive', {
      status: 201,
      data: detail,
      description:
        'Normally the gate handover creates the receiving (same RCV number). A manual start prefills open PO quantities.',
      requestExample: {
        warehouseId: '01940000-0000-7000-8000-0000000000aa',
        restockRequestId: null,
        mode: 'STANDARD',
      },
    }),
    quick: d(A, 'Create GRN form: receiving + challan + count in one call', 'inventory.receive', {
      status: 201,
      data: detail,
      errors: [404, 409, 422],
      description:
        'D-78: for a delivery that did not pass the gate flow. Makes the receiving (RCV-), stores the challan and dock, and saves the count (status REVIEW). Confirm, inspection and the GRN follow as usual. A line without `lineNo` fills the open PO line of the same product. Idempotency-Key replays the stored answer for 24 h; when a step fails the receiving is cancelled.',
      requestExample: {
        warehouseId: '01940000-0000-7000-8000-0000000000aa',
        restockRequestId: '01940000-0000-7000-8000-0000000000bb',
        challanNo: 'DC-1182',
        challanDate: '2026-12-11',
        dockCode: 'D-02',
        lines: [
          {
            variantId: '01940000-0000-7000-8000-000000000001',
            batchNo: 'LF-2612',
            expiryDate: '2027-11-30',
            countedQty: 240,
            damagedQty: 0,
          },
        ],
      },
    }),
    detail: d(A, 'Receiving detail (stepper, lines, CNs, variances)', 'inventory.view', {
      data: detail,
    }),
    challan: d(A, 'Capture the delivery challan', 'inventory.receive', {
      data: detail,
      errors: [404, 409, 422],
    }),
    staging: d(A, 'Set dock / staging area', 'inventory.receive', {
      data: detail,
      errors: [404, 409, 422],
    }),
    lines: d(A, 'Save the standard count (verify + variance + photos)', 'inventory.receive', {
      data: detail,
      errors: [404, 409, 422],
      description: `Server computes SHORT / EXCESS / DAMAGED / UNPLANNED variances (VAR-) per line. Lines carry their PO (\`restockRequestId\`). ${IF_VERSION}`,
    }),
    blind: d(A, 'Blind count: scans so far (expected hidden)', 'inventory.view', {
      data: Joi.object(),
    }),
    blindScan: d(A, 'Blind count scan', 'inventory.receive', {
      data: Joi.object({
        scanId: id,
        duplicate: Joi.boolean(),
        resolved: Joi.boolean(),
        variantId: id.allow(null),
        batchNo: Joi.string().allow(null),
      }),
      errors: [404, 409, 422],
      description:
        'Codes: GS1 (01)GTIN(10)batch(17)expiry, vendor barcode / GTIN, SKU. The same scanId twice counts once.',
    }),
    voidScan: d(A, 'Void a blind scan', 'inventory.receive', {
      data: Joi.object(),
      errors: [404, 409],
    }),
    blindSubmit: d(A, 'Submit the blind count', 'inventory.receive', {
      data: detail,
      errors: [404, 409],
    }),
    summary: d(A, 'Receiving summary before the CN', 'inventory.view', { data: Joi.object() }),
    threeWayMatch: d(A, 'D-79 #223 Three-way match: PO vs receipt vs proforma', 'inventory.view', {
      data: Joi.object(),
      errors: [404, 409],
      description:
        'Per SKU of this receipt: PO qty + rate, GRN qty (counted − damaged; null until the GRN is posted), invoiced qty from the vendor dispatch of this ASN, variance (₹) and state WAITING · MATCHED · WITHIN_TOLERANCE · VARIANCE (tolerance from vendor-service); `amounts` compares the proforma total with the expected value. `invoice: NOT_AVAILABLE` while vendor-service is down. 409 NOT_A_PO_RECEIPT for a receipt without a vendor PO.',
    }),
    confirm: d(A, 'Confirm: one CN per PO (Idempotency-Key)', 'inventory.receive', {
      data: Joi.object({
        receivingId: id,
        rcvNo: Joi.string(),
        cns: Joi.array().items(
          Joi.object({
            cnNo: Joi.string(),
            receiptId: id,
            poNo: Joi.string().allow(null),
            accepted: Joi.number(),
            damaged: Joi.number(),
            finalForGate: Joi.boolean(),
          }),
        ),
        quarantineBin: Joi.object().allow(null),
        next: Joi.string(),
      }),
      errors: [404, 409, 422],
      description: `${FLOW} Unplanned lines get their own CN; the last CN is \`finalForGate\` (unloads the truck).`,
    }),
    void: d(A, 'Void / cancel a receiving', 'inventory.receive', {
      data: detail,
      errors: [404, 409, 422],
      description:
        'Before the CN: cancel. After the CN (needs receiving.grn): only if nothing moved — every CN is voided with RECEIPT_VOID; else 409 STOCK_ALREADY_MOVED. Never deleted.',
    }),
    inspection: d(A, 'Inspection screen (CN lines, sample size, checks)', 'inventory.view', {
      data: Joi.object(),
    }),
    saveChecks: d(A, 'Save inspection checks', 'receiving.inspect', {
      data: Joi.object(),
      errors: [404, 409, 422],
    }),
    decide: d(A, 'Inspection decision per CN line (QC-)', 'receiving.inspect', {
      data: Joi.object(),
      errors: [404, 409, 422],
      description:
        'Body must cover every CN line waiting for inspection; acceptedQty + holdQty = its QC-hold quantity; holds need a reasonCode and move QC_HOLD → QUARANTINED (pending → rejected). recordVariance raises QUALITY variances.',
    }),
    verification: d(A, 'GRN verification (reconciliation + prerequisites)', 'inventory.view', {
      data: Joi.object(),
    }),
    grn: d(A, 'Post the GRN: one per CN (Idempotency-Key)', 'receiving.grn', {
      data: Joi.object(),
      errors: [404, 409],
      description: `${FLOW} Blocked (409 GRN_BLOCKED) until inspection, documents and variances are clear. Auto-release only when the batch quality state is RELEASED. Outbox warehouse.grn_posted.v1.`,
    }),
    grnPdf: d(A, 'GRN PDF', 'inventory.view', { errors: [404, 409] }),
    grnSubmit: d(A, 'Submit the GRN for approval', 'receiving.grn', {
      data: detail,
      errors: [404, 409, 422],
      description:
        'D-78: prerequisites must be clear (409 GRN_BLOCKED). Stores the approval tier (matrix subject GRN). 409 GRN_PENDING_APPROVAL when already submitted. An optional note goes to the comment thread.',
      requestExample: { note: 'Counts and documents checked' },
    }),
    grnApprove: d(A, 'Approve and generate the GRN (Idempotency-Key)', 'receiving.grn_approve', {
      data: Joi.object(),
      errors: [404, 409, 422],
      description: `D-78: generates one GRN per CN in the same transaction. ${MATRIX} 409 GRN_NOT_SUBMITTED / GRN_BLOCKED.`,
    }),
    grnReject: d(A, 'Send a submitted GRN back', 'receiving.grn_approve', {
      data: detail,
      errors: [404, 409, 422],
      description: `D-78: the note is required and is added to the comment thread; the team fixes and submits again. ${MATRIX}`,
      requestExample: { note: 'Invoice quantity does not match line 2' },
    }),
    comments: d(A, 'Receiving comment thread', 'inventory.view', {
      data: Joi.object({
        receivingId: id,
        items: Joi.array().items(
          Joi.object({
            id,
            body: Joi.string(),
            by: Joi.object({ id, name: Joi.string().allow(null) }),
            mine: Joi.boolean(),
            at: Joi.string(),
          }),
        ),
      }),
    }),
    addComment: d(A, 'Add a comment to a receiving', 'inventory.view', {
      status: 201,
      data: Joi.object(),
      errors: [404, 409, 422],
      description:
        'D-78: allowed for people who count, inspect or post the GRN in this warehouse, and for GRN approvers. Comments are never edited or deleted.',
      requestExample: { body: 'Vendor confirmed the short quantity by phone' },
    }),
    timeline: d(A, 'Consignment timeline (gate events + receiving steps)', 'inventory.view', {
      data: Joi.object({
        receivingId: id,
        rcvNo: Joi.string(),
        items: Joi.array().items(
          Joi.object({
            id,
            source: Joi.string().valid('GATE', 'RECEIVING'),
            type: Joi.string(),
            label: Joi.string(),
            at: Joi.string(),
            by: Joi.object({ id, name: Joi.string().allow(null) }).allow(null),
            note: Joi.string().allow(null),
          }),
        ),
        next: Joi.object({ label: Joi.string(), deepLink: Joi.string() }).allow(null),
      }),
    }),
    overview: d(A, 'Inbound overview (02.01 / 02.114)', 'inventory.view', {
      data: Joi.object(),
      description:
        'Cached 60 s with ETag (If-None-Match → 304). putawayPending is filled once put-away ships. D-78: `qrPending` (consignments waiting for labels), `qcHolds`, `discrepancies` (open variances), and for the period `from`–`to` (default the last 7 days, ≤ 92 days): `trend[]{day,receivedQty,consignments}` and `received{consignments,qty,delta}` where delta compares with the period of the same length just before.',
    }),
    scorecards: d(A, 'Vendor scorecards: one row per vendor', 'inventory.view', {
      data: Joi.array().items(
        Joi.object({
          vendor: Joi.object({ id, code: Joi.string().allow(null), name: Joi.string().allow(null) }),
          receivings: Joi.number().integer(),
          otifPct: Joi.number().allow(null),
          receiptVariancePct: Joi.number().allow(null),
          rejectionPct: Joi.number().allow(null),
          expiryQualityPct: Joi.number().allow(null),
          acceptancePct: Joi.number().allow(null),
          rating: Joi.object({ score: Joi.number().allow(null), band: Joi.string().allow(null) }),
          openClaims: Joi.number().integer(),
        }),
      ),
      paginated: true,
      description:
        'D-78: vendors with a GRN in the range, most receivings first; same measures and targets as the single-vendor scorecard. Numbered pages with `meta.total`.',
    }),
    topVendors: d(A, 'Top suppliers by GRNs', 'inventory.view', {
      data: Joi.array().items(Joi.object()),
    }),
    scorecard: d(A, 'Vendor scorecard (02.50)', 'inventory.view', {
      data: Joi.object({
        otifPct: Joi.number().allow(null),
        receiptVariancePct: Joi.number().allow(null),
        rejectionPct: Joi.number().allow(null),
        expiryQualityPct: Joi.number().allow(null),
        acceptancePct: Joi.number().allow(null),
        rating: Joi.object({ score: Joi.number().allow(null), band: Joi.string().allow(null) }),
        claims: Joi.object({ active: Joi.number(), overdueResponses: Joi.number() }),
      }),
      description:
        'From GRN-posted receivings in the range; targets from setting receiving.scorecardTargets.',
    }),
    scorecardShipments: d(A, 'Scorecard shipments', 'inventory.view', {
      data: Joi.array().items(Joi.object()),
      paginated: true,
    }),

    variances: d(C, 'Receiving variances', 'inventory.view', {
      data: Joi.array().items(variance),
      paginated: true,
      description: 'RESOLVED / CANCELLED need from + to.',
    }),
    variance: d(C, 'Variance detail (+ approval tier preview)', 'inventory.view', {
      data: variance,
    }),
    patchVariance: d(C, 'Edit an open variance', 'inventory.receive', {
      data: variance,
      errors: [404, 409, 422],
    }),
    submitVariance: d(C, 'Submit a variance for approval', 'inventory.receive', {
      data: variance,
      errors: [404, 409, 422],
    }),
    approveVariance: d(C, 'Approve a variance', 'receiving.variance_approve', {
      data: variance,
      errors: [404, 409, 422],
      description: MATRIX,
    }),
    rejectVariance: d(C, 'Reject a variance (back to OPEN)', 'receiving.variance_approve', {
      data: variance,
      errors: [404, 409, 422],
      description: MATRIX,
    }),
    vendorResponse: d(C, 'Record the vendor response', 'inventory.receive', {
      data: variance,
      errors: [404, 409, 422],
    }),
    resolveVariance: d(C, 'Resolve an approved variance', 'inventory.receive', {
      data: variance,
      errors: [404, 409, 422],
      description:
        'ACCEPT_LOSS / RETURN_TO_VENDOR resolve now (RTV dispatch is Future); DEBIT_NOTE raises a DN draft and resolves when the DN is approved.',
    }),
    createDn: d(C, 'Create a debit note', 'receiving.debit_note_manage', {
      status: 201,
      data: dn,
      errors: [404, 422],
      description:
        'Rate defaults to the PO line price (else selling price, else MRP); GST from the product. Money in paise, half-up.',
    }),
    dns: d(C, 'Debit notes', 'inventory.view', { data: Joi.array().items(dn), paginated: true }),
    dn: d(C, 'Debit note detail', 'inventory.view', { data: dn }),
    patchDn: d(C, 'Edit a draft debit note', 'receiving.debit_note_manage', {
      data: dn,
      errors: [404, 409, 422],
      description: IF_VERSION,
    }),
    submitDn: d(C, 'Submit a debit note', 'receiving.debit_note_manage', {
      data: dn,
      errors: [404, 409],
    }),
    approveDn: d(C, 'Approve a debit note', 'receiving.debit_note_approve', {
      data: dn,
      errors: [404, 409, 422],
      description: MATRIX,
    }),
    rejectDn: d(C, 'Reject a debit note (back to DRAFT)', 'receiving.debit_note_approve', {
      data: dn,
      errors: [404, 409, 422],
      description: MATRIX,
    }),
    cancelDn: d(C, 'Cancel a debit note', 'receiving.debit_note_manage', {
      data: dn,
      errors: [404, 409, 422],
    }),
    dnPdf: d(C, 'Debit note PDF', 'inventory.view'),
    dispose: d(C, 'Raise a disposal of rejected stock (WRITE_OFF)', 'inventory.receive', {
      status: 201,
      data: disposal,
      errors: [404, 409, 422],
      description:
        'PENDING until an admin approves (matrix WRITE_OFF). Approve: QUARANTINED → WRITTEN_OFF and rejected unposted −= qty, so accounting reaches physical.',
    }),
    disposals: d(C, 'Disposals', 'inventory.view', {
      data: Joi.array().items(disposal),
      paginated: true,
    }),
    approveDisposal: d(C, 'Approve a disposal', 'inventory.write_off', {
      data: disposal,
      errors: [404, 409, 422],
      description: MATRIX,
    }),
    rejectDisposal: d(C, 'Reject a disposal', 'inventory.write_off', {
      data: disposal,
      errors: [404, 409, 422],
      description: MATRIX,
    }),
  };
};
