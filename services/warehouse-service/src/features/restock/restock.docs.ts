import Joi from 'joi';
import { IF_VERSION, wmsDoc } from '../../docs/shared.js';
import { PAGE_META } from '../../middleware/paging.js';

export const RESTOCK_AREA = 'Restock & transfers';

const named = Joi.object({
  id: Joi.string(),
  code: Joi.string().allow(null),
  name: Joi.string().allow(null),
});

const summary = Joi.object({
  id: Joi.string(),
  requestNo: Joi.string().example('RST-2611-0007'),
  type: Joi.string().valid('PROCUREMENT', 'TRANSFER'),
  typeLabel: Joi.string().example('Warehouse transfer'),
  destination: named,
  source: named.allow(null),
  requiredBy: Joi.string().allow(null).example('2026-12-05'),
  periodMonth: Joi.string().allow(null).example('2026-11'),
  status: Joi.string(),
  statusLabel: Joi.string().example('Pending approval'),
  priority: Joi.string().valid('LOW', 'NORMAL', 'HIGH', 'URGENT'),
  requestedBy: Joi.object({ id: Joi.string(), name: Joi.string().allow(null) }),
  expectedAt: Joi.string().allow(null).description('Transfer ETA; else the required-by date once a PO is issued'),
  products: Joi.number().integer(),
  requestedPacks: Joi.number().integer(),
  poNo: Joi.string().allow(null).example('PO-2612-0004'),
  subtotal: Joi.string()
    .allow(null)
    .example('48250.00')
    .description('₹ excl. GST; before approval the priced-request estimate'),
  taxTotal: Joi.string().allow(null).description('GST ₹ (set at approval from the SKU GST rate)'),
  total: Joi.string().allow(null),
  createdAt: Joi.string(),
}).meta({ className: 'RestockRequestSummary' });

const request = summary
  .keys({
    vendor: named.allow(null),
    notes: Joi.string().allow(null),
    decisionNote: Joi.string().allow(null),
    submittedAt: Joi.string().allow(null),
    decidedAt: Joi.string().allow(null),
    version: Joi.number().integer(),
    lines: Joi.array().items(
      Joi.object({
        variantId: Joi.string(),
        sku: Joi.string().allow(null),
        name: Joi.string().allow(null),
        available: Joi.number().integer(),
        suggestedQty: Joi.number().integer(),
        requestedQty: Joi.number().integer(),
        approvedQty: Joi.number().integer().allow(null),
        dispatchedQty: Joi.number().integer(),
        receivedQty: Joi.number().integer().description('Physical (CN) quantity'),
        acceptedQty: Joi.number().integer().description('Accepted by GRN'),
        unitPrice: Joi.string().allow(null).example('125.50'),
        gstRate: Joi.string().allow(null).example('12.00'),
        hsnCode: Joi.string().allow(null),
        lineTotal: Joi.string().allow(null),
      }),
    ),
    po: Joi.object({
      poNo: Joi.string(),
      issuedAt: Joi.string().allow(null),
      total: Joi.string().allow(null),
      pdfPath: Joi.string()
        .example('stock/restock-requests/0193…/po.pdf')
        .description('Relative to /v1/wms or /v1/admin/wms'),
    }).allow(null),
    closedAt: Joi.string().allow(null),
    closeReason: Joi.string().allow(null),
    approvalSummary: Joi.object({
      products: Joi.number().integer(),
      requestedPacks: Joi.number().integer(),
      requestType: Joi.string(),
      status: Joi.string(),
      note: Joi.string(),
    }),
  })
  .meta({ className: 'RestockRequest' });

const transferSummary = Joi.object({
  id: Joi.string(),
  trNo: Joi.string().example('TR-2611-0003'),
  restockRequestId: Joi.string().allow(null),
  source: named,
  destination: named,
  status: Joi.string().valid(
    'PICKING',
    'READY',
    'IN_TRANSIT',
    'PARTIALLY_RECEIVED',
    'RECEIVED',
    'COMPLETED',
    'CANCELLED',
  ),
  statusLabel: Joi.string().example('Ready to ship'),
  origin: Joi.string().valid('MANUAL', 'RULE', 'ENGINE'),
  reason: Joi.string().allow(null),
  tripId: Joi.string().allow(null),
  createdAt: Joi.string(),
  dispatchedAt: Joi.string(),
  departedAt: Joi.string().allow(null),
  etaAt: Joi.string().allow(null),
  receivedAt: Joi.string().allow(null),
  completedAt: Joi.string().allow(null),
  cancelledAt: Joi.string().allow(null),
  cancelReason: Joi.string().allow(null),
  units: Joi.number().integer(),
  scannedOutUnits: Joi.number().integer(),
  scannedInUnits: Joi.number().integer(),
  receivedUnits: Joi.number().integer(),
  claimedUnits: Joi.number().integer(),
  version: Joi.number().integer(),
  type: Joi.string().valid('REFILL', 'MANUAL', 'RULE', 'ENGINE').description('D-78 (list only)'),
  itemsCount: Joi.number().integer(),
  firstProduct: Joi.object().unknown(true).allow(null),
}).meta({ className: 'TransferSummary' });

const transfer = transferSummary
  .keys({
    lines: Joi.array().items(
      Joi.object({
        lineNo: Joi.number().integer(),
        variantId: Joi.string(),
        sku: Joi.string().allow(null),
        name: Joi.string().allow(null),
        batchId: Joi.string(),
        batchNo: Joi.string().allow(null),
        ownerType: Joi.string(),
        vendorId: Joi.string().allow(null),
        qty: Joi.number().integer(),
        receivedQty: Joi.number().integer(),
        scannedOutQty: Joi.number().integer(),
        scannedInQty: Joi.number().integer(),
        shortOutQty: Joi.number().integer().description('Picked but not scanned out (back in its bin)'),
        claimedQty: Joi.number().integer().description('Short / damaged under a claim'),
        openQty: Joi.number().integer().description('Neither received nor claimed'),
      }),
    ),
    sorNote: Joi.string().allow(null).description('FR-WMS-16 note when vendor-owned stock moves'),
  })
  .meta({ className: 'Transfer' });

const PAGED =
  'Keyset paging: pass `meta.nextCursor` as `cursor`. Numbered pagers may send `page` (offset ≤ 2,000 rows; deeper → 422 USE_CURSOR); `meta.total` is exact up to 10,000.';
const SOD =
  'Segregation of duties: the creator or submitter cannot approve or reject (403). "Inventory is not updated until approved stock is received."';

export const restockDocs = (aud: 'panel' | 'admin') => {
  const d = (s: string, p: string, o: Parameters<typeof wmsDoc>[4] = {}) =>
    wmsDoc(aud, RESTOCK_AREA, s, p, o);
  return {
    prefill: d('Prefill products to replenish (W4.01 Plan restock / W4.08)', 'inventory.view', {
      data: Joi.array().items(
        Joi.object({
          variantId: Joi.string(),
          sku: Joi.string().allow(null),
          name: Joi.string().allow(null),
          warehouseId: Joi.string(),
          available: Joi.number().integer(),
          minimum: Joi.number().integer(),
          target: Joi.number().integer(),
          inbound: Joi.number().integer(),
          suggestedQty: Joi.number().integer(),
          lastPrice: Joi.object({
            unitPrice: Joi.string().example('125.50'),
            poNo: Joi.string(),
            at: Joi.string().allow(null),
          }).allow(null),
        }),
      ),
      description:
        'Current available, minimum (reorder level), target, open inbound and suggested quantity = max(target − available − inbound, 0) for each SKU (`variantIds` comma-separated, max 100). With `vendorId`: `lastPrice` = last PO rate of that vendor per SKU.',
    }),
    create: d('Create a restock request (draft)', 'inventory.restock_request', {
      status: 201,
      data: request,
      errors: [404, 422],
      description:
        'Procurement (vendor required) or warehouse transfer (source warehouse required, ≠ destination). Number `RST-YYMM-####`. Saved as DRAFT; `submit` sends it for approval. Each SKU once; the available and suggested quantities at request time are kept on the line.',
      requestExample: {
        type: 'TRANSFER',
        destWarehouseId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d7a02',
        sourceWarehouseId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d7a01',
        requiredBy: '2026-12-05',
        notes: 'Monthly top-up',
        lines: [{ variantId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9a01', requestedQty: 120 }],
      },
    }),
    list: d('Restock requests (W4.07 Submitted)', 'inventory.view', {
      paginated: true,
      data: Joi.array().items(summary),
      meta: PAGE_META,
      description: `Requests for or from the caller's warehouses (destination or source), newest first. Filters: month (YYYY-MM), status, type, warehouseId, priority, mine, q (request / PO number prefix). ${PAGED}`,
    }),
    kpis: d('Restock request and PO KPIs', 'inventory.view', {
      data: Joi.object({
        month: Joi.string(),
        requests: Joi.object({ total: Joi.number(), draft: Joi.number(), underReview: Joi.number(), approved: Joi.number(), rejected: Joi.number() }),
        pos: Joi.object({ created: Joi.number(), inTransit: Joi.number(), received: Joi.number(), cancelled: Joi.number() }),
        expectedNext7d: Joi.number(),
        pendingValuePaise: Joi.number().description('Priced lines of requests waiting for approval'),
        delta: Joi.object({ requestsPct: Joi.number().allow(null) }),
      }),
      description: 'Plan month (default this month) by destination warehouse.',
    }),
    view: d('Restock request + approval summary (W4.08)', 'inventory.view', { data: request }),
    update: d('Edit a draft request', 'inventory.restock_request', {
      data: request,
      errors: [404, 409, 422],
      description: `Only a DRAFT. \`lines\` replaces all lines. ${IF_VERSION}`,
    }),
    submit: d('Submit for approval (confirm modal)', 'inventory.restock_request', {
      data: request,
      errors: [404, 409],
      description: 'DRAFT → PENDING_APPROVAL.',
    }),
    cancel: d('Cancel a request', 'inventory.restock_request', {
      data: request,
      errors: [404, 409],
      description:
        'DRAFT, PENDING_APPROVAL or APPROVED (before any dispatch / receipt) → CANCELLED. D-79: 409 PO_HAS_DISPATCH once goods are on the way (short-close instead); a vendor PO tells the vendor.',
    }),
    approve: d('Approve a restock request', 'inventory.restock_approve', {
      data: request,
      errors: [404, 409, 422],
      description: `Admin panel only (GLOBAL). PENDING_APPROVAL → APPROVED; \`lines\` may lower the approved quantity and set \`unitPrice\` per SKU (default = requested / request price). The permission comes from the approval matrix (subject RESTOCK, by units and value; 403 names the tier). PROCUREMENT: the approved request becomes the PO: PO-YYMM-#### number, GST / HSN copied from the SKU, line totals and \`po.pdfPath\`. ${SOD}`,
    }),
    close: d('Short-close a PO (D-74)', 'inventory.restock_approve', {
      data: request,
      errors: [404, 409, 422],
      description:
        'Admin panel only. APPROVED / PARTIALLY_RECEIVED PROCUREMENT → CLOSED; the gate stops matching it. Reason required; audited.',
    }),
    poPdf: d('PO PDF (D-74)', 'inventory.view', {
      errors: [404, 409],
      description: 'application/pdf. 409 until the request is approved as a PO.',
    }),
    sendBack: d('Send a request back to its maker (D-79)', 'inventory.restock_approve', {
      data: request,
      errors: [404, 409, 422],
      description: `Admin panel only (GLOBAL). PENDING_APPROVAL → DRAFT with the note the maker reads; the maker edits and submits again. A vendor PO tells the vendor. ${SOD}`,
    }),
    reject: d('Reject a restock request', 'inventory.restock_approve', {
      data: request,
      errors: [404, 409, 422],
      description: `Admin panel only (GLOBAL). Reason required. ${SOD}`,
    }),
    dispatch: d('Dispatch an approved transfer (source warehouse)', 'inventory.transfer', {
      status: 201,
      data: transfer,
      errors: [404, 409, 422],
      description:
        'W12.04 pick list. FEFO picks from binned, unexpired AVAILABLE lots at the source; stock moves AVAILABLE → IN_TRANSIT at once (inventory sellable −qty at the source, so nothing picked is sold). Creates transfer `TR-YYMM-####` in PICKING; request → IN_TRANSIT. Next: scan, scan-out (READY), document, trip. `lines` may ship less than approved. 409 `INSUFFICIENT_STOCK` / `UNBINNED_STOCK`.',
    }),
    transfers: d('Transfers (in / out)', 'inventory.view', {
      paginated: true,
      data: Joi.array().items(transferSummary),
      description:
        "W12.01. Transfers from or to the caller's warehouses, newest first. `direction` with `warehouseId`: `in` (to it) or `out` (from it); `sourceWarehouseId` / `destWarehouseId`, `q` (TR number prefix), `from` / `to` (IST days, created). Keyset paging (`cursor`).",
    }),
    transfer: d('Transfer detail', 'inventory.view', { data: transfer }),
    pack: d('Pack a transfer into boxes (source)', 'inventory.transfer', {
      data: transfer,
      errors: [404, 409, 422],
      description:
        'D-67 Phase 7: boxes / shippers (with loggers and seals) of a transfer (PICKING / READY), before its TRANSFER trip leaves. Shippers and loggers must be AVAILABLE at the source (loggers calibrated); repacking replaces the boxes and frees the old assets. The driver scans these boxes at pickup and at the node drop.',
    }),
    receive: d('Receive a transfer (destination)', 'inventory.receive', {
      data: transfer,
      errors: [404, 409, 422],
      description:
        'W12.06. Per transfer line: received qty, damaged qty (arrived unusable) and put-away bin; received + damaged ≤ open (neither received nor claimed). Empty `lines` = receive what was scanned in (with neither, only `close`). Same batch and owner land in QC hold at the destination with a CN; dock lines get put-away tasks. Damaged units, and on `close: true` every unit still open (short), go on an auto-drafted variance claim (`TCL-`, `liableParty` default CARRIER) whose approval moves that stock (W12.10). A transfer sent without a FarmX trip is received from READY; 409 while it has not left. D-67: a transfer on a FarmX app-driver trip needs the node drop confirmed first (409 `DROP_CUSTODY_REQUIRED`); its shippers / loggers move to this warehouse (cleaning) with the first receipt.',
    }),
  };
};
