/**
 * Pure stock rules (D-57a): status columns, sellable / damaged deltas, FEFO order, quality
 * status, document numbers, settings defaults. No I/O.
 */

export const STOCK_STATUSES = [
  'RECEIVED',
  'QC_HOLD',
  'AVAILABLE',
  'RESERVED',
  'PICKED',
  'PACKED',
  'DISPATCHED',
  'DELIVERED',
  'QUARANTINED',
  'DAMAGED',
  'EXPIRED',
  'IN_TRANSIT',
  'RETURNED',
  'WRITTEN_OFF',
] as const;
export type StockStatus = (typeof STOCK_STATUSES)[number];

/** Owners a person may choose. */
export const OWNER_TYPES = ['SOR', 'FARMX', 'JIT'] as const;
/**
 * D-84: `LOSS_BOOKED` = units whose cost is already in the books as a loss. Set by the system only;
 * they are worth ₹0, stay out of the valuation and can only be disposed of.
 */
export type OwnerType = (typeof OWNER_TYPES)[number] | 'LOSS_BOOKED';
/** Owner filters of the stock screens. */
export const OWNER_FILTERS: readonly OwnerType[] = [...OWNER_TYPES, 'LOSS_BOOKED'];
/** Still the vendor's property (consigned or just-in-time). */
export const isVendorOwned = (ownerType: string): boolean =>
  ownerType === 'SOR' || ownerType === 'JIT';

export const OWNER_LABEL: Record<OwnerType, string> = {
  SOR: 'Vendor-owned (SOR)',
  FARMX: 'FarmX-owned',
  JIT: 'Vendor-title (JIT)',
  LOSS_BOOKED: 'Loss already booked (₹0)',
};

/**
 * D-84, goods on sale or return (GST section 31(7)): never kept past six months from the date of the
 * vendor's delivery challan. Alert on day 150, on the way back by day 170, no extension.
 */
export const SOR_MAX_DAYS = 180;
export const SOR_ALERT_BEFORE = 30;
export const SOR_RETURN_BEFORE = 10;

/** At-rest statuses → position / summary column. Others are moves into or out of the warehouse. */
export const COLUMN = {
  QC_HOLD: 'qcHold',
  AVAILABLE: 'available',
  RESERVED: 'reserved',
  PICKED: 'picked',
  PACKED: 'packed',
  QUARANTINED: 'quarantined',
  DAMAGED: 'damaged',
  EXPIRED: 'expired',
  RETURNED: 'returned',
} as const satisfies Partial<Record<StockStatus, string>>;
export type ColumnStatus = keyof typeof COLUMN;
export type Column = (typeof COLUMN)[ColumnStatus];
export const COLUMNS = Object.values(COLUMN) as Column[];

export const isColumn = (s: StockStatus): s is ColumnStatus => s in COLUMN;

/** Stock inventory may sell or has promised (inventory `onHand`). */
export const SELLABLE: ReadonlySet<StockStatus> = new Set([
  'AVAILABLE',
  'RESERVED',
  'PICKED',
  'PACKED',
]);

/** Moves owned by fulfilment / transfers, never by the generic status-change API. */
export const FLOW_ONLY: ReadonlySet<StockStatus> = new Set([
  'RESERVED',
  'PICKED',
  'PACKED',
  'DISPATCHED',
  'DELIVERED',
  'IN_TRANSIT',
]);

export type Quantities = Record<Column, number>;

export const zeroQty = (): Quantities =>
  Object.fromEntries(COLUMNS.map((c) => [c, 0])) as Quantities;

/** Physical on-hand = every at-rest column (Figma: 887 = 685 + 180 + 10 + 2 + 10). */
export const physical = (q: Quantities): number => COLUMNS.reduce((s, c) => s + q[c], 0);

/** reserved + picked + packed (what screens call "Reserved"). */
export const reservedTotal = (q: Quantities): number => q.reserved + q.picked + q.packed;

/** Blocked (donut): damaged + quarantined + expired. */
export const blockedTotal = (q: Quantities): number => q.damaged + q.quarantined + q.expired;

/** What inventory must apply for one move of `qty` units. */
export const inventoryDeltas = (
  from: StockStatus,
  to: StockStatus,
  qty: number,
): { sellable: number; damaged: number } => ({
  sellable: (SELLABLE.has(to) ? qty : 0) - (SELLABLE.has(from) ? qty : 0),
  damaged: (to === 'DAMAGED' ? qty : 0) - (from === 'DAMAGED' ? qty : 0),
});

/** Batch quality label (W4.04 "Quality status"). */
export const qualityStatus = (
  q: Quantities,
): 'RELEASED' | 'PARTIALLY_HOLD' | 'ON_HOLD' | 'EMPTY' => {
  const held = q.qcHold + q.quarantined;
  const total = physical(q);
  if (total === 0) return 'EMPTY';
  if (held === 0) return 'RELEASED';
  return held === total ? 'ON_HOLD' : 'PARTIALLY_HOLD';
};

/** FEFO: earliest expiry first, unknown expiry last, then oldest receipt, then id. */
export const fefoCompare = (
  a: { expiryDate: Date | null; receivedAt: Date; id: string },
  b: { expiryDate: Date | null; receivedAt: Date; id: string },
): number => {
  if (a.expiryDate === null && b.expiryDate !== null) return 1;
  if (a.expiryDate !== null && b.expiryDate === null) return -1;
  if (a.expiryDate !== null && b.expiryDate !== null) {
    const d = a.expiryDate.getTime() - b.expiryDate.getTime();
    if (d !== 0) return d;
  }
  const r = a.receivedAt.getTime() - b.receivedAt.getTime();
  return r !== 0 ? r : a.id.localeCompare(b.id);
};

/** YYMM of a date (document number period), IST. */
export const periodOf = (d: Date): number => {
  const ist = new Date(d.getTime() + 330 * 60_000);
  return (ist.getUTCFullYear() % 100) * 100 + (ist.getUTCMonth() + 1);
};

/** GST papers that travel with goods run in one series per financial year (D-84). */
const YEARLY: ReadonlySet<string> = new Set(['DC', 'STI', 'RDC']);

/** Number period of a series: YYMM, or the financial year (2026-27 → 2627, which is no YYMM). */
export const docPeriod = (kind: DocKind, d: Date): number => {
  const ym = periodOf(d);
  if (!YEARLY.has(kind)) return ym;
  const start = Math.trunc(ym / 100) - (ym % 100 >= 4 ? 0 : 1);
  return start * 100 + ((start + 1) % 100);
};
/** When the numbers of a series start again at 1. */
export const docResets = (kind: DocKind): 'DAY' | 'MONTH' | 'YEAR' =>
  kind === 'WV' ? 'DAY' : YEARLY.has(kind) ? 'YEAR' : 'MONTH';

/** CN-2611-0001, ADJ-2611-0007, RST-2611-0003, TR-2611-0041, DC-2627-0012. */
/** Document kinds: receipt CN, customer return RT, adjustment ADJ, restock RST, transfer TR. */
export type DocKind =
  | 'CN'
  | 'RT'
  | 'ADJ'
  | 'RST'
  | 'TR'
  | 'SHP'
  | 'BLK'
  | 'TSK'
  // D-78 (D12) free-form team task; (D5) supplier invoice.
  | 'TT'
  | 'SI'
  | 'EX'
  | 'B'
  | 'CMP'
  | 'RLC'
  | 'TRP'
  // D-62 gate: inbound shipment, gate entry, inward / outward pass, receiving handover, visitor,
  // outward material.
  | 'INB'
  | 'GE'
  | 'GPI'
  | 'GPO'
  | 'RCV'
  | 'VIS'
  | 'OM'
  // D-74: GRN, variance, debit note, QC inspection, label job, print job, put-away, replenishment,
  // bin transfer, override, cycle count, recount, strategy rule audit, purchase order, disposal.
  | 'GRN'
  | 'VAR'
  | 'DN'
  | 'QC'
  | 'LBL'
  | 'PRJ'
  | 'PA'
  | 'RP'
  | 'BT'
  // D-75: short pick (SP-YYMM-####), wave (WV-YYMMDD-NN, nextDayDocNo), packing material restock (RQ-).
  | 'SP'
  | 'WV'
  | 'RQ'
  // D-75 W18.11 vehicle service (SRV-YYMM-####).
  | 'SRV'
  | 'OVR'
  | 'CC'
  | 'RC'
  | 'RULE'
  | 'PO'
  | 'DSP'
  // D-77 W12: transfer claim, delivery challan, stock-transfer invoice.
  | 'TCL'
  | 'DC'
  | 'STI'
  // D-77 W14: quality hold, investigation, write-off, return to vendor.
  | 'QH'
  | 'QI'
  | 'EXC'
  | 'WO'
  | 'RTV'
  // D-77 W17: customer return / RTO record. D-84: loss case, delivery challan of a vendor return.
  | 'RX'
  | 'LC'
  | 'RDC'
  // D-77 W19.02: ownership rule version.
  | 'OWR'
  // D-79 P7: damage incident on vendor-owned stock.
  | 'DMG';
/** D-78 N29: what each number series is (read-only settings screen). */
export const DOC_SERIES: Record<DocKind, string> = {
  CN: 'Consignment note (goods received)',
  RT: 'Return receipt',
  ADJ: 'Stock adjustment',
  RST: 'Refill request',
  TR: 'Stock transfer',
  SHP: 'Shipment',
  BLK: 'Bulk shipment',
  TSK: 'Pick & pack task',
  TT: 'Team task',
  SI: 'Supplier invoice',
  EX: 'Stock exception',
  B: 'System batch number',
  CMP: 'Compliance case',
  RLC: 'Reallocation',
  TRP: 'Dispatch trip',
  INB: 'Inbound shipment',
  GE: 'Gate entry',
  GPI: 'Inward gate pass',
  GPO: 'Outward gate pass',
  RCV: 'Receiving',
  VIS: 'Visitor pass',
  OM: 'Outward material',
  GRN: 'Goods receipt note',
  VAR: 'Receiving variance',
  DN: 'Debit note',
  QC: 'QC inspection',
  LBL: 'Label job',
  PRJ: 'Label print job',
  PA: 'Put-away task',
  RP: 'Replenishment task',
  BT: 'Bin transfer task',
  SP: 'Short pick',
  WV: 'Pick wave',
  RQ: 'Packing material request',
  SRV: 'Vehicle service',
  OVR: 'Put-away override',
  CC: 'Cycle count',
  RC: 'Recount',
  RULE: 'Storage rule change',
  PO: 'Purchase order',
  DSP: 'Disposal',
  TCL: 'Transfer claim',
  DC: 'Delivery challan',
  STI: 'Stock-transfer invoice',
  QH: 'Quality hold',
  QI: 'Investigation',
  EXC: 'Cold-chain excursion',
  WO: 'Write-off',
  RTV: 'Return to vendor',
  RX: 'Customer return / RTO',
  LC: 'Lost / short delivery case',
  RDC: 'Delivery challan (return to vendor)',
  OWR: 'Ownership rule version',
  DMG: 'Vendor damage incident',
};

/**
 * Where the numbers of each series are stored: `[table, column]`. `null` = not looked up (RLC is
 * unused; RULE keeps only the latest number per warehouse).
 */
export const DOC_COLUMN: Record<DocKind, readonly [table: string, column: string] | null> = {
  CN: ['warehouse_receipts', 'cnNo'],
  RT: ['warehouse_receipts', 'cnNo'],
  ADJ: ['warehouse_stock_adjustments', 'adjNo'],
  RST: ['warehouse_restock_requests', 'requestNo'],
  TR: ['warehouse_transfers', 'trNo'],
  SHP: ['warehouse_shipments', 'shipmentNo'],
  BLK: ['warehouse_shipments', 'shipmentNo'],
  TSK: ['warehouse_tasks', 'taskNo'],
  TT: ['warehouse_team_tasks', 'taskNo'],
  SI: ['warehouse_supplier_invoices', 'docNo'],
  EX: ['warehouse_exceptions', 'exNo'],
  B: ['warehouse_pick_batches', 'batchNo'],
  CMP: ['warehouse_compliance_cases', 'caseNo'],
  RLC: null,
  TRP: ['warehouse_dispatch_trips', 'tripNo'],
  INB: ['warehouse_inbound_shipments', 'shipmentNo'],
  GE: ['warehouse_gate_entries', 'entryNo'],
  GPI: ['warehouse_gate_passes', 'passNo'],
  GPO: ['warehouse_gate_passes', 'passNo'],
  RCV: ['warehouse_receivings', 'rcvNo'],
  VIS: ['warehouse_gate_visitors', 'visitorNo'],
  OM: ['warehouse_gate_outward_materials', 'omNo'],
  GRN: ['warehouse_receipts', 'grnNo'],
  VAR: ['warehouse_receiving_variances', 'varNo'],
  DN: ['warehouse_debit_notes', 'dnNo'],
  QC: ['warehouse_receivings', 'inspectionNo'],
  LBL: ['warehouse_label_jobs', 'jobNo'],
  PRJ: ['warehouse_label_print_jobs', 'printNo'],
  PA: ['warehouse_floor_tasks', 'taskNo'],
  RP: ['warehouse_floor_tasks', 'taskNo'],
  BT: ['warehouse_floor_tasks', 'taskNo'],
  SP: ['warehouse_short_picks', 'spNo'],
  WV: ['warehouse_pick_batches', 'batchNo'],
  RQ: ['warehouse_pack_material_requests', 'requestNo'],
  SRV: ['warehouse_vehicle_services', 'serviceNo'],
  OVR: ['warehouse_floor_approvals', 'approvalNo'],
  CC: ['warehouse_count_tasks', 'countNo'],
  RC: ['warehouse_count_recounts', 'recountNo'],
  RULE: null,
  PO: ['warehouse_restock_requests', 'poNo'],
  DSP: ['warehouse_receiving_disposals', 'dspNo'],
  TCL: ['warehouse_transfer_claims', 'claimNo'],
  DC: ['warehouse_transfer_docs', 'docNo'],
  STI: ['warehouse_transfer_docs', 'docNo'],
  QH: ['warehouse_quality_holds', 'holdNo'],
  QI: ['warehouse_investigations', 'qiNo'],
  EXC: ['warehouse_cold_excursions', 'excNo'],
  WO: ['warehouse_write_offs', 'woNo'],
  RTV: ['warehouse_vendor_returns', 'rtvNo'],
  RX: ['warehouse_returns', 'returnNo'],
  LC: ['warehouse_loss_cases', 'caseNo'],
  RDC: ['warehouse_vendor_returns', 'challanNo'],
  OWR: ['warehouse_ownership_rules', 'ruleNo'],
  DMG: ['warehouse_damage_incidents', 'incidentNo'],
};

export const docNo = (kind: DocKind, period: number, n: number): string =>
  `${kind}-${String(period).padStart(4, '0')}-${String(n).padStart(4, '0')}`;

/** Upper-case, keep A–Z 0–9 and single hyphens ("lf/2608" → "LF-2608"). */
const qrPart = (s: string): string =>
  s
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

/**
 * Unit QR prefix (Figma "FX-LF-2608-0001"): `FX-<batchNo>-`. The SKU is inserted
 * (`FX-<SKU>-<batchNo>-`) only when another SKU already uses that batch number, because the
 * code is globally unique.
 */
export const qrPrefix = (batchNo: string, sku: string, batchNoShared: boolean): string =>
  (batchNoShared ? `FX-${qrPart(sku)}-${qrPart(batchNo)}-` : `FX-${qrPart(batchNo)}-`).slice(0, 59);

/** Full unit code: prefix + 4-digit sequence (longer when needed). */
export const qrCode = (prefix: string, seq: number): string =>
  `${prefix}${String(seq).padStart(4, '0')}`;

export type WritesMode = 'INVENTORY' | 'FROZEN' | 'WMS';

export interface StockSettingValues {
  'stock.writesMode': WritesMode;
  /** Receipts land in QC hold (true) or straight in available (false). */
  'stock.qcOnReceipt': boolean;
  'stock.nearExpiryDays': number;
  /** W4.05 "Stock release: Controlled via OMS approval". */
  'stock.releasePolicy': 'CONTROLLED' | 'AUTO';
  /** Categories whose units always get a unit QR. */
  'stock.serializedCategoryIds': string[];
  /** Cutover freeze limit and rollback window (§2a.1). */
  'stock.freezeMaxMinutes': number;
  'stock.rollbackWindowHours': number;
  /** Cutover state (set by the cutover service). */
  'stock.cutover': CutoverState | null;
}

/** Settings with code defaults (rows in `warehouse_settings` override them). */
export const STOCK_SETTINGS: StockSettingValues = {
  'stock.writesMode': 'INVENTORY',
  'stock.qcOnReceipt': true,
  'stock.nearExpiryDays': 90,
  'stock.releasePolicy': 'CONTROLLED',
  'stock.serializedCategoryIds': [],
  'stock.freezeMaxMinutes': 120,
  'stock.rollbackWindowHours': 72,
  'stock.cutover': null,
};
export type StockSettingKey = keyof StockSettingValues;

export interface CutoverState {
  phase: 'FROZEN' | 'ACTIVE' | 'ROLLED_BACK';
  frozenAt?: string;
  freezeDeadline?: string;
  activatedAt?: string;
  rolledBackAt?: string;
  reason?: string;
  report?: Record<string, unknown>;
}

/** Units → kg for one SKU (null when the weight is unknown). */
export const kgOf = (units: number, weightGrams: number | null): number | null =>
  weightGrams === null || weightGrams <= 0 ? null : Math.round(units * weightGrams) / 1000;
