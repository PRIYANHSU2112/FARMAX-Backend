import Joi from 'joi';

import { IF_VERSION, wmsDoc } from '../../docs/shared.js';
import type { Audience } from '../../middleware/guards.js';

export const COUNTS_AREA = 'Cycle count';

const id = Joi.string().example('01940000-0000-7000-8000-000000000001');
const STATUS = Joi.string().valid('SCHEDULED', 'FROZEN', 'IN_PROGRESS', 'VARIANCE', 'RECOUNT', 'PENDING_APPROVAL', 'COMPLETED', 'CANCELLED');

const count = Joi.object({
  id,
  countNo: Joi.string().example('CC-2612-0007'),
  warehouseId: id,
  countType: Joi.string().valid('BIN', 'RACK', 'ZONE', 'SKU', 'ABC'),
  scopeLabel: Joi.string().example('Rack R-03 (24 bins)'),
  binCount: Joi.number().integer(),
  blind: Joi.boolean(),
  abcClass: Joi.string().allow(null).example('A'),
  status: STATUS,
  counter: Joi.object({ id, name: Joi.string().allow(null) }).allow(null).description('The lead counter'),
  counters: Joi.array().items(Joi.object({ id, name: Joi.string().allow(null) })).description('The whole team, lead first'),
  paused: Joi.boolean(),
  pausedAt: Joi.string().allow(null),
  itemsToCount: Joi.number().integer().allow(null).description('Lines of the count; null until the freeze takes the snapshot'),
  systemUnits: Joi.number().integer().allow(null).description('null in a blind count or before the freeze'),
  category: Joi.object({ id, name: Joi.string().allow(null) }).allow(null).description('SKU counts only'),
  dueAt: Joi.string().allow(null),
  scheduleId: id.allow(null),
  createdAt: Joi.string(),
  version: Joi.number().integer(),
}).meta({ className: 'WmsCountTask' });

const detail = count.keys({
  scope: Joi.object(),
  binIds: Joi.array().items(id),
  frozenBins: Joi.number().integer(),
  remarks: Joi.string().allow(null),
  pauseReason: Joi.string().allow(null),
  pausedBy: id.allow(null),
  frozenAt: Joi.string().allow(null),
  startedAt: Joi.string().allow(null),
  submittedAt: Joi.string().allow(null),
  completedAt: Joi.string().allow(null),
  cancelledAt: Joi.string().allow(null),
  cancelReason: Joi.string().allow(null),
  recountCount: Joi.number().integer(),
  adjustmentId: id.allow(null),
  recounts: Joi.array().items(
    Joi.object({ id, recountNo: Joi.string().example('RC-2612-0002'), counterId: id, status: Joi.string().valid('OPEN', 'SUBMITTED', 'CANCELLED'), lines: Joi.number(), submittedAt: Joi.string().allow(null) }),
  ),
});

const line = Joi.object({
  id,
  lineNo: Joi.number().integer(),
  bin: Joi.object({ id, code: Joi.string().allow(null).example('R-03-02') }),
  product: Joi.object({ variantId: id, sku: Joi.string().allow(null), name: Joi.string().allow(null) }),
  batch: Joi.object({ id, batchNo: Joi.string().allow(null), expiry: Joi.string().allow(null) }),
  status: Joi.string().example('AVAILABLE'),
  unexpected: Joi.boolean(),
  systemQty: Joi.number().integer().allow(null).description('null in a blind count (counter view)'),
  countedQty: Joi.number().integer().allow(null),
  recountQty: Joi.number().integer().allow(null),
}).meta({ className: 'WmsCountLine' });

const tier = Joi.object({ tier: Joi.number().integer().example(2), permission: Joi.string().example('inventory.adjust_major'), label: Joi.string().example('Super Admin') });

const schedule = Joi.object({
  id,
  warehouseId: id,
  name: Joi.string().example('A-class weekly'),
  abcClass: Joi.string().allow(null),
  zoneId: id.allow(null),
  frequency: Joi.string().valid('DAILY', 'WEEKLY', 'MONTHLY'),
  nextCountAt: Joi.string(),
  blind: Joi.boolean(),
  counterId: id.allow(null),
  active: Joi.boolean(),
  lastCountId: id.allow(null),
  version: Joi.number().integer(),
}).meta({ className: 'WmsCountSchedule' });

const settings = Joi.object({ freezeUntil: Joi.string().valid('APPROVAL', 'SUBMIT'), freezeMaxHours: Joi.number(), maxRecounts: Joi.number() });

export const countsDocs = (aud: Audience) => {
  const d = (summary: string, perm: string, o: Parameters<typeof wmsDoc>[4] = {}) => wmsDoc(aud, COUNTS_AREA, summary, perm, o);
  return {
    kpis: d('Cycle count KPIs (03.12)', 'inventory.view', {
      data: Joi.object({
        scheduled: Joi.number(),
        inProgress: Joi.number(),
        variance: Joi.number(),
        pendingApproval: Joi.number(),
        paused: Joi.number(),
        dueThisWeek: Joi.number().description('Open counts still due before Sunday midnight IST'),
        overdue: Joi.number(),
        totalUnits: Joi.number().description('System units on the lines of open counts (frozen ones)'),
        abcFocusPct: Joi.number().allow(null).description('Share of open counts that are class A'),
        completed7d: Joi.number(),
        delta: Joi.object({ previous: Joi.number(), changePct: Joi.number().allow(null), basis: Joi.string().valid('PREVIOUS_PERIOD') }).description('completed7d vs the 7 days before'),
      }),
    }),
    pause: d('Pause a count session', 'counts.count', {
      data: detail,
      errors: [404, 409, 422],
      description:
        'A counter of the count, or a holder of counts.manage. Only FROZEN / IN_PROGRESS / RECOUNT (409 NOT_COUNTING). The bins stay frozen; progress, submit and recount submit answer 409 COUNT_PAUSED until resume. A repeat is a no-op.',
    }),
    resume: d('Resume a paused count session', 'counts.count', { data: detail, errors: [404, 409] }),
    productHistory: d('Count history of one SKU', 'inventory.view', {
      data: Joi.array().items(
        Joi.object({
          countId: id,
          countNo: Joi.string(),
          countType: Joi.string(),
          warehouseId: id,
          countedAt: Joi.string(),
          systemQty: Joi.number().integer(),
          countedQty: Joi.number().integer(),
          variance: Joi.number().integer(),
          countedBy: Joi.object({ id, name: Joi.string().allow(null) }).allow(null),
        }),
      ),
      description: 'Submitted counts that had this SKU on a line, newest first; quantities are summed over the bins and batches of the count. A recount replaces the first count.',
    }),
    list: d('Cycle counts (03.12)', 'inventory.view', {
      data: Joi.array().items(count),
      paginated: true,
      errors: [422],
      description: '`page` (with `total`) or `cursor`. `zoneId` = counts scoped to a zone; `categoryId` = SKU counts of that category. Default = every open status. `from` + `to` (IST days, max 92) are required when the status filter includes COMPLETED or CANCELLED (422 RANGE_REQUIRED / RANGE_TOO_LONG). `q` matches the CC number or scope label.',
    }),
    create: d('Create a count (03.40 / 03.41)', 'counts.manage', {
      status: 201,
      data: detail,
      errors: [404, 409, 422],
      description:
        'CC-YYMM-NNNN, SCHEDULED. Scope by type: BIN `binIds` (≤ 500), RACK `rackId`, ZONE `zoneId`, SKU `variantId` (bins holding it), ABC `abcClass` (SKUs of that class, set by the nightly velocity job). `counterIds` names a team (lead = `counterId` or the first id); every counter must be on the warehouse team (422 NOT_A_MEMBER). Idempotent on `Idempotency-Key`.',
    }),
    detail: d('Count detail', 'inventory.view', { data: detail, errors: [404] }),
    assign: d('Assign a counter (03.42)', 'counts.manage', {
      data: detail,
      errors: [404, 409, 422],
      description: 'The counter is told through `warehouse.user_notice.v1` (notification-service USER audience).',
    }),
    freezePreview: d('Freeze preview (03.34)', 'inventory.view', {
      data: Joi.object({
        warehouseId: id,
        bins: Joi.number(),
        activePicks: Joi.number(),
        openAllocations: Joi.number(),
        openFloorTasks: Joi.number(),
        alreadyFrozen: Joi.array().items(id),
        blockers: Joi.array().items(Joi.string().valid('ALREADY_FROZEN')),
        note: Joi.string(),
      }),
      errors: [404, 422],
      description: 'Give `countId`, or `warehouseId` + `binIds`.',
    }),
    freeze: d('Freeze the bins and snapshot (03.35)', 'counts.manage', {
      data: detail,
      errors: [404, 409, 422],
      description:
        'One tx: lock the bins FOR UPDATE, then their positions (id order), insert one open freeze per bin (409 BIN_ALREADY_FROZEN), snapshot the system quantity of every countable status into the lines. A pick racing the freeze is either in the snapshot or gets 423 BIN_FROZEN. Existing reservations stay; FEFO allocation and put-away skip frozen bins. Event `warehouse.bins_frozen.v1`.',
    }),
    unfreeze: d('Unfreeze the bins (manual)', 'counts.manage', {
      data: detail,
      errors: [404, 409, 422],
      description: 'Releases every open freeze of the count (e.g. after `count.freezeMaxHours`). The count stays; a later submit / adjustment applies deltas, so it is still safe.',
    }),
    cancel: d('Cancel a count', 'counts.manage', {
      data: detail,
      errors: [404, 409, 422],
      description: 'Allowed before approval; unfreezes the bins. 409 ADJUSTMENT_PENDING while its adjustment awaits a decision (reject it first).',
    }),
    lines: d('Count lines (03.36 / 03.43)', 'inventory.view', {
      data: Joi.object({ count: Joi.object(), lines: Joi.array().items(line) }),
      errors: [404],
      description: 'Blind counts leave `systemQty` out **server-side** for everyone except the counts manager.',
    }),
    progress: d('Save counted quantities (draft)', 'counts.count', {
      data: Joi.object({ count: Joi.object(), lines: Joi.array().items(line) }),
      errors: [404, 409, 422],
      description: 'Pause / resume a long count: no variance until submit. Only the assigned counter (or a counts manager).',
    }),
    submit: d('Submit the count (03.37 / 03.44)', 'counts.count', {
      data: detail,
      errors: [404, 409, 422],
      description:
        'Lines by `lineId`, or by `binCode` + `code` (unit QR / label / GTIN / batch). `unexpected[]` = stock found that was not in the snapshot (new FARMX line). Every line must be counted (422 LINES_UNCOUNTED). Variance is computed against the snapshot. No-variance bins unfreeze now; the result is VARIANCE or COMPLETED. Idempotent on `Idempotency-Key`.',
    }),
    variance: d('Variance review (03.45)', 'inventory.view', {
      data: Joi.object({
        count: Joi.object(),
        lines: Joi.array().items(
          line.keys({ counted: Joi.number().allow(null), variance: Joi.number(), variancePct: Joi.number().allow(null), value: Joi.number(), tier: tier.allow(null), needsRecount: Joi.boolean() }),
        ),
        totals: Joi.object({ lines: Joi.number(), varianceLines: Joi.number(), units: Joi.number(), net: Joi.number(), value: Joi.number(), tier: tier.allow(null) }),
      }),
      errors: [404],
      description:
        'Value = |variance| × selling price, else MRP. Tier from the approval matrix (STOCK_ADJUSTMENT). `needsRecount` = tier ≥ 2 and recounts left (`count.maxRecounts`). Raise the adjustment with `POST /stock/adjustments {cycleCountId, countLineIds?}`.',
    }),
    recount: d('Request a recount (03.46)', 'counts.manage', {
      status: 201,
      data: detail,
      errors: [404, 409, 422],
      description: 'RC-YYMM-NNNN. The recounter must differ from the first counter (409 SAME_COUNTER); at most `count.maxRecounts` (409 RECOUNT_LIMIT); one open recount per count (409 RECOUNT_OPEN).',
    }),
    submitRecount: d('Submit a recount (03.47 / 03.48)', 'counts.count', {
      data: detail,
      errors: [404, 409, 422],
      description: 'The recount quantity replaces the first count for the variance.',
    }),
    settings: d('Count settings', 'inventory.view', { data: settings }),
    setSettings: d('Update count settings', 'inventory.configure', {
      data: settings,
      errors: [422],
      description: '`freezeUntil` APPROVAL (default: variance bins stay frozen until the adjustment is decided) or SUBMIT; `freezeMaxHours` (8) raises an alert; `maxRecounts` (2).',
    }),
    schedules: d('Count schedules (03.32)', 'inventory.view', {
      data: Joi.array().items(schedule.keys({ runsInMonth: Joi.array().items(Joi.string()) })),
      description: '`month` (YYYY-MM) fills `runsInMonth` for the calendar.',
    }),
    createSchedule: d('Create a schedule (03.33)', 'counts.manage', {
      status: 201,
      data: schedule,
      errors: [404, 422],
      description: 'A BullMQ delayed job per schedule creates the count at `nextCountAt` (ABC or zone scope) and re-arms itself.',
    }),
    updateSchedule: d('Edit a schedule', 'counts.manage', { data: schedule, errors: [404, 409, 422], description: IF_VERSION }),
  };
};
