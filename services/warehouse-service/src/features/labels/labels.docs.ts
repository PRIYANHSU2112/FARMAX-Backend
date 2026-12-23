import Joi from 'joi';

import { IF_VERSION, wmsDoc } from '../../docs/shared.js';
import type { Audience } from '../../middleware/guards.js';

export const LABELS_AREA = 'QR labels';

const who = Joi.object({ id: Joi.string(), name: Joi.string().allow(null) });
const reprintRequest = Joi.object({
  id: Joi.string(),
  warehouseId: Joi.string(),
  codes: Joi.array().items(Joi.string()),
  labels: Joi.number().integer(),
  copies: Joi.number().integer(),
  reason: Joi.string(),
  format: Joi.string().allow(null),
  printerId: Joi.string().allow(null),
  status: Joi.string().valid('PENDING', 'APPROVED', 'REJECTED'),
  approvalTier: Joi.number().integer().allow(null),
  requiredPermission: Joi.string().allow(null),
  requestedBy: who,
  requestedAt: Joi.string(),
  decidedBy: who.allow(null),
  decidedAt: Joi.string().allow(null),
  decisionNote: Joi.string().allow(null),
  printJobId: Joi.string().allow(null),
  version: Joi.number().integer(),
});
const REPRINT_D4 =
  'D-78 (D4): on the warehouse panel this does not print; it returns `{ approvalRequired: true, request }` and an approver decides (`/admin/wms/labels/reprint-requests/:id/approve`). On the admin panel the reprint is direct. `copies` 1–5.';

const id = Joi.string().example('01940000-0000-7000-8000-000000000001');
const level = Joi.string().valid('PALLET', 'CARTON', 'CASE', 'UNIT');
const levels = Joi.array().items(Joi.object({ level, qtyPerParent: Joi.number().integer().allow(null) }));
const FLOW =
  'Flow: CN (receiving confirm) → label queue → hierarchy → label job (LBL-) → print job (PRJ-) → scan verify → complete → put-away. UNIT labels are the unit QR codes (`FX-<batch>-<seq>`); PALLET / CARTON / CASE are parent labels (`CT-LBL-2612-0007-0001`). A parent whose units move apart becomes BROKEN (scan its units instead).';

const queueRow = Joi.object({
  receiptId: id,
  cnNo: Joi.string().example('CN-2612-0041'),
  poNo: Joi.string().allow(null).example('PO-2612-0012'),
  warehouseId: id,
  receivingId: id.allow(null),
  vendor: Joi.object({ id, code: Joi.string().allow(null), name: Joi.string().allow(null) }).allow(null),
  productCount: Joi.number().integer().example(2),
  totalQty: Joi.number().integer().example(480),
  labelStatus: Joi.string().valid('PENDING', 'IN_PROGRESS', 'COMPLETED', 'VOID'),
  labelsCount: Joi.number().integer().example(52),
  createdAt: Joi.string(),
  lines: Joi.array().items(
    Joi.object({
      lineNo: Joi.number().integer(),
      variantId: id,
      sku: Joi.string().allow(null).example('VAC-ND-1000'),
      name: Joi.string().allow(null),
      batchId: id,
      batchNo: Joi.string().allow(null).example('LF2608'),
      expiryDate: Joi.string().allow(null),
      qty: Joi.number().integer().example(240),
      uom: Joi.string().allow(null).example('1000 doses'),
      levels,
      job: Joi.object({ id, jobNo: Joi.string(), status: Joi.string(), labelCount: Joi.number() }).allow(null),
    }),
  ),
}).meta({ className: 'WmsLabelQueueRow' });

const job = Joi.object({
  id,
  jobNo: Joi.string().example('LBL-2612-0007'),
  warehouseId: id,
  receiptId: id,
  cnNo: Joi.string().allow(null),
  lineNo: Joi.number().integer(),
  batchId: id,
  variantId: id,
  unitQty: Joi.number().integer().example(240),
  levels,
  counts: Joi.object().example({ CARTON: 5, CASE: 20, UNIT: 240 }),
  labelCount: Joi.number().integer().example(265),
  status: Joi.string().valid('GENERATING', 'GENERATED', 'FAILED', 'CANCELLED'),
  attempts: Joi.number().integer(),
  lastError: Joi.string().allow(null),
  progress: Joi.object({ labels: Joi.number(), printed: Joi.number(), verified: Joi.number() }),
  createdAt: Joi.string(),
  generatedAt: Joi.string().allow(null),
  cancelledAt: Joi.string().allow(null),
}).meta({ className: 'WmsLabelJob' });

const labelRow = Joi.object({
  code: Joi.string().example('FX-LF2608-0001'),
  level,
  parentCode: Joi.string().allow(null).example('CS-LBL-2612-0007-0001'),
  variantId: id,
  sku: Joi.string().allow(null),
  name: Joi.string().allow(null),
  batchId: id,
  batchNo: Joi.string().allow(null),
  expiryDate: Joi.string().allow(null),
  uom: Joi.string().allow(null),
  gs1: Joi.string().allow(null).example('(01)08901234567890(10)LF2608(17)270630'),
  qtyPerLabel: Joi.number().integer(),
  childCount: Joi.number().integer(),
  printStatus: Joi.string().allow(null).valid('NOT_PRINTED', 'PRINTED', null),
  printCount: Joi.number().integer(),
  scanStatus: Joi.string().allow(null).valid('NOT_SCANNED', 'VERIFIED', 'INVALID', null),
  status: Joi.string().valid('ACTIVE', 'BROKEN', 'VOID', 'REPLACED'),
  stockStatus: Joi.string().allow(null).description('UNIT only: stock status of the unit'),
  binId: id.allow(null),
  jobId: id.allow(null),
}).meta({ className: 'WmsLabelRow' });

const printJob = Joi.object({
  id,
  printNo: Joi.string().example('PRJ-2612-0019'),
  warehouseId: id,
  labelJobId: id.allow(null),
  receiptId: id.allow(null),
  format: Joi.string().valid('PDF', 'ZPL'),
  printerId: Joi.string().allow(null),
  total: Joi.number().integer().example(10),
  sent: Joi.number().integer().example(6),
  printed: Joi.number().integer().example(6),
  progressLabel: Joi.string().example('6 of 10'),
  status: Joi.string().valid('QUEUED', 'PRINTING', 'DONE', 'FAILED', 'CANCELLED'),
  error: Joi.string().allow(null).example('PAPER_OUT'),
  reprintOf: id.allow(null),
  reason: Joi.string().allow(null),
  createdBy: id.allow(null),
  createdAt: Joi.string(),
  updatedAt: Joi.string(),
  version: Joi.number().integer(),
}).meta({ className: 'WmsLabelPrintJob' });

const completion = Joi.object({
  receiptId: id,
  cnNo: Joi.string(),
  status: Joi.string(),
  verifyRequired: Joi.boolean(),
  lines: Joi.array().items(Joi.object()),
  totals: Joi.object({ labels: Joi.number(), printed: Joi.number(), verified: Joi.number() }),
  canComplete: Joi.boolean(),
  blockers: Joi.array().items(Joi.object({ code: Joi.string().example('UNVERIFIED'), lineNo: Joi.number(), detail: Joi.string() })),
  completedAt: Joi.string().allow(null),
});

const map = Joi.object({
  id,
  vendorBarcode: Joi.string().example('VB-778812'),
  variant: Joi.object({ variantId: id, sku: Joi.string().allow(null), name: Joi.string().allow(null), gtin: Joi.string().allow(null) }),
  vendor: Joi.object().allow(null),
  status: Joi.string().valid('ACTIVE', 'RETIRED'),
  note: Joi.string().allow(null),
  version: Joi.number().integer(),
  createdAt: Joi.string(),
  retiredAt: Joi.string().allow(null),
}).meta({ className: 'WmsBarcodeMap' });

/** Route docs for one audience (panel `/wms/labels*`, admin `/admin/wms/labels*`). */
export const labelsDocs = (aud: Audience) => {
  const d = (summary: string, perm: string, o: Parameters<typeof wmsDoc>[4] = {}) => wmsDoc(aud, LABELS_AREA, summary, perm, o);
  return {
    queue: d('Label queue per CN (02.09 / 02.59 / 02.61)', 'inventory.view', {
      data: Joi.array().items(queueRow),
      paginated: true,
      description: `${FLOW} Tabs PENDING / IN_PROGRESS / COMPLETED (COMPLETED needs from + to, ≤ 92 days). \`q\` = CN or PO prefix. "Import CN" is Future.`,
    }),
    queueKpis: d('Label queue KPIs', 'inventory.view', {
      data: Joi.object({
        pendingConsignments: Joi.number(),
        totalUnits: Joi.number(),
        labelsGenerated: Joi.number(),
        printed: Joi.number(),
        readyToPrint: Joi.number(),
        printedToday: Joi.number(),
        reprintRequests: Joi.number(),
        scanValidatedPct: Joi.number().allow(null),
      }),
      description:
        'labelsGenerated / printed = today (IST); totalUnits = pending + in-progress CNs. D-78: readyToPrint = label batches of open CNs never sent to a printer; reprintRequests = waiting for approval; scanValidatedPct = today\'s verified scans of all scans (null without scans).',
    }),
    jobs: d('Label batch history (jobs + KPIs)', 'inventory.view', {
      data: Joi.object({
        kpis: Joi.object({ batches: Joi.number(), labelsGenerated: Joi.number(), validated: Joi.number(), reprints: Joi.number() }),
        items: Joi.array().items(
          Joi.object({
            id,
            jobNo: Joi.string().example('LBL-2612-0007'),
            receiptId: id,
            cnNo: Joi.string().allow(null),
            grnNo: Joi.string().allow(null),
            product: Joi.object({ variantId: id, sku: Joi.string().allow(null), name: Joi.string().allow(null) }),
            batchNo: Joi.string().allow(null),
            labels: Joi.number().integer(),
            printed: Joi.number().integer(),
            verified: Joi.number().integer(),
            reprints: Joi.number().integer(),
            status: Joi.string(),
            generatedAt: Joi.string().allow(null),
            createdAt: Joi.string(),
          }),
        ),
        page: Joi.number().integer(),
        limit: Joi.number().integer(),
        total: Joi.number().integer(),
      }),
      description:
        'D-78: newest first, numbered pages. Period = from + to, else the last 30 days. KPIs: batches and labels of the filter; validated = verified scans and reprints = reprinted labels of the warehouse scope in the period.',
    }),
    consignment: d('CN label detail (lines, hierarchy, jobs)', 'inventory.view', { data: queueRow }),
    hierarchy: d('Set the label hierarchy per CN line (02.62)', 'labels.manage', {
      data: Joi.object({ receiptId: id, lines: Joi.array().items(Joi.object()) }),
      errors: [404, 409, 422],
      description: `Levels top first, UNIT last, each once (PALLET → CARTON → CASE → UNIT). \`qtyPerParent\` = how many of that level fit in one parent above (the last parent may be partial). Lines with labels are fixed (409 QR_ALREADY_GENERATED). ${IF_VERSION}`,
      requestExample: { expectedVersion: 1, lines: [{ lineNo: 1, levels: [{ level: 'CARTON' }, { level: 'CASE', qtyPerParent: 4 }, { level: 'UNIT', qtyPerParent: 12 }] }] },
    }),
    preview: d('Preview a label job (counts per level)', 'inventory.view', {
      data: Joi.object({ receiptId: id, lineNo: Joi.number(), unitQty: Joi.number(), levels: Joi.array(), counts: Joi.object(), labelCount: Joi.number(), async: Joi.boolean() }),
      errors: [404, 422],
    }),
    createJob: d('Generate labels for a CN line (Idempotency-Key)', 'labels.manage', {
      status: 201,
      data: job,
      errors: [404, 409, 422],
      description: `${FLOW} ≤ 500 labels: generated now (201, GENERATED). More: 202 GENERATING, runs on the job queue — poll GET /labels/jobs/:id (3 attempts → FAILED; POST …/retry). A batch without unit QR is serialized first (every unit of the batch gets a code). One open job per line: 409 QR_ALREADY_GENERATED.`,
    }),
    job: d('Label job (status + progress)', 'inventory.view', { data: job }),
    retryJob: d('Retry a FAILED label job', 'labels.manage', { data: job, errors: [404, 409] }),
    cancelJob: d('Cancel a label job (before printing)', 'labels.manage', {
      data: job,
      errors: [404, 409, 422],
      description: 'Only while no label was sent to a printer (409 LABELS_PRINTED → relabel instead). Units go back to unlabelled, parents VOID; the line can get a new job. The batch keeps its unit QR codes, so the receiving can no longer be voided.',
    }),
    list: d('Generated labels (02.63)', 'inventory.view', {
      data: Joi.array().items(labelRow),
      paginated: true,
      description: 'Give jobId, receiptId or cnNo. Ordered by level (PALLET → CARTON → CASE → UNIT), then code (opaque cursor). `facets=true` adds counts by level / print / scan status in `meta.facets`.',
    }),
    manifest: d('Label manifest CSV of a job', 'inventory.view', { description: 'Every parent then every unit label of the job.' }),
    label: d('Label detail (parent or unit)', 'inventory.view', { data: labelRow }),
    history: d('Label history (prints + scans)', 'inventory.view', { data: Joi.object({ code: Joi.string(), prints: Joi.array(), scans: Joi.array() }) }),
    printCreate: d('Create a print job (02.11)', 'labels.manage', {
      status: 201,
      data: printJob,
      errors: [404, 409, 422],
      description: 'From explicit `codes` (≤ 1,000) or the next ≤ 1,000 never-sent labels of a job / CN (call again for the rest). Each label printCount + 1. The backend renders the file; the browser prints and reports progress. Printer discovery / status is Future. D-78: `copies` 1–5 (each label repeated in the file); with `printAfterGrn` on, 409 GRN_NOT_POSTED until the GRN of the consignment is posted.',
    }),
    printJob: d('Print job', 'inventory.view', { data: printJob }),
    printFile: d('Print file (PDF or ZPL)', 'inventory.view', {
      description: 'One label per page / per ^XA block: QR of the code (no PII), SKU or level × qty, batch + expiry, GS1 `(01)GTIN(10)batch(17)YYMMDD` when the variant barcode is a GTIN. `from` skips labels already printed (resume after PAPER_OUT).',
    }),
    progress: d('Report print progress', 'labels.manage', {
      data: printJob,
      errors: [404, 409, 422],
      description: 'Monotonic: printed ≤ sent ≤ total, never lower than before. The first `printed` codes become PRINTED. `error` (PAPER_OUT, …) → FAILED.',
    }),
    printRetry: d('Retry a FAILED print job', 'labels.manage', { data: printJob, errors: [404, 409] }),
    settings: d('Label print settings', 'inventory.view', {
      data: Joi.object({ scope: Joi.string(), print: Joi.object(), verifyRequired: Joi.boolean() }),
      description: 'Settings `labels.print` (label size, dpi, printers, default format) and `labels.verifyRequired` (default true), per warehouse or GLOBAL. D-78: `print.content` { batchExpiry, coldTag, vendorGrnRef } (what the label shows), `print.templates` (label size per level, else the default size) and `print.printAfterGrn` (default true: first prints wait for the GRN).',
    }),
    setSettings: d('Change label print settings', 'labels.manage', {
      data: Joi.object({ scope: Joi.string(), print: Joi.object(), verifyRequired: Joi.boolean() }),
      errors: [404, 422],
      description: 'Without warehouseId: GLOBAL (needs labels.manage globally).',
    }),
    log: d('Print log (02.64)', 'inventory.view', {
      data: Joi.array().items(printJob),
      paginated: true,
      description: 'from + to required (≤ 92 days). D-78: filters `status`, `printerId`, `q` (print number); rows carry `grnNo`, `progressPct`, `copies`; `page` instead of `cursor` returns meta.total.',
    }),
    logKpis: d('Print log KPIs', 'inventory.view', {
      data: Joi.object({
        printJobs: Joi.number(),
        labelsSent: Joi.number(),
        printed: Joi.number(),
        reprinted: Joi.number(),
        failedJobs: Joi.number(),
        verified: Joi.number(),
        invalid: Joi.number(),
        queued: Joi.number(),
        printing: Joi.number(),
        completedToday: Joi.number(),
      }),
      description: 'D-78: queued / printing are live counts (not limited to the range); completedToday = print jobs finished today (IST). Printer online status is Future.',
    }),
    logCsv: d('Print log export (CSV)', 'inventory.view', { description: 'from + to required.' }),
    scan: d('Scan-verify a label', 'labels.manage', {
      data: Joi.object({ code: Joi.string(), result: Joi.string().valid('VERIFIED', 'INVALID'), reason: Joi.string().allow(null), level: level.allow(null), receiptId: id.allow(null), label: labelRow.allow(null) }),
      errors: [404, 422],
      description: 'Append-only log. INVALID reasons: NOT_FOUND (also another warehouse), NOT_LABELLED, WRONG_CONSIGNMENT, VOIDED, REPLACED, BROKEN. A VERIFIED parent verifies every label under it. Rate-limited per user.',
    }),
    reprintOne: d('Reprint one label', 'labels.manage', { status: 201, data: aud === 'panel' ? Joi.object({ approvalRequired: Joi.boolean(), request: reprintRequest }) : printJob, errors: [404, 422], description: REPRINT_D4 }),
    reprintMany: d('Reprint labels', 'labels.manage', { status: 201, data: aud === 'panel' ? Joi.object({ approvalRequired: Joi.boolean(), request: reprintRequest }) : printJob, errors: [404, 422], description: REPRINT_D4 }),
    reprintRequests: d('Label reprint requests', 'inventory.view', { data: Joi.array().items(reprintRequest), paginated: true, description: 'D-78 (D4): newest first, numbered pages with meta.total.' }),
    reprintRequestCreate: d('Ask for a label reprint', 'labels.manage', {
      status: 201,
      data: reprintRequest,
      errors: [404, 422],
      description: 'D-78 (D4): the codes must be printable labels of one warehouse (422 UNKNOWN_CODES). The approval tier comes from the matrix subject LABEL_REPRINT (labels × copies).',
      requestExample: { codes: ['FX-LF-2612-0001'], reason: 'Smudged in the printer', copies: 1 },
    }),
    reprintRequest: d('Label reprint request', 'inventory.view', { data: reprintRequest }),
    reprintApprove: d('Approve a reprint request (makes the print job)', 'labels.reprint_approve', {
      data: reprintRequest,
      errors: [404, 409, 422],
      description: 'Admin only. The approver holds the tier permission GLOBALLY (403 TIER_PERMISSION); the requester may decide their own request. The print job (`printJobId`) is made in the same transaction; 409 REQUEST_CLOSED when already decided.',
    }),
    reprintReject: d('Reject a reprint request', 'labels.reprint_approve', {
      data: reprintRequest,
      errors: [404, 409, 422],
      description: 'Admin only; a note is required. Same approver rules as approve.',
      requestExample: { note: 'Label is readable; no reprint needed' },
    }),
    completion: d('Label completion check (02.12)', 'inventory.view', { data: completion }),
    complete: d('Complete a CN\'s labels', 'labels.manage', {
      data: completion,
      errors: [404, 409],
      description: '409 LABELS_INCOMPLETE while a line has no job, a job is generating, or labels are unprinted / unverified (setting labels.verifyRequired). Put-away tasks for these lines follow.',
    }),
    relabel: d('Relabel (02.66)', 'labels.manage', {
      status: 201,
      data: printJob,
      errors: [404, 409, 422],
      description: 'DAMAGED / UNREADABLE / OTHER → reprint the same code. WRONG_DATA on a parent → new code `<old>-R1` (replacesCode), old REPLACED, children re-pointed. A unit QR never changes (422 UNIT_IDENTITY_FIXED). Repack is Future.',
    }),
    resolve: d('Resolve a scanned code', 'inventory.view', {
      data: Joi.object({ kind: Joi.string().valid('PARENT_LABEL', 'UNIT', 'VENDOR_BARCODE', 'GTIN', 'GS1'), code: Joi.string(), variantId: id, batchId: id.allow(null), units: Joi.number() }).unknown(true),
      description: 'Parent label → unit QR → vendor barcode map → GS1 / GTIN / SKU.',
    }),
    maps: d('Vendor barcode maps (02.65)', 'inventory.view', { data: Joi.array().items(map), paginated: true }),
    mapCreate: d('Map a vendor barcode', 'labels.manage', { status: 201, data: map, errors: [409, 422], description: 'One ACTIVE map per barcode (409 BARCODE_MAPPED).' }),
    mapUpdate: d('Change a vendor barcode map', 'labels.manage', { data: map, errors: [404, 409, 422], description: IF_VERSION }),
    mapRetire: d('Retire a vendor barcode map', 'labels.manage', { data: map, errors: [404, 409, 422], description: IF_VERSION }),
  };
};
