import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { IF_VERSION, wmsDoc } from '../../docs/shared.js';
import { PAGE_META } from '../../middleware/paging.js';

/** Swagger tag of the vendor portal routes served by warehouse-service (gateway `/v1/vendor/*`). */
export const VENDOR_STOCK_TAG = 'Vendor Portal · Stock';
/** Staff area (warehouse panel / admin panel). */
export const VENDOR_DAMAGE_AREA = 'Vendor damage & storage';

const AUTH_VENDOR =
  'Bearer access token of a `VENDOR` (portal) user with full scope (MFA done) **and** the permission below at the vendor named by the grant. With grants at several vendors send `X-Vendor-Id`. Staff tokens get 403; a vendor without a warehouse vendor record gets 403 `VENDOR_NOT_LINKED`, an inactive one 403 `VENDOR_INACTIVE`. Records of another vendor answer 404.';
const IDEMPOTENCY = {
  'Idempotency-Key': {
    description:
      'Optional (8–64 of A-Z a-z 0-9 . _ -). A retry with the same key replays the first answer for 24 h; the same key with another body → 422 `IDEMPOTENCY_KEY_REUSED`; while the first is running → 409.',
  },
};
const FILE = { 'Content-Type': { description: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet (xlsx) or application/pdf' } };

const any = Joi.object().unknown(true);
const list = { paginated: true, data: Joi.array().items(any), meta: PAGE_META } as const;

const v = (
  summary: string,
  description: string,
  permission: string | null,
  o: { status?: 200 | 201; paginated?: boolean; write?: boolean; file?: boolean; errors?: RouteDocs['errors'] } = {},
): RouteDocs => ({
  tag: VENDOR_STOCK_TAG,
  summary,
  description,
  auth: AUTH_VENDOR,
  ...(permission === null ? {} : { permission }),
  ...(o.write === true ? { headers: IDEMPOTENCY } : {}),
  success: {
    status: o.status ?? 200,
    description: o.file === true ? 'The file (streamed, never a storage link)' : summary,
    ...(o.file === true ? { headers: FILE } : o.paginated === true ? { data: list.data, meta: PAGE_META, paginated: true } : { data: any }),
  },
  errors: o.errors ?? (o.paginated === true ? [422] : [404, 422]),
});

const VIEW = 'vendor_portal.view';
const MANAGE = 'vendor_portal.manage';
const SPLIT =
  'Per receipt line, the batch-wide sold / settled / held units are shared out FIFO by receipt time: settled (paid by vendor-service) ⊂ sold (net title events), unsold in date, flagged (quality hold, damage or expired).';

/** D-79 P7 vendor portal routes (#16, #69–78, #87–90, #98–100). */
export const vendorStockDocs = {
  nodes: v('Warehouse nodes', 'Active and limited FarmX warehouses (id, code, name, type, district) for the node filters. Any vendor portal user.', null, {
    errors: [],
  }),
  consignmentSummary: v(
    'Consignment donut',
    `#69 open consignments (posted GRNs of SOR / JIT stock with units still on hand, ≤ 500 newest): units and value (units × selling price, else MRP) per state settled / soldNotSettled / unsoldInDate / flagged. ${SPLIT}`,
    VIEW,
    { errors: [] },
  ),
  consignments: v(
    'Consignments',
    `#70 one row per posted GRN of the vendor: GRN no, node, received date, units, value and the state split. Filters status open / closed, state (rows holding that state), q (GRN / PO no), from / to (IST received date). Newest first, keyset paging. ${SPLIT}`,
    VIEW,
    { paginated: true },
  ),
  consignment: v('Consignment detail', `#71 lines (item, batch, expiry, received, sold, settled, unsold, flagged, value) and SOR due flags. ${SPLIT}`, VIEW),
  receipt: v(
    'Goods receipt of a consignment',
    '#72 GRN header and lines as posted (accepted / rejected / damaged units), linked damage cases. `photos` = [] and `photosStatus` NOT_AVAILABLE, `grnUrl` null (vendor photo / GRN PDF streaming: Future).',
    VIEW,
  ),
  inventorySummary: v('Inventory summary', '#73 units on hand, reserved, available, held and expired; value; nodes and batches holding the vendor\'s stock.', VIEW, {
    errors: [],
  }),
  inventory: v(
    'Inventory table',
    '#74 batch × bin positions of the vendor (on hand > 0): item, SKU, batch, expiry, node, bin, on hand, reserved, available, status AVAILABLE / QUARANTINED / EXPIRED. Filters node, status, q (item / SKU / batch). Keyset paging.',
    VIEW,
    { paginated: true },
  ),
  binMap: v(
    'Bin map of a zone',
    '#75 every bin of the zone with code, rack, level and state: bins holding the vendor\'s stock show units and batches; any other occupied bin is `OTHER` with units 0 (other vendors\' stock is never shown).',
    VIEW,
  ),
  bin: v('One bin', '#76 the vendor\'s batches in the bin and its last moves of those batches. A bin without the vendor\'s stock answers 404.', VIEW),
  discrepancy: v(
    'Report a stock discrepancy',
    '#77 opens a warehouse stock-drift exception (W15) for the batch (and bin) with expected vs seen units; one open case per vendor × batch × bin (a repeat returns it). Audited. Warehouse staff investigate; nothing moves automatically.',
    MANAGE,
    { status: 201, write: true, errors: [404, 409, 422] },
  ),
  export: v(
    'Export inventory',
    '#78 xlsx (default) or pdf of the inventory table, capped at 5,000 rows, streamed with `content-disposition: attachment`.',
    VIEW,
    { file: true, errors: [422] },
  ),
  expirySummary: v(
    'Expiry summary',
    '#87 units / value per tier GREEN · AMBER · RED · EXPIRED (by % shelf life left: ≤ 25 % RED, ≤ 50 % AMBER; without a shelf life ≤ 90 / 180 days) and the projected write-off this Indian FY quarter (FEFO against the last 4 weeks\' off-take).',
    VIEW,
    { errors: [] },
  ),
  expiryBatches: v(
    'Expiry batches',
    '#88 batch rows with tier, days left, % shelf life left, weekly off-take, projected write-off units and value. Filters tier, node, q. Soonest expiry first. `ladderStep` / `discountPct`: the liquidation ladder tier reached (your approved ladder, else the defaults); null when not on the ladder, expired, or the ladder read fails.',
    VIEW,
    { paginated: true },
  ),
  unsold: v(
    'Six-month unsold (SOR)',
    '#89 every SOR lot of the vendor still on hand, soonest return date first: challan date (day 0), received date, age, window, day-150 alert date, day-170 return date (`returnBy`), day-180 limit, units, value and storage accrued after the window + 15-day grace (₹ per unit-day from settings; storageRateSet false = no rate yet).',
    VIEW,
    { paginated: true },
  ),
  expired: v('Expired stock', '#90 expired units per batch × node with disposition status BLOCKED (no return / write-off yet) or AWAITING_DISPOSITION.', VIEW, {
    paginated: true,
  }),
  incidents: v(
    'Damage incidents',
    '#98 incidents raised by warehouse staff on the vendor\'s stock (DMG-): source (receiving variance / quality hold), units, responsibility, value, quotes, status AWAITING_ELECTION → RETURN_CHOSEN | DESTROY_CHOSEN → CLOSED, or CANCELLED. Filters status, from / to. Newest first.',
    VIEW,
    { paginated: true },
  ),
  incident: v(
    'Damage incident detail',
    '#99 incident with the chosen disposition and its document number once staff execute it. `photos` / `logger` = [] with `evidenceStatus` NOT_AVAILABLE (Future); `evidenceCount` says how many the warehouse holds.',
    VIEW,
  ),
  elect: v(
    'Choose return or destruction',
    '#100 RETURN (return freight quote) or DESTROY (certified destruction fee) while AWAITING_ELECTION; the same choice again is a no-op, a change after the decision → 409 `ELECTION_CLOSED`. Audited. Staff then carry it out through a return to vendor or a write-off.',
    MANAGE,
    { write: true, errors: [404, 409, 422] },
  ),
};

/** Staff routes: damage incidents (#268 queue, #269 execute) and storage charges (#245). */
export const vendorDamageDocs = (aud: 'panel' | 'admin') => {
  const d = (s: string, p: string, o: Parameters<typeof wmsDoc>[4] = {}) => wmsDoc(aud, VENDOR_DAMAGE_AREA, s, p, o);
  return {
    list: d('Vendor damage incidents', 'inventory.view', {
      ...list,
      description: 'Filters warehouseId, vendorId, status (comma list), from / to (IST). Newest first, keyset paging.',
    }),
    create: d('Raise a vendor damage incident', 'inventory.exception_raise', {
      status: 201,
      data: any,
      errors: [404, 409, 422],
      description:
        'From a DAMAGED receiving variance or a quality hold of vendor stock: responsibility, return freight and destruction quotes (₹). One incident per source (a repeat returns it). DMG-YYMM-NNNN, AWAITING_ELECTION; the vendor is notified (`warehouse.vendor_damage_changed.v1`). Audited.',
    }),
    get: d('Vendor damage incident', 'inventory.view', { data: any, errors: [404] }),
    cancel: d('Cancel a damage incident', 'inventory.exception_raise', {
      data: any,
      errors: [404, 409, 422],
      description: `Reason required; not once CLOSED. ${IF_VERSION}`,
    }),
    dispositions: d('Disposition queue', 'inventory.view', {
      ...list,
      description: '#268 incidents where the vendor chose RETURN or DESTROY and staff have not executed it yet. Oldest choice first.',
    }),
    execute: d('Execute a disposition', 'inventory.write_off', {
      data: any,
      errors: [404, 409, 422],
      description: `#269 links the finished document: RETURN → a return to vendor of the batch (DISPATCHED / CLOSED), DESTROY → a write-off of the batch (POSTED with the destruction certificate); otherwise 409 \`DISPOSITION_NOT_DONE\`. Money moves only through those flows. CLOSED, vendor notified, audited. ${IF_VERSION}`,
    }),
    storageCharges: d('SOR storage charges of a node', 'inventory.view', {
      data: any,
      errors: [404],
      description:
        '#245 SOR batches past the return window plus the 15-day grace: units, days charged, ₹ per unit-day (settings) and the accrued charge per vendor × batch, with node totals. Read only: charges are recovered by staff through settlement deductions.',
    }),
  };
};
