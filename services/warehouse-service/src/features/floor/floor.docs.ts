import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { IF_VERSION, staffDoc, wmsDoc } from '../../docs/shared.js';
import type { Audience } from '../../middleware/guards.js';

export const PUTAWAY_AREA = 'Put-away';
export const MOVES_AREA = 'Replenishment & bin transfer';
export const STORAGE_FLOOR_AREA = 'Storage floor';
export const ADMIN_STRATEGY_TAG = 'Admin Warehouse Put-away Strategy';

const id = Joi.string().example('01940000-0000-7000-8000-000000000001');
const binRef = Joi.object({ id, code: Joi.string().allow(null).example('A-01-03') }).allow(null);
const COMPAT =
  'Every bin passes the shared compatibility check first: zone temperature class, zone categories, secure zone for Schedule H1 / X, food grade, hazard, ENFORCED storage rules (segregation), bin purpose / type, fixed SKU, capacity in units, kg and m³ (stock in the bin + open allocations), freeze and open bin exceptions. Non-capacity failures → 422 INCOMPATIBLE_BIN; capacity only → 409 INSUFFICIENT_CAPACITY; both with `reasons[]`.';

const task = Joi.object({
  id,
  taskNo: Joi.string().example('PA-2612-0014'),
  kind: Joi.string().valid('PUTAWAY', 'REPLENISH', 'BIN_TRANSFER'),
  warehouseId: id,
  cnNo: Joi.string().allow(null).example('CN-2612-0041'),
  grnNo: Joi.string().allow(null).example('GRN-2612-0009'),
  dueAt: Joi.string().allow(null),
  overdue: Joi.boolean(),
  note: Joi.string().allow(null),
  receiptId: id.allow(null),
  lineNo: Joi.number().integer().allow(null),
  product: Joi.object({
    variantId: id,
    sku: Joi.string().allow(null),
    name: Joi.string().allow(null),
    packLabel: Joi.string().allow(null),
    imageUrl: Joi.string().allow(null),
  }),
  batch: Joi.object({
    id,
    batchNo: Joi.string().allow(null).example('LF2608'),
    expiry: Joi.string().allow(null),
  }),
  qty: Joi.number().integer().example(240),
  scannedQty: Joi.number().integer(),
  movedQty: Joi.number().integer(),
  storageClass: Joi.string().example('CC_REF'),
  coldChain: Joi.boolean(),
  priority: Joi.string().valid('LOW', 'NORMAL', 'HIGH', 'URGENT'),
  status: Joi.string().valid(
    'OPEN',
    'ASSIGNED',
    'IN_PROGRESS',
    'PENDING_APPROVAL',
    'DONE',
    'CANCELLED',
  ),
  stepLabel: Joi.string().example('Ready to scan'),
  assignee: Joi.object({ id, name: Joi.string().allow(null) }).allow(null),
  sourceBin: binRef,
  destBin: binRef,
  allocatedBin: binRef,
  usedAlternate: Joi.boolean(),
  binVerified: Joi.boolean(),
  createdAt: Joi.string(),
  startedAt: Joi.string().allow(null),
  completedAt: Joi.string().allow(null),
  version: Joi.number().integer(),
}).meta({ className: 'WmsFloorTask' });

const offer = Joi.object({
  bin: Joi.object({
    id,
    code: Joi.string(),
    path: Joi.string().example('Cold Room › C-01 › C-01-03'),
    binType: Joi.string(),
    zone: Joi.object(),
  }),
  checks: Joi.array().items(
    Joi.object({ key: Joi.string().example('TEMPERATURE'), ok: Joi.boolean() }),
  ),
  before: Joi.object({ units: Joi.number(), kg: Joi.number(), m3: Joi.number() }),
  after: Joi.object({
    units: Joi.number(),
    kg: Joi.number().allow(null),
    m3: Joi.number().allow(null),
  }),
  max: Joi.object({ units: Joi.number().allow(null), kg: Joi.number(), m3: Joi.number() }),
  occupiedPctAfter: Joi.number().allow(null).example(72.5),
  strategy: Joi.string().allow(null).example('FEFO_CONSOLIDATION'),
  availableBefore: Joi.number().allow(null),
  required: Joi.number().integer(),
  remainingAfter: Joi.number().allow(null),
  tempAllowed: Joi.array().items(Joi.string()),
}).meta({ className: 'WmsPutawayBinOffer' });

const approval = Joi.object({
  id,
  approvalNo: Joi.string().example('OVR-2612-0003'),
  type: Joi.string().valid('OVERRIDE', 'DEVIATION'),
  status: Joi.string().valid('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'),
  binId: id,
  reasonCode: Joi.string(),
  note: Joi.string().allow(null),
  requestedBy: id,
  requestedAt: Joi.string(),
  decidedBy: id.allow(null),
  decidedAt: Joi.string().allow(null),
  decisionNote: Joi.string().allow(null),
  task: Joi.object({ id, taskNo: Joi.string().allow(null), qty: Joi.number().allow(null) }),
  bin: Joi.object({ id, code: Joi.string().allow(null), zone: Joi.string().allow(null) }),
  approverPermission: Joi.string(),
}).meta({ className: 'WmsPutawayApproval' });

const card = Joi.object({
  sourceAvailable: Joi.number().integer(),
  destCurrent: Joi.number().integer(),
  destMin: Joi.number().integer().allow(null),
  destMax: Joi.number().integer().allow(null),
  afterQty: Joi.number().integer(),
});
const moveTask = task.keys({ card }).meta({ className: 'WmsFloorMoveTask' });

const strategy = Joi.object({
  warehouseId: id,
  version: Joi.number().integer(),
  auditNo: Joi.string().allow(null).example('RULE-2612-0002'),
  updatedBy: id.allow(null),
  updatedAt: Joi.string().allow(null),
  isDefault: Joi.boolean(),
  rules: Joi.array().items(
    Joi.object({
      type: Joi.string(),
      priority: Joi.number(),
      enabled: Joi.boolean(),
      params: Joi.object(),
      name: Joi.string(),
      condition: Joi.string(),
    }),
  ),
  catalogue: Joi.array().items(Joi.string()),
  note: Joi.string(),
}).meta({ className: 'WmsPutawayStrategy' });

const STRATEGY_TEXT =
  'Fixed catalogue: FIXED_BIN, FEFO_CONSOLIDATION, SAME_CLASS_TEMP, ZONE_RULES, NEAREST_EMPTY. Enabled rules order the compatible bins (priority 1 first); compatibility can never be bypassed. Saving issues a RULE- number.';

export const floorDocs = (aud: Audience) => {
  const p = (summary: string, perm: string, o: Parameters<typeof wmsDoc>[4] = {}) =>
    wmsDoc(aud, PUTAWAY_AREA, summary, perm, o);
  const m = (summary: string, perm: string, o: Parameters<typeof wmsDoc>[4] = {}) =>
    wmsDoc(aud, MOVES_AREA, summary, perm, o);
  const s = (summary: string, perm: string, o: Parameters<typeof wmsDoc>[4] = {}) =>
    wmsDoc(aud, STORAGE_FLOOR_AREA, summary, perm, o);
  return {
    // put-away
    list: p('Put-away queue (02.89 / 02.68)', 'inventory.view', {
      data: Joi.array().items(task),
      paginated: true,
      description:
        'Tasks come from the GRN (lines without labels) and label completion (labelled lines). Filters: status (or OPEN_ALL), storage class, CN, batch number, assignee, IST receipt day. D-78: `q` (task or CN number prefix), `grnNo`; `page` instead of `cursor` returns meta.total. "Pallet No." is Future (no pallet entity).',
    }),
    summary: p('Put-away summary chips', 'inventory.view', {
      data: Joi.object({
        awaiting: Joi.number(),
        coldStorage: Joi.number(),
        assigned: Joi.number(),
        readyToScan: Joi.number(),
        inProgress: Joi.number(),
        pendingApproval: Joi.number(),
        completed: Joi.number(),
        exceptions: Joi.number(),
        delta: Joi.object({
          previous: Joi.number(),
          changePct: Joi.number().allow(null),
          basis: Joi.string().valid('YESTERDAY'),
        }),
      }),
      description:
        'D-78: completed = finished today (IST), delta compares it with yesterday; exceptions = open tasks waiting for approval or past their dueAt.',
    }),
    create: p('Create a put-away task for a CN line', 'putaway.assign', {
      status: 201,
      data: task,
      errors: [404, 409, 422],
      description:
        'After a cancel: one live task per CN line (409 PUTAWAY_EXISTS). Normal tasks are created by the GRN / label completion.',
    }),
    detail: p('Put-away task (02.13)', 'inventory.view', {
      data: task.keys({
        temperature: Joi.object(),
        steps: Joi.array(),
        current: Joi.object(),
        claimedUnits: Joi.number(),
        scans: Joi.array(),
        approvals: Joi.array().items(approval),
      }),
      errors: [404],
      description:
        'Temperature = storage class range (live reading FUTURE, W10). Steps: scan items → choose bin → scan bin → confirm.',
    }),
    assign: p('Assign / prioritise (02.69)', 'putaway.assign', {
      data: task,
      errors: [404, 409, 422],
      description: `Assignee must be on the warehouse team (422 NOT_A_MEMBER); the picker is \`GET /fulfilment/operators\` (load per kind). An in-progress task is handed over only after \`floor.staleMinutes\` (30) idle (409 TASK_IN_PROGRESS); scans, unit claims and the allocation move with it. The assignee is notified (warehouse.user_notice.v1). D-78: \`dueAt\` (expected completion) and \`note\` may be set here (null clears). ${IF_VERSION}`,
    }),
    start: p('Start a task', 'inventory.receive', {
      data: task,
      errors: [404, 409],
      description: 'Locks the task to the caller (409 TASK_TAKEN when assigned to someone else).',
    }),
    cancel: p('Cancel a task', 'putaway.assign', {
      data: task,
      errors: [404, 409, 422],
      description:
        'Stock stays on the dock; unit claims and the bin allocation are freed; a pending override is cancelled. A new task can then be created for the line.',
    }),
    scan: p('Scan items (02.14 / 02.70–02.72)', 'inventory.receive', {
      data: Joi.object({
        scannedQty: Joi.number(),
        remaining: Joi.number(),
        added: Joi.number(),
        kind: Joi.string().valid('UNIT', 'PARENT', 'BATCH'),
        batch: Joi.object({ id, no: Joi.string(), expiry: Joi.string().allow(null) }),
      }),
      errors: [404, 409, 422],
      description:
        'Serialized batches: every unit QR (or an ACTIVE parent label = its units) must be scanned; each unit is claimed by one open task (409 UNIT_CLAIMED {taskNo}). Others: one scan of the batch number, GTIN, vendor barcode or SKU covers the line. MANUAL needs `reasonCode`. 422 QR_MISMATCH `mismatch`: UNKNOWN, WRONG_BATCH, WRONG_RECEIPT, ALREADY_STORED, EXCESS; 422 PARENT_BROKEN. Rate-limited.',
    }),
    suggest: p('Suggested bin (02.15)', 'inventory.receive', {
      data: offer,
      errors: [404, 409],
      description: `${COMPAT} The best compatible bin by the warehouse strategy (\`strategy\` = the rule that decided). Live bin temperature is FUTURE. 409 NO_COMPATIBLE_BIN.`,
    }),
    bins: p('Other compatible bins (02.73)', 'inventory.receive', {
      data: Joi.array().items(offer.keys({ rank: Joi.number() })),
      errors: [404],
      description:
        'Ranked compatible bins only. Choosing one that is not the first needs an override approval.',
    }),
    allocate: p('Allocate the suggested bin', 'inventory.receive', {
      data: task,
      errors: [404, 409, 422],
      description: `Locks the bin; its capacity is held while the task is open. Not the suggested bin → 409 APPROVAL_REQUIRED {suggestedBinId}. ${COMPAT}`,
    }),
    requestApproval: p('Request an override / deviation (02.74 / 02.77)', 'inventory.receive', {
      status: 201,
      data: approval,
      errors: [404, 409, 422],
      description:
        'OVR- PENDING; the task waits (PENDING_APPROVAL). The bin must still pass compatibility.',
    }),
    approvals: p('Override approvals (02.75)', 'inventory.view', {
      data: Joi.array().items(approval),
      paginated: true,
    }),
    approval: p('Override approval', 'inventory.view', { data: approval, errors: [404] }),
    approve: p('Approve an override', 'putaway.approve', {
      data: approval,
      errors: [404, 409, 422],
      description:
        'The requester may decide their own override. Re-checks the bin under its lock, allocates it to the task (usedAlternate) and tells the requester (warehouse.user_notice.v1 → notification-service → `/v1/notifications/stream`).',
    }),
    reject: p('Reject an override', 'putaway.approve', {
      data: approval,
      errors: [404, 409, 422],
      description: 'The task returns to IN_PROGRESS with no bin; the requester is told.',
    }),
    verifyBin: p('Scan / verify the bin (02.16 / 02.76–02.79)', 'inventory.receive', {
      data: task,
      errors: [404, 409, 422],
      description:
        'Every attempt is logged. Wrong bin → 422 BIN_MISMATCH {expected, actual, reasons[]} (reasons = why the scanned bin would not fit).',
    }),
    preview: p('Inventory effect (02.17)', 'inventory.receive', {
      data: Joi.object({
        bin: binRef,
        qty: Joi.number(),
        binUsedBefore: Joi.number(),
        binUsedAfter: Joi.number(),
        maxUnits: Joi.number().allow(null),
        onQcHold: Joi.number(),
        releasedInBin: Joi.number(),
        availableAfterQc: Joi.number(),
        statusAfter: Joi.string(),
      }),
      errors: [404, 409],
    }),
    confirm: p('Confirm put-away (02.84 / 02.85 / 02.80 / 02.81)', 'inventory.receive', {
      data: Joi.object({
        taskId: id,
        taskNo: Joi.string(),
        status: Joi.string(),
        at: Joi.string().allow(null),
        binId: id.allow(null),
        binCode: Joi.string().allow(null),
        qty: Joi.number(),
        qualityStatus: Joi.string().valid('QC_HOLD', 'AVAILABLE', 'MIXED'),
        usedAlternate: Joi.boolean(),
      }),
      errors: [404, 409, 422],
      description: `Idempotency-Key. Locks the bin, re-checks it, then moves the stock dock → bin (engine BIN_MOVE, status unchanged, ledger ref PA-). If the bin no longer fits, the allocation is dropped (choose again) and 422 / 409 returns. ${IF_VERSION}`,
    }),
    strategy: p('Put-away strategy (read)', 'inventory.view', {
      data: strategy,
      description: STRATEGY_TEXT,
    }),
    myTasks: p('My tasks today (01.04)', 'inventory.view', {
      data: Joi.object({ open: Joi.array(), doneToday: Joi.array(), future: Joi.object() }),
      description:
        'Pick + put-away + replenishment + bin transfer tasks assigned to the caller (open, and finished today IST). Cycle counts join with W13. D-75 06.M01: open PICK rows carry `firstLines` (first 3 lines in walking order: bin, zone, SKU, image, batch, expiry, pallet, remaining).',
    }),
    myStats: p('My shift stats (01.04)', 'inventory.view', {
      data: Joi.object({
        day: Joi.string(),
        assigned: Joi.number(),
        done: Joi.number(),
        completionPct: Joi.number(),
        byKind: Joi.object(),
        quota: Joi.any(),
        accuracyPct: Joi.any(),
        future: Joi.array(),
      }),
      description: 'Quota, accuracy, route map and device are FUTURE (W9 / W26).',
    }),
    // replenishment / bin transfer
    rpList: m('Replenishment tasks (02.103)', 'inventory.view', {
      data: Joi.array().items(moveTask),
      paginated: true,
    }),
    rpCreate: m('Create a replenishment task', 'floor.move', {
      status: 201,
      data: moveTask,
      errors: [404, 409, 422],
      description: `Idempotency-Key. Released (AVAILABLE) stock only; source = FEFO bin outside the destination; qty defaults to max − current. One open task per bin + SKU (409 REPLENISH_OPEN). A debounced job also raises tasks when a PICK_FACE bin drops below its min. ${COMPAT}`,
    }),
    rpGet: m('Replenishment task (02.104)', 'inventory.view', {
      data: moveTask.keys({ sourceScanned: Joi.boolean(), scans: Joi.array() }),
      errors: [404],
    }),
    rpScanSource: m('Scan the source bin (02.105)', 'floor.move', {
      data: moveTask,
      errors: [404, 409, 422],
      description: 'Serialized batches also send the unit codes taken (claimed; 409 UNIT_CLAIMED).',
    }),
    rpScanDest: m('Scan the destination bin (02.106)', 'floor.move', {
      data: moveTask,
      errors: [404, 409, 422],
    }),
    rpComplete: m('Complete a replenishment (02.107)', 'floor.move', {
      data: moveTask,
      errors: [404, 409, 422],
      description: `Idempotency-Key. Both bins locked; engine BIN_MOVE with ref RP-. ${COMPAT}`,
    }),
    rpCancel: m('Cancel a replenishment', 'floor.move', {
      data: moveTask,
      errors: [404, 409, 422],
    }),
    btList: m('Bin transfers (recent transfer log)', 'inventory.view', {
      data: Joi.array().items(moveTask),
      paginated: true,
      errors: [422],
      description: 'Newest first. `status` one or a comma list (OPEN_ALL = every open status); `from` / `to` = IST created days (max 92). `page` (with `total`) or `cursor`.',
    }),
    btCreate: m('Create a bin transfer (02.112)', 'floor.move', {
      status: 201,
      data: Joi.alternatives(moveTask, Joi.object({ lines: Joi.array().items(moveTask), remarks: Joi.string().allow(null) })),
      errors: [404, 409, 422],
      description: `Idempotency-Key. \`batchId\` + \`qty\` = one batch (returns the task); \`lines[]\` (≤ 20 batches of the same source bin) = one task per batch, all or none, returns \`{lines, remarks}\`. \`remarks\` is kept as the task note. Released stock from bin to bin. Destination failures → 422 INCOMPATIBLE_DESTINATION / 409 INSUFFICIENT_CAPACITY with reasons. ${COMPAT}`,
    }),
    btGet: m('Bin transfer (02.113)', 'inventory.view', {
      data: moveTask.keys({ sourceScanned: Joi.boolean(), scans: Joi.array() }),
      errors: [404],
    }),
    btScanSource: m('Bin transfer: scan source (02.110)', 'floor.move', {
      data: moveTask,
      errors: [404, 409, 422],
    }),
    btScanDest: m('Bin transfer: scan destination (02.111)', 'floor.move', {
      data: moveTask,
      errors: [404, 409, 422],
    }),
    btConfirm: m('Confirm a bin transfer (02.108 / 02.109)', 'floor.move', {
      data: moveTask,
      errors: [404, 409, 422],
      description: 'Idempotency-Key. Engine BIN_MOVE with ref BT-.',
    }),
    btCancel: m('Cancel a bin transfer', 'floor.move', { data: moveTask, errors: [404, 409, 422] }),
    // storage screens
    grid: s('Storage grid (02.88)', 'inventory.view', {
      data: Joi.object({
        warehouseId: id,
        summary: Joi.object(),
        zones: Joi.array(),
        asOf: Joi.string(),
        future: Joi.object(),
      }),
      errors: [404],
      description:
        'Zone chips (AMBIENT / COLD / RX_CAGE / QUARANTINE / HAZARD) → racks → bins {code, level, position, usedUnits, maxUnits, fillPct, state AVAILABLE | OCCUPIED | FULL | RESERVED | BLOCKED | FROZEN}. Summary = locations / occupied / available (03.50). `q` = bin code, SKU or batch. Cached 30 s (`fresh=true` skips). The isometric map is FUTURE.',
    }),
    bin: s('Bin details (02.92 / 02.94)', 'inventory.view', {
      data: Joi.object(),
      errors: [404],
      description:
        'Header + stock rows with quality state; batch modal = `GET /stock/batches/{id}`. D-78: each stock row carries `cnNo`, `grnNo` and `asnNo` of the newest consignment the batch came in on here (null for opening stock or transfers).',
    }),
    binHistory: s('Bin history (02.95)', 'inventory.view', {
      data: Joi.array(),
      paginated: true,
      errors: [404, 422],
      description:
        'Ledger rows of the bin (moves and status changes, refNo PA / RP / BT / CC). from + to required (≤ 92 days).',
    }),
    capacity: s('Bin capacity (02.93)', 'inventory.view', {
      data: Joi.object(),
      errors: [404],
      description:
        'Units / kg / m³ (max, used, free; incoming = open allocations), capacityKnownPct (units with known weight and size), allowed classes / categories from the zone, rules that keep stock out.',
    }),
    setCapacity: s('Edit bin capacity (02.96 / 02.97)', 'warehouse.configure', {
      data: Joi.object(),
      errors: [404, 409, 422],
      description: `Below what the bin holds → 409 BELOW_CURRENT_USE; bins must fit the rack (409 RACK_CAPACITY_EXCEEDED). Same bin lock as put-away. Audited old → new. ${IF_VERSION}`,
    }),
    binException: s('Report a bin exception (02.90 / 02.91)', 'inventory.exception_raise', {
      status: 201,
      data: Joi.object({
        id,
        exNo: Joi.string().example('EX-2612-0009'),
        type: Joi.string(),
        status: Joi.string(),
        severity: Joi.string(),
        binId: id,
        binCode: Joi.string(),
        blocksAllocation: Joi.boolean(),
        resolveWith: Joi.string(),
      }),
      errors: [404, 422],
      description:
        'EX- of type BIN_CAPACITY / BIN_TEMPERATURE / BIN_LOCATION. The bin is BLOCKED for allocation while it is open; resolve with `POST /fulfilment/exceptions/{id}/resolve`. One open per bin + type.',
    }),
  } satisfies Record<string, RouteDocs>;
};

/** Setup `/admin/warehouses/:id/putaway-strategy` (02.98–02.102). */
export const STRATEGY_DOCS = {
  get: staffDoc(ADMIN_STRATEGY_TAG, 'Put-away strategy', 'warehouse.view', {
    data: strategy,
    description: STRATEGY_TEXT,
  }),
  put: staffDoc(ADMIN_STRATEGY_TAG, 'Save the put-away strategy', 'warehouse.configure', {
    data: strategy,
    errors: [404, 409, 422],
    description: `Send all 5 rule types once with priorities 1..5. ${STRATEGY_TEXT} ${IF_VERSION} (0 = first save).`,
    requestExample: {
      expectedVersion: 0,
      rules: [
        { type: 'FIXED_BIN', priority: 1, enabled: true },
        { type: 'FEFO_CONSOLIDATION', priority: 2, enabled: true },
        { type: 'SAME_CLASS_TEMP', priority: 3, enabled: true },
        { type: 'ZONE_RULES', priority: 4, enabled: true },
        { type: 'NEAREST_EMPTY', priority: 5, enabled: false },
      ],
    },
  }),
} satisfies Record<string, RouteDocs>;
