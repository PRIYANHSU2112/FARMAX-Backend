import Joi from 'joi';

import { ADMIN_VENDORS_TAG, AUTH_ADMIN, AUTH_VENDOR, VENDOR_PORTAL_TAG, docOf } from '../../docs/shared.js';

const staff = docOf(ADMIN_VENDORS_TAG, AUTH_ADMIN);
const vdoc = docOf(VENDOR_PORTAL_TAG, AUTH_VENDOR);
const PORTAL = 'vendor_portal.liquidation';
const MONEY = Joi.string().example('1250.00').description('₹');
const TOOL = Joi.string().valid('FLASH_SALE', 'COMBO', 'BXGY', 'TERRITORY_EVENT', 'YEAR_END');
const STATE = Joi.string().valid('PENDING_APPROVAL', 'SCHEDULED', 'LIVE', 'PAUSED', 'REJECTED', 'ENDED');
const MANUAL = 'Nothing goes live on its own: every proposal waits for FarmX staff to approve it by hand.';

const tier = Joi.object({
  tier: Joi.number().integer().valid(1, 2, 3),
  daysToExpiry: Joi.number().integer(),
  discountPct: Joi.number(),
  minPct: Joi.number().description('Agreed guardrail'),
  maxPct: Joi.number().description('Agreed guardrail'),
});
const batch = Joi.object({
  batchId: Joi.string().example('0193…:0192…').description('`<batchId>:<warehouseId>`; send it back as batchId'),
  batch: Joi.string(),
  sku: Joi.string(),
  item: Joi.string(),
  pack: Joi.string(),
  category: Joi.string(),
  node: Joi.string(),
  variantId: Joi.string(),
  units: Joi.number().integer().description('Sellable now'),
  onHand: Joi.number().integer(),
  daysToExpiry: Joi.number().integer(),
  daysSinceReceipt: Joi.number().integer(),
  offtakePerWeek: Joi.number(),
  tier: Joi.number().integer().valid(0, 1, 2, 3),
  price: MONEY,
  projectedWriteOff: MONEY,
  recommendedTool: Joi.string().valid('FLASH_SALE', 'COMBO', 'BXGY', 'DAY_180').allow(null),
  locked: Joi.string().valid('EXPIRED', 'QUARANTINED').allow(null),
  nextTierOn: Joi.string().allow(null).description('Day the batch moves to the next tier (within 7 days)'),
});
const category = Joi.object({
  category: Joi.string(),
  label: Joi.string(),
  tiers: Joi.array().items(tier),
  agreed: Joi.boolean().description('false = guardrail defaults in force'),
  pendingApproval: Joi.boolean(),
  pendingChange: Joi.object({ changeId: Joi.string(), changeNo: Joi.string(), deep: Joi.boolean(), tiers: Joi.array().items(tier), requestedAt: Joi.date() }).allow(null),
});
const programmeRow = Joi.object({
  programmeId: Joi.string(),
  programmeNo: Joi.string().example('LIQ-2612-00001'),
  name: Joi.string(),
  tool: TOOL,
  state: STATE,
  from: Joi.string(),
  to: Joi.string(),
  units: Joi.number().integer().description('Units offered'),
  unitsSold: Joi.number().integer(),
  soldStatus: Joi.string().valid('OK', 'NOT_AVAILABLE'),
  discountPct: Joi.number().allow(null),
  approver: Joi.string(),
  version: Joi.number().integer(),
});
const programme = programmeRow.keys({
  discountGiven: MONEY.allow(null),
  batches: Joi.array().items(Joi.object({ batchId: Joi.string(), batch: Joi.string(), item: Joi.string(), units: Joi.number().integer(), discountPct: Joi.number() })),
  territories: Joi.array().items(Joi.string()),
  config: Joi.object().unknown(),
  simulation: Joi.object().unknown().allow(null),
  note: Joi.string().allow(null),
  vendorId: Joi.string(),
  promotionId: Joi.string().allow(null),
  requestedAt: Joi.date(),
  decidedAt: Joi.date().allow(null),
});
const staffProgramme = programmeRow.keys({ vendorId: Joi.string(), requestedAt: Joi.date() });
const simulation = Joi.object({
  farmerPrice: MONEY,
  farmxFee: MONEY,
  floor: MONEY,
  vendorReceipt: MONEY,
  belowFloor: Joi.boolean(),
  insideGuardrail: Joi.boolean(),
  feeBasis: Joi.string().description('COMMISSION / RATE from your settlement term; NOT_AVAILABLE without one'),
  discountPct: Joi.number(),
  separately: Joi.object({ farmerPrice: MONEY, vendorReceipt: MONEY }).allow(null),
});
const created = Joi.object({ programmeId: Joi.string(), programmeNo: Joi.string(), state: Joi.string().valid('PENDING_APPROVAL'), approver: Joi.string() });
const suggestion = Joi.object({
  suggestionId: Joi.string(),
  slow: Joi.object({ batchId: Joi.string(), item: Joi.string(), pack: Joi.string(), daysToExpiry: Joi.number().integer(), price: MONEY }),
  fast: Joi.object({ sku: Joi.string(), item: Joi.string(), pack: Joi.string(), offtakePerWeek: Joi.number(), price: MONEY }),
});
const pool = Joi.object({
  rows: Joi.array().items(Joi.object({ batchId: Joi.string(), item: Joi.string(), batch: Joi.string(), node: Joi.string(), units: Joi.number().integer(), discountPct: Joi.number(), valueAtEventPrice: MONEY })),
  totalValue: MONEY,
  vendorFundedCost: MONEY,
});
const period = Joi.object({
  periodId: Joi.string().example('CAL-2026'),
  label: Joi.string(),
  kind: Joi.string().valid('CALENDAR', 'FISCAL'),
  from: Joi.string(),
  to: Joi.string(),
  planBy: Joi.string(),
  state: Joi.string().valid('OPEN', 'PENDING', 'BOOKED'),
  flaggedStockValue: MONEY,
  skus: Joi.array().items(Joi.object({ sku: Joi.string(), item: Joi.string(), pack: Joi.string(), units: Joi.number().integer(), stackingCapPct: Joi.number() })),
});
const lot = Joi.object({
  lotId: Joi.string().description('`<batchId>:<warehouseId>`'),
  item: Joi.string(),
  sku: Joi.string().allow(null),
  batch: Joi.string(),
  node: Joi.string(),
  units: Joi.number().integer(),
  value: MONEY,
  receivedAt: Joi.date(),
  challanDate: Joi.string().description('D-84: date of your delivery challan; the six months count from it'),
  returnBy: Joi.string().description('FarmX sends the unsold units back by this day (10 days before the limit)'),
  dueOn: Joi.string().description('6-month return date'),
  graceEndsAt: Joi.date(),
  decision: Joi.string().valid('RETURN', 'DESTROY', 'EXTEND').allow(null).description('EXTEND = old choice, no longer possible: choose again'),
  decisionStatus: Joi.string().valid('SUBMITTED', 'APPROVED', 'EXECUTED', 'REJECTED').allow(null),
  rtvId: Joi.string().allow(null),
});
const lotDetail = lot.keys({
  storagePerDay: MONEY,
  options: Joi.array().items(Joi.object({ choice: Joi.string(), fee: MONEY.allow(null).description('null = quoted by FarmX'), detail: Joi.string() })),
  note: Joi.string().allow(null),
  reason: Joi.string().allow(null),
  documentNo: Joi.string().allow(null),
  documents: Joi.array().items(Joi.object({ kind: Joi.string().valid('RETURN_PROPOSAL', 'CHALLAN', 'EWAY_BILL'), url: Joi.string().allow(null) })),
  version: Joi.number().integer().allow(null),
});
const report = Joi.object({
  from: Joi.string(),
  to: Joi.string(),
  unitsCleared: Joi.number().integer(),
  valueCleared: MONEY,
  realisedDiscountPct: Joi.number(),
  writeOffAvoided: MONEY.description('Cleared stock at list price'),
  fees: MONEY,
  byTool: Joi.array().items(Joi.object({ tool: TOOL, value: MONEY })),
  feeRows: Joi.array().items(Joi.object({ type: Joi.string(), amount: MONEY })),
  status: Joi.string().valid('OK', 'NOT_AVAILABLE'),
});
const change = Joi.object({
  changeId: Joi.string(),
  changeNo: Joi.string().example('LDC-2612-00001'),
  vendorId: Joi.string(),
  categoryId: Joi.string(),
  tiers: Joi.array().items(tier),
  before: Joi.array().items(tier).allow(null),
  deep: Joi.boolean().description('Tier 3 changed: needs liquidation.approve_deep'),
  approver: Joi.string(),
  status: Joi.string().valid('PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN'),
  note: Joi.string().allow(null),
  requestedAt: Joi.date(),
  decidedAt: Joi.date().allow(null),
  reason: Joi.string().allow(null),
  version: Joi.number().integer(),
});
const decision = Joi.object({
  decisionId: Joi.string(),
  vendorId: Joi.string(),
  lotId: Joi.string(),
  batchId: Joi.string(),
  warehouseId: Joi.string(),
  variantId: Joi.string(),
  units: Joi.number().integer(),
  choice: Joi.string().valid('RETURN', 'DESTROY', 'EXTEND').description('EXTEND = old rows only'),
  extendDays: Joi.number().integer().allow(null).description('old EXTEND rows only'),
  note: Joi.string().allow(null),
  status: Joi.string().valid('SUBMITTED', 'APPROVED', 'EXECUTED', 'REJECTED'),
  requestedAt: Joi.date(),
  decidedAt: Joi.date().allow(null),
  reason: Joi.string().allow(null),
  documentNo: Joi.string().allow(null),
  executedAt: Joi.date().allow(null),
  version: Joi.number().integer(),
});

export const LIQUIDATION_DOCS = {
  batches: vdoc('Flagged batches', 'Your batches on the expiry ladder, locked (expired / quality hold), at 150+ days since receipt or with a projected write-off; riskiest first. `nextCursor` is an offset.', PORTAL, Joi.array().items(batch), { paginated: true }),
  ladder: vdoc('Expiry discount ladder', 'Per category: the tiers in force (your approved ladder, else the guardrail defaults) and any change waiting for approval.', PORTAL, Joi.array().items(category), { errors: [403] }),
  putLadder: vdoc('Propose ladder changes', `One change per category that differs; a newer proposal replaces the pending one. Days fall Tier 1 → 3 and % stays inside each guardrail (422). A Tier 3 change goes to the category manager. ${MANUAL}`, PORTAL, Joi.object({ changes: Joi.array().items(Joi.object({ category: Joi.string(), changeNo: Joi.string(), deep: Joi.boolean() })), ladder: Joi.array().items(category) }), { write: true, errors: [422] }),
  programmes: vdoc('Programmes', 'Newest first. SCHEDULED / LIVE / ENDED follow the dates once approved; units sold come from order redemptions (`soldStatus` NOT_AVAILABLE when that read fails).', PORTAL, Joi.array().items(programmeRow), { paginated: true }),
  programme: vdoc('One programme', 'With its batches, the simulation it was approved on and the decision note.', PORTAL, programme, { errors: [404] }),
  pause: vdoc('Pause a programme', 'LIVE → PAUSED: the offer stops at checkout. 409 BAD_STATUS otherwise.', PORTAL, programmeRow, { write: true }),
  resume: vdoc('Resume a programme', 'PAUSED (still inside its dates) → running again. 409 BAD_STATUS otherwise.', PORTAL, programmeRow, { write: true }),
  simulate: vdoc('Simulate a markdown', 'Per unit (per bundle for COMBO / BXGY): farmer price, FarmX fee (your settlement term), floor (deepest Tier 3 price), what you receive, and whether it sits inside the guardrail. Nothing is saved.', PORTAL, simulation, { errors: [404, 422] }),
  flash: vdoc('Propose a flash sale', `A % off one batch for up to 60 days, ending by its expiry. 409 BATCH_LOCKED / NO_STOCK / BELOW_FLOOR. Above the Tier 2 ceiling the category manager decides. ${MANUAL}`, PORTAL, created, { status: 201, write: true }),
  suggestions: vdoc('Combo suggestions', 'Up to 10: a slow flagged batch paired with your fastest-moving other SKU (same category first).', PORTAL, Joi.array().items(suggestion), { errors: [403] }),
  combo: vdoc('Propose a combo', `One flagged batch + one fast SKU at a bundle price below the two bought separately. Always decided by the category manager. ${MANUAL}`, PORTAL, created, { status: 201, write: true }),
  bxgy: vdoc('Propose buy-X-get-Y', `Free units come from the flagged batch only; optional per-farm cap. ${MANUAL}`, PORTAL, created, { status: 201, write: true }),
  pool: vdoc('Territory pool preview', 'Flagged, sellable stock at the nodes serving the districts, each at its ladder %, with the value at event price and the cost you fund.', PORTAL, pool, { errors: [422] }),
  territory: vdoc('Propose a territory clearance event', `The pool for the districts (≤ 50 products), each at its ladder %. Always decided by the category manager. 409 NO_STOCK. ${MANUAL}`, PORTAL, created, { status: 201, write: true }),
  yearEnd: vdoc('Year-end calendar', 'The next calendar (December) and fiscal (March) year-end windows: plan-by date (14 days before), booked state, and stock expiring within 90 days after the window.', PORTAL, Joi.array().items(period), { errors: [403] }),
  yearEndSale: vdoc('Book a year-end sale', `Per-SKU % within the 40% stacking cap, ≤ 5 different discounts. 409 ALREADY_BOOKED / PLAN_BY_PASSED. ${MANUAL}`, PORTAL, created, { status: 201, write: true }),
  day180: vdoc('Day-180 lots', 'Sale-or-return lots due back within 30 days (or past due), with the grace clock (15 days) and your decision. `nextCursor` is an offset.', PORTAL, Joi.array().items(lot), { paginated: true }),
  day180One: vdoc('One day-180 lot', 'Return / destroy with what each costs you (the six months cannot be extended), storage per day after grace, and the papers (`url` null until they can be streamed; the document number shows once done).', PORTAL, lotDetail, { errors: [404] }),
  day180Decide: vdoc('Decide a day-180 lot', `RETURN or DESTROY; submit or change it until FarmX decides (409 BAD_STATUS after). ${MANUAL}`, PORTAL, lotDetail, { write: true }),
  report: vdoc('Liquidation report', 'Approved programmes overlapping the range: units and value cleared, realised discount, write-off avoided (cleared stock at list price), by tool. Fees show in Settlements → deductions.', PORTAL, report, { errors: [422] }),

  changes: staff('Ladder change queue', 'Vendor ladder proposals, newest first; filter status / vendor.', 'liquidation.view', Joi.array().items(change), { paginated: true }),
  change: staff('One ladder change', 'Before / after tiers.', 'liquidation.view', change, { errors: [404] }),
  approveChange: staff('Approve a ladder change', 'PENDING → APPROVED; the tiers go into force. A Tier 3 (`deep`) change needs liquidation.approve_deep (403). Approver ≠ requester.', 'liquidation.approve', change, { write: true }),
  rejectChange: staff('Reject a ladder change', 'PENDING → REJECTED with the reason the vendor reads.', 'liquidation.approve', change, { write: true }),
  queue: staff('Programme queue', 'Vendor programmes, newest first; filter stored state (PENDING_APPROVAL for the approval desk) / vendor / tool.', 'liquidation.view', Joi.array().items(staffProgramme), { paginated: true }),
  adminProgramme: staff('One programme', 'As the vendor sees it, with the vendor id and promotion.', 'liquidation.view', programme, { errors: [404] }),
  approve: staff('Approve a programme', 'PENDING_APPROVAL → APPROVED: the order-service promotions are created and switched on first (409 from pricing, e.g. PROMO_OVERLAP, is passed on and nothing stays live). COMBO, TERRITORY_EVENT and deep discounts need liquidation.approve_deep. 409 PROGRAMME_EXPIRED after the end date.', 'liquidation.approve', programme, { write: true }),
  reject: staff('Reject a programme', 'PENDING_APPROVAL → REJECTED with the reason the vendor reads.', 'liquidation.approve', programme, { write: true }),
  end: staff('End a programme', 'APPROVED / PAUSED → ENDED early with a reason; the promotions are archived.', 'liquidation.approve', programme, { write: true }),
  decisions: staff('Day-180 decision queue', 'Vendor return / destroy decisions; filter status / vendor.', 'liquidation.view', Joi.array().items(decision), { paginated: true }),
  decision: staff('One day-180 decision', '', 'liquidation.view', decision, { errors: [404] }),
  approveDecision: staff('Approve a day-180 decision', 'SUBMITTED → APPROVED. 409 NO_EXTENSION for an old EXTEND choice: goods on sale or return may not stay longer than six months.', 'liquidation.approve', decision, { write: true }),
  rejectDecision: staff('Reject a day-180 decision', 'SUBMITTED → REJECTED with the reason; the vendor can choose again.', 'liquidation.approve', decision, { write: true }),
  execute: staff('Record a day-180 execution', 'APPROVED RETURN / DESTROY → EXECUTED with the RTV or destruction certificate number, once the warehouse has done it. Not by the approver (403).', 'liquidation.approve', decision, { write: true }),
};
