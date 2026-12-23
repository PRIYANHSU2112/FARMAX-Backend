import Joi from 'joi';

import { IF_VERSION, wmsDoc } from '../../docs/shared.js';

export const TRANSFERS_AREA = 'Transfers & replenishment';

const any = Joi.object().unknown(true);
const VERSIONED = `${IF_VERSION} 409 INVALID_STATE outside the allowed statuses.`;
const named = Joi.object({ id: Joi.string(), code: Joi.string(), name: Joi.string() }).allow(null);

const kpis = Joi.object({
  pendingApproval: Joi.number().integer().description('Transfer requests waiting for approval'),
  picking: Joi.number().integer(),
  readyToShip: Joi.number().integer(),
  inTransit: Joi.number().integer(),
  receivedToday: Joi.number().integer(),
  toComplete: Joi.number().integer().description('Received, not completed yet'),
  openClaims: Joi.number().integer(),
  valueInTransitPaise: Joi.number()
    .integer()
    .description('Issued challan / invoice value of transfers on the way'),
  from: Joi.string().description('D-78: IST day range of total / completed / exceptions'),
  to: Joi.string(),
  total: Joi.number().integer(),
  completed: Joi.number().integer(),
  exceptions: Joi.number().integer().description('Transfer claims raised in the range'),
  delta: Joi.object().unknown(true),
}).meta({ className: 'TransferKpis' });

const scan = Joi.object({
  stage: Joi.string().valid('OUT', 'IN'),
  code: Joi.string(),
  lineNo: Joi.number().integer(),
  added: Joi.number()
    .integer()
    .description('Units this scan added (a carton counts its units once)'),
  scanned: Joi.number().integer(),
  qty: Joi.number().integer(),
}).meta({ className: 'TransferScanResult' });

const doc = Joi.object({
  id: Joi.string(),
  transferId: Joi.string(),
  kind: Joi.string().valid('DC', 'STI'),
  kindLabel: Joi.string().example('Delivery challan'),
  docNo: Joi.string().example('DC-2612-0004'),
  sourceGstin: Joi.string().example('29ABCDE1234F1Z5'),
  destGstin: Joi.string(),
  treatment: Joi.string().valid('SAME_GSTIN', 'INTER_GSTIN'),
  valuePaise: Joi.number().integer(),
  taxPaise: Joi.number().integer().description('0 on a challan'),
  lines: Joi.array()
    .items(any)
    .description('Snapshot: sku, hsn, batch, qty, unit cost (PO, else MRP), value, GST'),
  ewayRequired: Joi.boolean(),
  ewayNo: Joi.string().allow(null).example('123456789012'),
  status: Joi.string().valid('ISSUED', 'CANCELLED'),
  issuedBy: Joi.string(),
  issuedAt: Joi.string(),
  cancelReason: Joi.string().allow(null),
  cancelledAt: Joi.string().allow(null),
  pdfPath: Joi.string(),
}).meta({ className: 'TransferDocument' });

const claim = Joi.object({
  id: Joi.string(),
  claimNo: Joi.string().example('TCL-2612-0002'),
  transferId: Joi.string(),
  trNo: Joi.string().allow(null),
  sourceWarehouseId: Joi.string().allow(null),
  destWarehouseId: Joi.string().allow(null),
  status: Joi.string().valid('DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED', 'CANCELLED'),
  statusLabel: Joi.string(),
  liableParty: Joi.string().valid('CARRIER', 'SOURCE', 'DESTINATION'),
  reason: Joi.string(),
  auto: Joi.boolean().description('Drafted by the receipt itself'),
  shortUnits: Joi.number().integer(),
  damagedUnits: Joi.number().integer(),
  createdAt: Joi.string(),
  decidedAt: Joi.string().allow(null),
  version: Joi.number().integer(),
}).meta({ className: 'TransferClaimSummary' });

const lane = Joi.object({
  id: Joi.string(),
  sourceWarehouseId: Joi.string(),
  destWarehouseId: Joi.string(),
  variantId: Joi.string(),
  sourceMinQty: Joi.number().integer(),
  destReorderPoint: Joi.number().integer(),
  destTargetQty: Joi.number().integer(),
  ruleType: Joi.string().valid('REORDER_POINT', 'DEMAND'),
  ruleLabel: Joi.string().example('Demand-based transfer'),
  coverDays: Joi.number().integer(),
  active: Joi.boolean(),
  version: Joi.number().integer(),
  updatedBy: Joi.string().allow(null),
  updatedAt: Joi.string(),
  source: named,
  destination: named,
  sku: Joi.string().allow(null),
  name: Joi.string().allow(null),
}).meta({ className: 'TransferLane' });

const suggestion = Joi.object({
  id: Joi.string(),
  laneId: Joi.string(),
  runDate: Joi.string().example('2026-12-11'),
  source: named,
  destination: named,
  variantId: Joi.string(),
  sku: Joi.string().allow(null),
  name: Joi.string().allow(null),
  destAvailable: Joi.number().integer(),
  inboundQty: Joi.number().integer(),
  sourceAvailable: Joi.number().integer(),
  targetQty: Joi.number().integer(),
  suggestedQty: Joi.number().integer(),
  status: Joi.string().valid('OPEN', 'APPROVED', 'FLAGGED', 'DISMISSED'),
  flagReason: Joi.string().allow(null),
  restockRequestId: Joi.string().allow(null),
  decidedBy: Joi.string().allow(null),
  decidedAt: Joi.string().allow(null),
}).meta({ className: 'ReplenishmentSuggestion' });

/** D-77 W12 transfers (scan, documents, claims), W12.09 lanes and W21.08 engine. */
export const transfersDocs = (aud: 'panel' | 'admin') => {
  const d = (s: string, p: string, o: Parameters<typeof wmsDoc>[4] = {}) =>
    wmsDoc(aud, TRANSFERS_AREA, s, p, o);
  return {
    kpis: d('W12.01 Transfer KPIs', 'inventory.view', {
      data: kpis,
      description:
        'D-78: from / to (IST days, default the last 30) add total, completed, exceptions (claims) and delta against the period before.',
    }),
    analytics: d('D-78 Transfer analytics', 'inventory.view', {
      data: any,
      description:
        'Units of non-cancelled transfers dispatched in the range (default 6 months): trend by month (in / out), by type (REFILL or origin), top 5 products, other end warehouses.',
    }),
    preview: d('W12.02 Transfer preview (stock both ends)', 'inventory.view', {
      data: any,
      errors: [404],
      description:
        'Source available / safety stock / vendor-owned units, destination available / inbound / reorder level / target and the suggested qty. Bin capacity per SKU: NOT_AVAILABLE (Future).',
    }),
    scanOutUnit: d('W12.04 Scan out (source)', 'inventory.transfer', {
      data: scan,
      errors: [404, 409, 422],
      description: 'Source side while PICKING. Same rules as scan-in.',
    }),
    scanInUnit: d('W12.06 Scan in (destination)', 'inventory.receive', {
      data: scan,
      errors: [404, 409, 422],
      description:
        'Destination side while arriving (IN_TRANSIT / PARTIALLY_RECEIVED, or READY without a FarmX trip). 300 scans / minute. A unit / carton QR counts each unit once per stage (409 ALREADY_SCANNED); vendor barcode / GTIN / GS1 adds `qty` (serialized batches need unit QR, 422 UNIT_SCAN_REQUIRED). 422 UNKNOWN_CODE / NOT_ON_TRANSFER / WRONG_BATCH (refusals are logged); 409 OVER_SCAN above the line quantity.',
    }),
    scanOut: d('W12.04 Confirm scan-out', 'inventory.transfer', {
      data: any,
      errors: [404, 409, 422],
      description: `PICKING → READY. Units not scanned go back AVAILABLE to the bin they were picked from (reason required, 422 REASON_REQUIRED); the line quantity drops to what was scanned. 409 NOTHING_SCANNED (cancel instead). ${VERSIONED}`,
    }),
    cancel: d('Cancel a transfer before departure', 'inventory.transfer', {
      data: any,
      errors: [404, 409, 422],
      description: `PICKING / READY → CANCELLED: stock back AVAILABLE to its bin, issued document cancelled, packed shippers / loggers freed, trip link removed, request back to APPROVED. ${VERSIONED}`,
    }),
    complete: d('W12.07 Complete a transfer', 'inventory.receive', {
      data: any,
      errors: [404, 409, 422],
      description: `RECEIVED → COMPLETED when no claim is open (409 CLAIM_OPEN) and no unit of its batches is in QC hold at the destination (409 QC_PENDING). ${VERSIONED}`,
    }),
    timeline: d('W12.05 Transfer timeline', 'inventory.view', {
      data: any,
      errors: [404],
      description:
        'Milestones (pick list, scan-out, document, departure, ETA, scan-in, received, completed), documents, claims and the audit trail (last 100).',
    }),
    docs: d('W12.08 Transfer documents', 'inventory.view', {
      data: Joi.object({ items: Joi.array().items(doc) }),
      errors: [404],
    }),
    docIssue: d('W12.08 Issue challan / stock-transfer invoice', 'inventory.transfer', {
      status: 201,
      data: doc,
      errors: [404, 409, 422],
      description:
        'READY transfers only. Same GSTIN both ends → delivery challan (DC-, no tax); different GSTIN → stock-transfer invoice (STI-, GST at the SKU rate; Rule 28 value basis pending CA sign-off). Value = last purchase price (source, else destination), MRP fallback (422 COST_MISSING). `ewayRequired` above EWAY_BILL_THRESHOLD_PAISE. 409 GSTIN_MISSING / DOC_EXISTS / COMPLIANCE_FLAG (open COMPLIANCE exception linked to the transfer). Immutable once issued.',
    }),
    docPdf: d('W12.08 Document PDF', 'inventory.view', {
      errors: [404],
      description: 'application/pdf.',
    }),
    docCancel: d('Cancel a transfer document', 'inventory.transfer', {
      data: doc,
      errors: [404, 409, 422],
      description: 'Before the truck leaves only; a new one can then be issued.',
    }),
    docEway: d('Record the e-way bill number', 'inventory.transfer', {
      data: doc,
      errors: [404, 409, 422],
      description:
        'The NIC number (12 digits, 14 from 1 Jan 2027), once (409 EWAY_SET). A TRANSFER trip cannot depart while a required number is missing (409 EWAY_REQUIRED), nor without READY + an issued document (409 TRANSFER_NOT_READY / TRANSFER_DOCS_REQUIRED).',
    }),
    claims: d('W12.10 Transfer claims', 'inventory.view', {
      paginated: true,
      data: Joi.array().items(claim),
    }),
    claim: d('W12.10 Transfer claim detail', 'inventory.view', { data: any, errors: [404] }),
    claimCreate: d('W12.10 Raise a transfer claim', 'inventory.receive', {
      status: 201,
      data: any,
      errors: [404, 409, 422],
      description:
        'Short / damaged units of a transfer being received (≤ open per line, 422 OVER_CLAIM). Claimed units count as accounted: the transfer becomes RECEIVED when nothing is open.',
    }),
    claimSubmit: d('Submit a transfer claim', 'inventory.receive', {
      data: any,
      errors: [404, 409, 422],
      description: `DRAFT → SUBMITTED. ${VERSIONED}`,
    }),
    claimApprove: d('Approve a transfer claim (moves stock)', 'TRANSFER_CLAIM tier (GLOBAL)', {
      data: any,
      errors: [404, 409, 422],
      description: `SUBMITTED → APPROVED. Short: IN_TRANSIT → DAMAGED → WRITTEN_OFF; damaged: IN_TRANSIT → DAMAGED at the destination dock (write-off via W14). FarmX-borne transit loss (no vendor charge). Needs the approval-matrix tier permission GLOBAL; the raiser / submitter may decide. ${VERSIONED}`,
    }),
    claimReject: d('Reject a transfer claim', 'TRANSFER_CLAIM tier (GLOBAL)', {
      data: any,
      errors: [404, 409, 422],
      description: `SUBMITTED → REJECTED; its units are open on the transfer again (receive them or claim again). ${VERSIONED}`,
    }),
    claimCancel: d('Cancel a draft transfer claim', 'inventory.receive', {
      data: any,
      errors: [404, 409, 422],
      description: `DRAFT → CANCELLED; units open again. ${VERSIONED}`,
    }),
    lanes: d('W12.09 Lane rules', 'inventory.view', {
      paginated: true,
      data: Joi.array().items(lane),
    }),
    laneCreate: d('W12.09 Add a lane rule', 'warehouse.configure (GLOBAL)', {
      status: 201,
      data: lane,
      errors: [409, 422],
      description:
        'One rule per source × destination × SKU (409 LANE_EXISTS). Target defaults to 2 × reorder point. DEMAND: target = max(target, 30-day issues / 30 × cover days).',
    }),
    laneUpdate: d('W12.09 Change a lane rule', 'warehouse.configure (GLOBAL)', {
      data: lane,
      errors: [404, 409, 422],
      description: IF_VERSION,
    }),
    laneDelete: d('W12.09 Delete a lane rule', 'warehouse.configure (GLOBAL)', {
      status: 204,
      errors: [404, 409],
      description: `Query \`expectedVersion\`. ${IF_VERSION}`,
    }),
    suggestions: d('W21.08 Replenishment suggestions', 'inventory.view', {
      paginated: true,
      data: Joi.array().items(suggestion),
    }),
    run: d('W21.08 Run the replenishment engine now', 'warehouse.configure (GLOBAL)', {
      data: Joi.object({
        runDate: Joi.string(),
        lanes: Joi.number().integer(),
        suggested: Joi.number().integer(),
      }),

      description:
        'Also runs daily at 02:45 IST. One suggestion per lane and IST day (a re-run adds none twice); only lanes at or below the reorder point with spare source stock.',
    }),
    suggestionApprove: d('W21.08 Approve a suggestion', 'inventory.restock_request', {
      data: any,
      errors: [404, 409, 422],
      description:
        'OPEN → APPROVED and a transfer request (RST-) created already submitted, in one transaction (a second approve gets 409 and creates nothing). Optional `qty` overrides the suggested quantity. The request then follows the normal approval (GLOBAL RESTOCK tier).',
    }),
    suggestionFlag: d('W21.08 Flag a suggestion', 'inventory.restock_request', {
      data: suggestion,
      errors: [404, 409, 422],
    }),
    suggestionDismiss: d('W21.08 Dismiss a suggestion', 'inventory.restock_request', {
      data: suggestion,
      errors: [404, 409, 422],
    }),
  };
};
