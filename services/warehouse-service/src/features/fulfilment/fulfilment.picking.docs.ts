import Joi from 'joi';

import { wmsDoc } from '../../docs/shared.js';

export const PICKING_AREA = 'Picking';

const any = Joi.object().unknown(true);
const who = Joi.object({ userId: Joi.string(), name: Joi.string().allow(null) }).allow(null);
const zone = Joi.object({
  id: Joi.string(),
  code: Joi.string().example('Z-COLD'),
  name: Joi.string(),
});
const shortPick = Joi.object({
  id: Joi.string(),
  spNo: Joi.string().example('SP-2612-0004'),
  status: Joi.string().valid('OPEN', 'REALLOCATED', 'ESCALATED', 'CANCELLED'),
  warehouseId: Joi.string(),
  shipment: Joi.object({ id: Joi.string(), shipmentNo: Joi.string().allow(null) }),
  orderId: Joi.string(),
  allocationId: Joi.string(),
  lineNo: Joi.number().integer(),
  variant: Joi.object({
    id: Joi.string(),
    sku: Joi.string().allow(null),
    name: Joi.string().allow(null),
  }),
  batch: Joi.object({
    id: Joi.string(),
    batchNo: Joi.string().allow(null),
    expiryDate: Joi.string().allow(null),
  }),
  bin: Joi.object({ id: Joi.string(), code: Joi.string().allow(null).example('C-02-03') }).allow(
    null,
  ),
  expectedQty: Joi.number().integer().example(10),
  shortQty: Joi.number().integer().example(2),
  foundQty: Joi.number().integer().example(8),
  reasonCode: Joi.string().example('NOT_FOUND'),
  note: Joi.string().allow(null),
  evidenceKeys: Joi.array().items(Joi.string()),
  reportedBy: who,
  resolvedBy: who,
  resolvedAt: Joi.string().allow(null),
  resolution: any.allow(null),
  binExceptionId: Joi.string().allow(null),
  countId: Joi.string().allow(null),
  exceptionId: Joi.string().allow(null),
  version: Joi.number().integer(),
  createdAt: Joi.string(),
});
const lot = Joi.object({
  positionId: Joi.string(),
  batchId: Joi.string(),
  batchNo: Joi.string(),
  expiryDate: Joi.string().allow(null),
  bin: any.allow(null),
  available: Joi.number().integer(),
  proposedQty: Joi.number().integer(),
  recommended: Joi.boolean(),
}).unknown(true);
const stop = Joi.object({
  seq: Joi.number().integer().example(1),
  binId: Joi.string().allow(null),
  binCode: Joi.string().allow(null).example('A-01-02'),
  zone: zone.allow(null),
  lines: Joi.array().items(any),
});
const wave = Joi.object({
  id: Joi.string(),
  waveNo: Joi.string().example('WV-261209-03'),
  name: Joi.string().allow(null),
  warehouseId: Joi.string(),
  method: Joi.string().valid('DISCRETE', 'ZONE', 'CLUSTER', 'CART', 'PUT_WALL'),
  groupBy: Joi.string().allow(null),
  status: Joi.string().valid('OPEN', 'RELEASED', 'CLOSED', 'CANCELLED'),
  zoneId: Joi.string().allow(null),
  routeId: Joi.string().allow(null),
  routeName: Joi.string().allow(null),
  cutoffAt: Joi.string().allow(null),
  assignee: who,
  orders: Joi.number().integer(),
  openOrders: Joi.number().integer(),
  units: Joi.number().integer(),
  picked: Joi.number().integer(),
  progressPct: Joi.number().integer(),
  createdAt: Joi.string(),
  releasedAt: Joi.string().allow(null),
  closedAt: Joi.string().allow(null),
  closedReason: Joi.string().allow(null),
  version: Joi.number().integer(),
});
const slot = Joi.object({
  id: Joi.string(),
  containerId: Joi.string(),
  containerCode: Joi.string().allow(null),
  slotNo: Joi.number().integer(),
  pickBatchId: Joi.string(),
  shipmentId: Joi.string(),
  status: Joi.string().valid('OPEN', 'BLOCKED', 'CONSOLIDATED', 'RELEASED'),
  blockReason: Joi.string().valid('HOLD', 'UNLOAD').allow(null),
  assignedAt: Joi.string(),
  consolidatedAt: Joi.string().allow(null),
  releasedAt: Joi.string().allow(null),
});
const waveDetail = wave.keys({
  orders: Joi.array().items(any),
  zones: Joi.array().items(
    Joi.object({
      zoneId: Joi.string(),
      code: Joi.string(),
      name: Joi.string(),
      orders: Joi.number().integer(),
      operator: who,
    }),
  ),
  slots: Joi.array().items(slot),
  actions: Joi.object({
    release: Joi.boolean(),
    cancel: Joi.boolean(),
    close: Joi.boolean(),
    consolidate: Joi.boolean(),
  }),
  closeResult: Joi.object({
    returned: Joi.array().items(Joi.string()),
    unassigned: Joi.array().items(Joi.string()),
    unload: Joi.array().items(
      Joi.object({
        shipmentNo: Joi.string(),
        containerId: Joi.string(),
        slotNo: Joi.number().integer(),
      }),
    ),
  }),
});
const container = Joi.object({
  id: Joi.string(),
  warehouseId: Joi.string(),
  code: Joi.string().example('CART-07'),
  type: Joi.string().valid('CART', 'PUT_WALL'),
  slotCount: Joi.number().integer().example(12),
  active: Joi.boolean(),
  note: Joi.string().allow(null),
  inUse: Joi.number().integer(),
  blocked: Joi.number().integer(),
  free: Joi.number().integer(),
  slots: Joi.array().items(slot),
  version: Joi.number().integer(),
});
const page = Joi.object({ nextCursor: Joi.string().allow(null), limit: Joi.number().integer() });

const SCOPE =
  '`warehouseId` limits to one warehouse (404 outside scope); without it, every warehouse in scope.';
const VERSIONED = 'Send `expectedVersion` (409 VERSION_CONFLICT when it moved).';

/** D-75 picking (06): scan pick, short picks, waves, carts / put-walls, dashboard. */
export const pickingDocs = (aud: 'panel' | 'admin') => {
  const d = (s: string, p: string, o: Parameters<typeof wmsDoc>[4] = {}) =>
    wmsDoc(aud, PICKING_AREA, s, p, o);
  return {
    scan: d('06.04 scan & pick', 'inventory.pick', {
      data: Joi.object({
        result: Joi.string().valid('OK'),
        allocationId: Joi.string(),
        qty: Joi.number().integer().example(1),
        picked: Joi.number().integer().example(3),
        remaining: Joi.number().integer().example(1),
        lineDone: Joi.boolean(),
        shipmentStatus: Joi.string().example('PICKING'),
      }),
      errors: [404, 409, 422],
      description:
        '`binCode` = the bin, or a pallet label standing in it. `code`: unit QR (1 unit, that exact unit), carton / case label (all its units), GS1 / GTIN / vendor barcode (`qty`, default 1; refused with UNIT_SCAN_REQUIRED on unit-QR batches). 409 reasons: WRONG_BIN, WRONG_SKU, WRONG_BATCH, EXCESS, UNKNOWN_CODE, UNIT_TAKEN, UNIT_SCAN_REQUIRED, WAVE_NOT_RELEASED, ON_HOLD, NOT_ASSIGNEE — each with `details.expected` and `details.scanned`; every scan (good or bad) is logged and counted. The picker must hold the task, be the wave operator of the bin’s zone, or hold `fulfilment.manage`. 300 scans / minute per user.',
      requestExample: {
        allocationId: '019a0000-0000-7000-8000-0000000000a1',
        binCode: 'A-01-02',
        code: 'LB2611A-0001-00042',
      },
    }),
    reportShort: d('06.M03b report a short pick', 'inventory.pick', {
      status: 201,
      data: shortPick,
      errors: [404, 409, 422],
      description:
        'The picker reports units not found / damaged / expired on one line (never chooses another batch). One OPEN short pick per allocation (409 SHORT_PICK_OPEN). `pick/complete` is refused until a supervisor decides. Evidence = media keys (purpose `wms_evidence`).',
      requestExample: {
        allocationId: '019a0000-0000-7000-8000-0000000000a1',
        shortQty: 2,
        reasonCode: 'NOT_FOUND',
        note: 'Only 8 on the shelf',
      },
    }),
    shortList: d('06.53 short picks', 'fulfilment.view', {
      paginated: true,
      data: Joi.array().items(shortPick),
      meta: page,
      description: `Newest first, keyset on (createdAt, id); \`status\` default OPEN. ${SCOPE}`,
    }),
    shortGet: d('06.54 short pick', 'fulfilment.view', {
      data: shortPick.keys({ nextFefo: Joi.array().items(lot) }),
      description:
        '`nextFefo` (OPEN only) = the next 5 eligible lots of the SKU, the short bin and blocked bins excluded.',
    }),
    reallocate: d('06.54 reallocate a short pick', 'fulfilment.supervise', {
      data: shortPick,
      errors: [404, 409, 422],
      description: `One transaction: the short units go back to AVAILABLE, the bin gets a BIN_LOCATION exception (blocks new allocation from it) and a blind BIN count (an open one is reused), and the line is topped up from the next FEFO lot (\`positionId\` = a named lot; not FEFO needs \`fulfilment.fefo_override\` + \`reason\`). Not enough stock → a SHORTAGE exception (pick/complete waits for it). The reporter cannot resolve (409 SAME_USER). 409 STALE_SHORT_PICK when the line was picked since. ${VERSIONED}`,
      requestExample: { expectedVersion: 0 },
    }),
    escalate: d('06.54 escalate a short pick', 'fulfilment.supervise', {
      data: shortPick,
      errors: [404, 409, 422],
      description: `Like reallocate (stock released, bin blocked + counted) but no top-up: a SHORTAGE exception is raised for the line (resolve it with the existing shortage actions). ${VERSIONED}`,
      requestExample: { note: 'Bin empty; no other lot in date', expectedVersion: 0 },
    }),
    cancelShort: d('Withdraw a short pick', 'inventory.pick', {
      data: shortPick,
      errors: [404, 409, 422],
      description: `The reporter (or a \`fulfilment.supervise\` holder) withdraws it — the units were found. No stock change. ${VERSIONED}`,
    }),
    pickLines: d('06.M02 pick lines of a task', 'fulfilment.view', {
      data: any,
      description:
        'The task’s lots in walking order (zone sort order, zone, bin): bin, pallet, batch, expiry colour, quality, image, `remaining`.',
    }),
    pickPath: d('06.51 pick path of a shipment', 'fulfilment.view', {
      data: Joi.object({
        shipmentId: Joi.string(),
        shipmentNo: Joi.string(),
        stopCount: Joi.number().integer(),
        units: Joi.number().integer(),
        stops: Joi.array().items(stop),
      }),
      description:
        'Open lines grouped into stops (one per bin), zones walked in their sort order, then bin code. Road / map routing = Future.',
    }),
    pnpSummary: d('06.01 / 06.30 pick & pack dashboard', 'fulfilment.view', {
      data: Joi.object({
        date: Joi.string(),
        picking: Joi.object({
          readyToPick: Joi.number().integer(),
          assigned: Joi.number().integer(),
          inProgress: Joi.number().integer(),
          activePickers: Joi.number().integer(),
          activeWaves: Joi.number().integer(),
          openShortPicks: Joi.number().integer(),
        }),
        packing: Joi.object({
          awaitingPack: Joi.number().integer(),
          inQc: Joi.number().integer(),
          ready: Joi.number().integer(),
        }),
        today: Joi.object({
          itemsPicked: Joi.number().integer(),
          itemsPacked: Joi.number().integer(),
          scansOk: Joi.number().integer(),
          scansBad: Joi.number().integer(),
          scanAccuracyPct: Joi.number().allow(null).example(98.6),
          avgPickToPackMin: Joi.number().allow(null),
          qcFirstPassPct: Joi.number().allow(null),
        }),
        asOf: Joi.string(),
      }),
      description: `D-78: from / to (at most 92 days, default today) add packingAccuracyPct, reworks, taskDistribution, productivity, delta. Live counts by status + today’s counters (IST day). Cached 15 s per scope (\`fresh=true\` skips the cache). ${SCOPE}`,
    }),
    byZone: d('06.02 open picks by zone', 'fulfilment.view', {
      data: Joi.object({
        items: Joi.array().items(
          Joi.object({
            zoneId: Joi.string().allow(null),
            zoneCode: Joi.string().allow(null),
            zoneName: Joi.string().allow(null),
            lines: Joi.number().integer(),
            units: Joi.number().integer(),
            bins: Joi.number().integer(),
            orders: Joi.number().integer(),
          }),
        ),
        asOf: Joi.string(),
      }),
      description: `Unpicked allocation lines per zone (walking order); unbinned lines under zone null. ${SCOPE}`,
    }),
    scans: d('06.30 recent scans', 'fulfilment.view', {
      paginated: true,
      data: Joi.array().items(any),
      meta: page,
      description: `Scan log (pick / pack / load), newest first, keyset on (at, id). Kept 6 months (monthly partitions). ${SCOPE}`,
    }),
    eligible: d('06.42 orders ready for a wave', 'fulfilment.view', {
      data: Joi.object({ items: Joi.array().items(any), asOf: Joi.string() }),
      description:
        'ALLOCATED orders without a pick task, soonest SLA first, with their zones. Filters: route, priority, due before, cold.',
    }),
    waveList: d('06.42 waves', 'fulfilment.view', {
      paginated: true,
      data: Joi.array().items(wave),
      meta: page,
      description: `Newest first, keyset on (createdAt, id). ${SCOPE}`,
    }),
    waveGet: d('06.43 wave', 'fulfilment.view', {
      data: waveDetail,
      description:
        'Orders (task, picker, zones, slot), zones with operators, cart / put-wall slots and the allowed actions.',
    }),
    waveCreate: d('06.42 plan a wave', 'fulfilment.manage', {
      status: 201,
      data: waveDetail,
      errors: [404, 409, 422],
      description:
        'WV-YYMMDD-NN (IST day). Every order must be ALLOCATED, at the warehouse and without a pick task (409 NOT_ELIGIBLE / IN_WAVE; orders are locked in id order, so overlapping plans get one winner). Tasks are created without a picker; nothing can be picked until release (409 WAVE_NOT_RELEASED). `Idempotency-Key` replays the first answer.',
      requestExample: {
        warehouseId: '019a0000-0000-7000-8000-000000000010',
        method: 'CART',
        groupBy: 'ROUTE',
        assigneeUserId: '019a0000-0000-7000-8000-000000000001',
        shipmentIds: ['019a0000-0000-7000-8000-0000000000b1'],
      },
    }),
    wavePath: d('06.51 wave pick path', 'fulfilment.view', {
      data: any,
      description:
        'Open lines of every order in the wave as stops; `zoneId` = one zone (zone picking), each line with its order and slot.',
    }),
    waveRelease: d('06.43 release a wave', 'fulfilment.supervise', {
      data: waveDetail,
      errors: [404, 409, 422],
      description: `Orders not on hold → ASSIGNED (task picker = \`assigneeUserId\` or the wave’s). 422 ASSIGNEE_REQUIRED (non-zone waves), ZONE_OPERATOR_MISSING (zone waves: every zone needs an operator). The picker and operators are notified. ${VERSIONED}`,
    }),
    waveClose: d('06.43 close a wave', 'fulfilment.supervise', {
      data: waveDetail,
      errors: [404, 409, 422],
      description: `Keyed on order status: ASSIGNED → ALLOCATED (task cancelled, slot released); PICKING keeps its task without a picker (shows unassigned) and its slot becomes BLOCKED/UNLOAD until emptied; PACKING and later have left. \`closeResult\` lists them. A wave also closes by itself once no order is left to pick. ${VERSIONED}`,
    }),
    waveCancel: d('Cancel a planned wave', 'fulfilment.supervise', {
      data: waveDetail,
      errors: [404, 409, 422],
      description: `OPEN waves only: tasks cancelled, orders stay ALLOCATED. ${VERSIONED}`,
    }),
    waveZone: d('06.45 zone operator', 'fulfilment.supervise', {
      data: waveDetail,
      errors: [404, 409, 422],
      description:
        'Sets (or clears with null) the operator of one zone; a released wave notifies the new operator. Operators pick the wave’s lines in their zone.',
    }),
    waveSlots: d('06.46–06.48 assign cart / put-wall slots', 'fulfilment.manage', {
      data: waveDetail,
      errors: [404, 409, 422],
      description:
        'One order per slot: a live (OPEN / BLOCKED) slot is never shared (409 SLOT_TAKEN; unique under concurrency). CART / CLUSTER waves use carts, PUT_WALL / ZONE waves use put-walls (422 WRONG_CONTAINER). An order on hold gets a BLOCKED/HOLD slot.',
      requestExample: {
        containerId: '019a0000-0000-7000-8000-0000000000c1',
        slots: [{ shipmentId: '019a0000-0000-7000-8000-0000000000b1', slotNo: 1 }],
      },
    }),
    waveConsolidate: d('06.47 consolidate', 'fulfilment.manage', {
      data: Joi.object({
        waveId: Joi.string(),
        consolidated: Joi.array().items(
          Joi.object({ shipmentId: Joi.string(), slotNo: Joi.number().integer() }),
        ),
        skipped: Joi.array().items(
          Joi.object({
            shipmentId: Joi.string(),
            slotNo: Joi.number().integer(),
            reason: Joi.string().example('PICK_INCOMPLETE'),
          }),
        ),
      }),
      errors: [404, 409],
      description:
        'Each OPEN slot in its own transaction: a fully picked order PICKING → PACKING (same checks as pick/complete: short picks, shortages) and the slot CONSOLIDATED. Held (BLOCKED) slots and unpicked orders are skipped with the reason.',
    }),
    containerList: d('06.46 carts & put-walls', 'fulfilment.view', {
      data: Joi.object({ items: Joi.array().items(container) }),
      description: `Containers with live slots (in use, blocked, free). ${SCOPE}`,
    }),
    containerGet: d('Cart / put-wall', 'fulfilment.view', { data: container }),
    containerCreate: d('Add a cart / put-wall', 'warehouse.configure', {
      status: 201,
      data: container,
      errors: [409, 422],
      description: 'Code unique per warehouse (409).',
      requestExample: {
        warehouseId: '019a0000-0000-7000-8000-000000000010',
        code: 'CART-07',
        type: 'CART',
        slotCount: 12,
      },
    }),
    containerPatch: d('Edit a cart / put-wall', 'warehouse.configure', {
      data: container,
      errors: [404, 409, 422],
      description: `Slot count / active / note. 409 CONTAINER_IN_USE when a live slot would be lost. ${VERSIONED}`,
    }),
    slotEmpty: d('Confirm a slot was emptied', 'fulfilment.supervise', {
      data: slot,
      errors: [404, 409, 422],
      description:
        'A BLOCKED/UNLOAD slot (wave closed or order cancelled with goods in it) → RELEASED, free for a new order. 409 NOT_UNLOAD otherwise. Audited.',
    }),
  };
};
