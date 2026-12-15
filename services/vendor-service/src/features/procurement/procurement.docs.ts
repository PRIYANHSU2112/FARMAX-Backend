import Joi from 'joi';

import { ADMIN_VENDORS_TAG, AUTH_ADMIN, AUTH_VENDOR, VENDOR_PORTAL_TAG, docOf } from '../../docs/shared.js';

import { DOC_TYPES, LINE_STATES, QUOTATION_STATUSES } from './procurement.rules.js';

const staff = docOf(ADMIN_VENDORS_TAG, AUTH_ADMIN);
const vdoc = docOf(VENDOR_PORTAL_TAG, AUTH_VENDOR);
const MONEY = Joi.string().allow(null).example('1250.00').description('₹');
const MATCH = Joi.string().valid('WAITING', 'MATCHED', 'WITHIN_TOLERANCE', 'VARIANCE');
const FILE = { 'Content-Type': { description: 'The paper (PDF or image)' } };

const rate = Joi.object({
  rateId: Joi.string().example('VAG-2612-00001/r3'),
  agreementId: Joi.string(),
  agreementNo: Joi.string(),
  variantId: Joi.string().allow(null),
  sku: Joi.string().allow(null),
  item: Joi.string(),
  pack: Joi.string().allow(null),
  rate: MONEY.description('₹ excl. GST (locked)'),
  unit: Joi.string(),
  effectiveFrom: Joi.string(),
  effectiveTo: Joi.string().allow(null),
  inForce: Joi.boolean(),
  quotable: Joi.boolean().description('In force today and tied to an active SKU'),
});
const quotationRow = Joi.object({
  quotationId: Joi.string(),
  number: Joi.string().example('VQT-2612-00004'),
  vendorId: Joi.string(),
  source: Joi.string().valid('MANUAL', 'FORECAST'),
  status: Joi.string().valid(...QUOTATION_STATUSES),
  lineCount: Joi.number().integer(),
  value: MONEY.description('Kept lines, ₹ excl. GST'),
  validUntil: Joi.string(),
  warehouseId: Joi.string().allow(null),
  requiredBy: Joi.string().allow(null),
  createdAt: Joi.date(),
  submittedAt: Joi.date().allow(null),
  decidedAt: Joi.date().allow(null),
  poId: Joi.string().allow(null),
  poRequestNo: Joi.string().allow(null),
  poPending: Joi.boolean().description('Accepted; the warehouse PO draft is being made'),
  version: Joi.number().integer(),
});
const quotation = quotationRow.keys({
  note: Joi.string().allow(null).description('Why FarmX returned / rejected it'),
  vendorNote: Joi.string().allow(null),
  ladders: Joi.array().items(Joi.string()),
  lines: Joi.array().items(
    Joi.object({
      lineId: Joi.string(),
      variantId: Joi.string(),
      sku: Joi.string().allow(null),
      item: Joi.string(),
      pack: Joi.string().allow(null),
      unit: Joi.string(),
      suggestedQty: Joi.number().integer().allow(null),
      quantity: Joi.number().integer(),
      saleOrReturn: Joi.boolean(),
      ladder: Joi.string().allow(null),
      rate: MONEY,
      amount: MONEY,
      state: Joi.string().valid(...LINE_STATES),
    }),
  ),
});
const poRow = Joi.object({
  poId: Joi.string(),
  number: Joi.string().example('PO-2612-0042'),
  requestNo: Joi.string(),
  node: Joi.string().allow(null),
  status: Joi.string().description('PREPARING · AWAITING_APPROVAL · APPROVED · DISPATCHED · PARTIALLY_RECEIVED · RECEIVED · CLOSED · CANCELLED · REJECTED'),
  approvalsDone: Joi.number().integer(),
  approvalsNeeded: Joi.number().integer(),
  docsReady: Joi.number().integer(),
  docsNeeded: Joi.number().integer(),
  nextBlocker: Joi.string().allow(null),
  match: MATCH,
  value: MONEY.description('PO total incl. GST'),
  orderedUnits: Joi.number().integer(),
  dispatchedUnits: Joi.number().integer(),
  acceptedUnits: Joi.number().integer(),
  requiredBy: Joi.string().allow(null),
  createdAt: Joi.string(),
});
const dispatch = Joi.object({
  dispatchId: Joi.string(),
  dispatchNo: Joi.string().example('VDS-2612-00011'),
  status: Joi.string().valid('PENDING', 'SENT', 'FAILED').description('PENDING = the warehouse has not taken it yet (retried); FAILED = refused (see problem; papers back on the PO)'),
  vehicleNo: Joi.string(),
  driverName: Joi.string(),
  driverMobile: Joi.string(),
  loggerId: Joi.string().allow(null),
  etaAt: Joi.date(),
  units: Joi.number().integer(),
  value: MONEY,
  createdAt: Joi.date(),
  sentAt: Joi.date().allow(null),
  problem: Joi.string().allow(null),
});
const po = Joi.object({
  poId: Joi.string(),
  number: Joi.string(),
  status: Joi.string(),
  deliveryFrom: Joi.string().allow(null),
  deliveryTo: Joi.string().allow(null),
  coldChain: Joi.string().allow(null),
  approver: Joi.string().allow(null),
  note: Joi.string().allow(null),
  lines: Joi.array().items(
    Joi.object({
      lineId: Joi.string(),
      sku: Joi.string().allow(null),
      item: Joi.string(),
      pack: Joi.string().allow(null),
      batchExpectation: Joi.string(),
      qty: Joi.number().integer(),
      dispatchedQty: Joi.number().integer(),
      remainingQty: Joi.number().integer(),
      receivedQty: Joi.number().integer(),
      acceptedQty: Joi.number().integer(),
      rate: MONEY,
      taxPct: Joi.number().allow(null),
      amount: MONEY,
      saleOrReturn: Joi.boolean(),
      coldChain: Joi.boolean(),
    }),
  ),
  dispatches: Joi.array().items(dispatch),
}).unknown(true);
const paper = Joi.object({
  documentId: Joi.string().allow(null),
  type: Joi.string().valid(...DOC_TYPES),
  label: Joi.string(),
  status: Joi.string().valid('MISSING', 'UPLOADED', 'ACCEPTED', 'REJECTED'),
  required: Joi.boolean(),
  docNo: Joi.string().allow(null),
  amount: MONEY,
  validUntil: Joi.string().allow(null),
  fileName: Joi.string().allow(null),
  uploadedAt: Joi.date().allow(null),
  reason: Joi.string().allow(null),
});
const papers = Joi.object({
  items: Joi.array().items(paper).description('Papers for the next dispatch'),
  complete: Joi.boolean(),
  missing: Joi.array().items(Joi.string().valid(...DOC_TYPES)),
  hint: Joi.string(),
  dispatches: Joi.array().items(Joi.object({ dispatchId: Joi.string(), dispatchNo: Joi.string(), status: Joi.string(), items: Joi.array().items(paper) })),
});
const match = Joi.object({
  tolerancePct: Joi.number(),
  state: MATCH,
  amounts: Joi.object({ proforma: MONEY, expected: MONEY, variance: MONEY, state: MATCH }),
  lines: Joi.array().items(
    Joi.object({
      lineId: Joi.string(),
      item: Joi.string(),
      poQty: Joi.number().integer(),
      grnQty: Joi.number().integer().allow(null),
      invoiceQty: Joi.number().integer().allow(null),
      poRate: MONEY,
      invoiceRate: MONEY,
      tolerancePct: Joi.number(),
      variance: MONEY,
      state: MATCH,
    }).unknown(true),
  ),
});

const COVER = '409 LICENCE_NOT_COVERED when your licences do not cover an SKU’s category today (stock already received stays sellable); 409 VENDOR_NOT_ACTIVE for a suspended vendor.';

export const PROCUREMENT_DOCS = {
  rateCard: vdoc('Rate card', 'Rates of your ACTIVE agreements, effective-dated and locked (₹ excl. GST). Only `quotable` rates go on a quotation.', 'vendor_portal.procurement', Joi.array().items(rate), { errors: [403] }),
  quotations: vdoc('Quotations', 'Newest first; filter status.', 'vendor_portal.procurement', Joi.array().items(quotationRow), { paginated: true }),
  create: vdoc('Create a quotation', `Without \`lines\`: one SUGGESTED line per quotable SKU your licences cover (decide each, then submit). With lines: rates from the rate card, ACCEPTED. 409 NO_RATES when nothing can be quoted. ${COVER}`, 'vendor_portal.procurement', quotation, { status: 201, write: true, errors: [409, 422] }),
  quotation: vdoc('One quotation', 'With its lines.', 'vendor_portal.procurement', quotation, { errors: [404] }),
  update: vdoc('Edit a quotation', 'DRAFT or RETURNED only: accept / amend / remove lines (a kept line needs quantity ≥ 1), node, validity, note. Rates never change here.', 'vendor_portal.procurement', quotation, { write: true }),
  submit: vdoc('Submit a quotation', `DRAFT / RETURNED → SUBMITTED. 409 LINES_UNDECIDED (a suggested line left), NO_LINES, QUOTATION_EXPIRED, RATE_CHANGED (a rate ended or changed: re-add the line). ${COVER}`, 'vendor_portal.procurement', quotation, { write: true }),
  withdraw: vdoc('Withdraw a quotation', 'DRAFT / SUBMITTED / RETURNED → WITHDRAWN with a reason (before FarmX decides).', 'vendor_portal.procurement', quotation, { write: true }),
  orders: vdoc('Purchase orders', 'Your POs (FarmX procurement requests): approvals, papers ready for the next dispatch, the next blocker, three-way match state.', 'vendor_portal.procurement', Joi.array().items(poRow), { paginated: true }),
  order: vdoc('One purchase order', 'Lines (qty, dispatched, open, received, rate, GST), node, delivery window, cold chain, approver and your dispatches.', 'vendor_portal.procurement', po, { errors: [404] }),
  documents: vdoc('PO papers', 'Checklist for the next dispatch (proforma + challan always; goods-on-approval note for sale-or-return; e-way bill over ₹50,000) and the papers of each dispatch with the gate result.', 'vendor_portal.procurement', papers, { errors: [404] }),
  upload: vdoc('Upload a PO paper', 'For the next dispatch (replaces the same type while pending). Proforma: number + total incl. GST; e-way bill: number + valid-through date. 409 PO_NOT_OPEN before approval.', 'vendor_portal.procurement', papers, { status: 201, write: true, errors: [404, 409, 422] }),
  file: vdoc('PO paper file', 'Streams one of your papers.', 'vendor_portal.procurement', undefined, { errors: [404], headers: FILE }),
  dispatch: vdoc('Dispatch against a PO', `All open quantity, or \`lines\`. Locked until the papers for this load are in (409 DOCUMENTS_INCOMPLETE, EWAY_BILL_EXPIRED); cold-chain SKUs need the logger. 409 OVER_PO_QTY, NOTHING_TO_DISPATCH, PO_NOT_OPEN, PO_NOT_PRICED. ${COVER} The warehouse gets an ASN with the papers; status PENDING until it does.`, 'vendor_portal.procurement', dispatch, { status: 201, write: true, errors: [404, 409, 422] }),
  match: vdoc('Three-way match', 'PO vs GRN (accepted) vs invoiced (dispatched) per SKU, plus the proforma total vs the expected value; tolerance 2 %.', 'vendor_portal.procurement', match, { errors: [404] }),
  adminQuotations: staff('Vendor quotations (desk)', 'Filter vendor and status (SUBMITTED = waiting for a decision).', 'procurement.view', Joi.array().items(quotationRow), { paginated: true }),
  adminQuotation: staff('One vendor quotation', 'With its lines.', 'procurement.view', quotation, { errors: [404] }),
  accept: staff('Accept a quotation', 'SUBMITTED → ACCEPTED and a warehouse PO draft (sourceRef vq:<id>) with the node and date set here; you are its maker, so someone else submits and approves it. A warehouse refusal undoes the accept; unreachable = poPending (retried). 409 QUOTATION_EXPIRED / LICENCE_NOT_COVERED.', 'procurement.manage', quotation, { write: true }),
  returnQ: staff('Return a quotation to the vendor', 'SUBMITTED → RETURNED with the reason the vendor reads; the vendor edits and submits again.', 'procurement.manage', quotation, { write: true }),
  reject: staff('Reject a quotation', 'SUBMITTED → REJECTED with the reason the vendor reads.', 'procurement.manage', quotation, { write: true }),
  adminRateCard: staff('Vendor rate card', 'Rates of the vendor’s ACTIVE agreements.', 'procurement.view', Joi.array().items(rate), { errors: [422] }),
  adminOrders: staff('Vendor purchase orders', 'One vendor’s POs as the vendor sees them (papers, blocker, match).', 'procurement.view', Joi.array().items(poRow), { paginated: true }),
  adminOrder: staff('One vendor purchase order', 'Lines and dispatches.', 'procurement.view', po, { errors: [404] }),
  adminDocuments: staff('Vendor PO papers', 'Checklist and dispatch papers.', 'procurement.view', papers, { errors: [404] }),
  adminFile: staff('Vendor PO paper file', 'Streams the file.', 'procurement.view', undefined, { errors: [404], headers: FILE }),
  adminMatch: staff('Vendor PO three-way match', 'PO vs GRN vs proforma.', 'procurement.view', match, { errors: [404] }),
};
