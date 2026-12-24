import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

export type IncidentRow = Prisma.WmsDamageIncidentGetPayload<object>;
export type IncidentInsert = Prisma.WmsDamageIncidentUncheckedCreateInput;

const PHYS = Prisma.sql`(p."qcHold" + p."available" + p."reserved" + p."picked" + p."packed" + p."quarantined" + p."damaged" + p."expired" + p."returned")`;
const PRICE = Prisma.sql`COALESCE(v."sellingPrice", v."mrp", 0)`;
const IST_TODAY = Prisma.sql`(now() AT TIME ZONE 'Asia/Kolkata')::date`;

export interface PositionRow {
  id: string;
  warehouseId: string;
  warehouseName: string;
  variantId: string;
  batchId: string;
  batchNo: string;
  binId: string | null;
  binCode: string | null;
  item: string | null;
  pack: string | null;
  sku: string | null;
  expiryDate: Date | null;
  mfgDate: Date | null;
  shelfLifeMonths: number | null;
  price: string;
  onHand: number;
  reserved: number;
  available: number;
  held: number;
  expired: number;
}

export interface BatchRow {
  warehouseId: string;
  warehouseName: string;
  variantId: string;
  batchId: string;
  batchNo: string;
  item: string | null;
  pack: string | null;
  expiryDate: Date | null;
  mfgDate: Date | null;
  shelfLifeMonths: number | null;
  price: string;
  units: number;
  held: number;
  expired: number;
  categoryId: string | null;
  sku: string | null;
  available: number;
  receivedAt: Date;
}

export interface ConsignmentRow {
  id: string;
  rcvNo: string;
  warehouseId: string;
  warehouseName: string;
  poNo: string | null;
  createdAt: Date;
  grnPostedAt: Date | null;
  open: boolean;
}

export interface ConsignmentLineRow {
  receivingId: string;
  lineNo: number;
  createdAt: Date;
  variantId: string;
  batchId: string | null;
  batchNo: string | null;
  expiryDate: Date | null;
  mfgDate: Date | null;
  shelfLifeMonths: number | null;
  item: string | null;
  pack: string | null;
  price: string;
  expectedQty: number;
  countedQty: number;
  damagedQty: number;
  received: number;
}

export interface BatchTotals {
  batchId: string;
  received: number;
  phys: number;
  held: number;
  sold: number;
}

/** Only place that reads stock for the vendor portal (D-79 P7); every query names the vendor. */
export class VendorStockRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  vendorStatus(id: string) {
    return withPrismaErrors(() => this.db.wmsVendor.findUnique({ where: { id }, select: { status: true } }));
  }

  /** Nodes a vendor portal user may pick (ACTIVE / LIMITED), with their storage zones. */
  nodes() {
    return withPrismaErrors(() =>
      this.db.wmsWarehouse.findMany({
        where: { status: { in: ['ACTIVE', 'LIMITED'] } },
        select: { id: true, code: true, name: true, status: true },
        orderBy: { name: 'asc' },
        take: 100,
      }),
    );
  }

  zones(warehouseIds: readonly string[]) {
    if (warehouseIds.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      this.db.wmsZone.findMany({
        where: { warehouseId: { in: [...warehouseIds] }, status: 'ACTIVE' },
        select: { id: true, warehouseId: true, code: true, name: true },
        orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
      }),
    );
  }

  // ── inventory (#73–76, #78) ──

  nodeTotals(vendorId: string) {
    return this.db.$queryRaw<{ warehouseId: string; name: string; status: string; units: number; value: string }[]>`
      SELECT p."warehouseId", max(w."name") AS "name", max(w."status"::text) AS "status",
        SUM(${PHYS})::int AS "units", COALESCE(SUM(${PHYS} * ${PRICE}), 0)::text AS "value"
      FROM "warehouse_stock_positions" p
      JOIN "warehouse_warehouses" w ON w."id" = p."warehouseId"
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = p."variantId"
      WHERE p."vendorId" = ${vendorId}::uuid AND ${PHYS} > 0
      GROUP BY p."warehouseId"
      ORDER BY max(w."name")`;
  }

  /** The vendor's positions, keyset on (warehouse, expiry, id); status = AVAILABLE · QUARANTINED · EXPIRED. */
  positions(
    vendorId: string,
    f: { warehouseId?: string; binId?: string; status?: string; q?: string },
    limit: number,
    after: [string, string, string] | null,
  ) {
    const expired = Prisma.sql`(p."expired" > 0 OR p."expiryDate" < ${IST_TODAY})`;
    const held = Prisma.sql`(p."quarantined" + p."damaged" > 0)`;
    const status =
      f.status === 'EXPIRED'
        ? Prisma.sql`AND ${expired}`
        : f.status === 'QUARANTINED'
          ? Prisma.sql`AND ${held} AND NOT ${expired}`
          : f.status === 'AVAILABLE'
            ? Prisma.sql`AND NOT ${held} AND NOT ${expired}`
            : Prisma.empty;
    const like = f.q === undefined ? null : `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return this.db.$queryRaw<PositionRow[]>`
      SELECT p."id", p."warehouseId", w."name" AS "warehouseName", p."variantId", p."batchId", b."batchNo",
        p."binId", bin."code" AS "binCode", v."name" AS "item", v."packLabel" AS "pack", v."sku",
        p."expiryDate", b."mfgDate", v."shelfLifeMonths", ${PRICE}::text AS "price",
        ${PHYS}::int AS "onHand", (p."reserved" + p."picked" + p."packed")::int AS "reserved",
        p."available"::int AS "available", (p."quarantined" + p."damaged")::int AS "held", p."expired"::int AS "expired"
      FROM "warehouse_stock_positions" p
      JOIN "warehouse_warehouses" w ON w."id" = p."warehouseId"
      JOIN "warehouse_batches" b ON b."id" = p."batchId"
      LEFT JOIN "warehouse_bins" bin ON bin."id" = p."binId"
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = p."variantId"
      WHERE p."vendorId" = ${vendorId}::uuid AND ${PHYS} > 0
        ${f.warehouseId === undefined ? Prisma.empty : Prisma.sql`AND p."warehouseId" = ${f.warehouseId}::uuid`}
        ${f.binId === undefined ? Prisma.empty : Prisma.sql`AND p."binId" = ${f.binId}::uuid`}
        ${status}
        ${like === null ? Prisma.empty : Prisma.sql`AND (v."name" ILIKE ${like} OR v."sku" ILIKE ${like} OR b."batchNo" ILIKE ${like})`}
        ${
          after === null
            ? Prisma.empty
            : Prisma.sql`AND (p."warehouseId", COALESCE(p."expiryDate", '9999-12-31'::date), p."id") > (${after[0]}::uuid, ${after[1]}::date, ${after[2]}::uuid)`
        }
      ORDER BY p."warehouseId", COALESCE(p."expiryDate", '9999-12-31'::date), p."id"
      LIMIT ${limit + 1}`;
  }

  /** Every bin of one zone (layout only). */
  zoneBins(warehouseId: string, zoneId: string) {
    return this.db.$queryRaw<{ id: string; code: string; rackCode: string; level: number | null; position: number | null }[]>`
      SELECT bin."id", bin."code", r."code" AS "rackCode", bin."level", bin."position"
      FROM "warehouse_bins" bin JOIN "warehouse_racks" r ON r."id" = bin."rackId"
      WHERE bin."warehouseId" = ${warehouseId}::uuid AND bin."zoneId" = ${zoneId}::uuid AND bin."status" = 'ACTIVE'
      ORDER BY r."code", bin."level" NULLS LAST, bin."position" NULLS LAST, bin."code"
      LIMIT 3000`;
  }

  /** The vendor's own stock per bin of one zone (other vendors' stock never leaves this query). */
  zoneStock(vendorId: string, warehouseId: string, zoneId: string) {
    return this.db.$queryRaw<{ binId: string; units: number; held: number; expiryDate: Date | null; mfgDate: Date | null; shelfLifeMonths: number | null }[]>`
      SELECT p."binId", ${PHYS}::int AS "units", (p."quarantined" + p."damaged")::int AS "held",
        p."expiryDate", b."mfgDate", v."shelfLifeMonths"
      FROM "warehouse_stock_positions" p
      JOIN "warehouse_bins" bin ON bin."id" = p."binId"
      JOIN "warehouse_batches" b ON b."id" = p."batchId"
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = p."variantId"
      WHERE p."vendorId" = ${vendorId}::uuid AND p."warehouseId" = ${warehouseId}::uuid AND bin."zoneId" = ${zoneId}::uuid AND ${PHYS} > 0`;
  }

  bin(binId: string) {
    return withPrismaErrors(() => this.db.wmsBin.findUnique({ where: { id: binId }, select: { id: true, code: true, warehouseId: true } }));
  }

  /** Latest stock moves of these batches in one bin (the vendor's batches only). */
  binMoves(binId: string, batchIds: readonly string[]) {
    if (batchIds.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      this.db.wmsStockMovement.findMany({
        where: { batchId: { in: [...batchIds] }, OR: [{ binId }, { fromBinId: binId }], ownerType: { in: ['SOR', 'JIT'] } },
        select: { createdAt: true, qty: true, type: true },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
    );
  }

  // ── expiry (#87–90) ──

  /** Vendor stock per node × SKU × batch (non-zero), for tiers and the write-off projection. */
  /** Warehouses that serve any of these districts (D-79 P8 territory events). */
  async warehousesForDistricts(districts: readonly string[]): Promise<string[]> {
    const rows = await this.db.$queryRaw<{ warehouseId: string }[]>`
      SELECT DISTINCT "warehouseId" FROM "warehouse_service_areas" WHERE lower("district") = ANY(${districts.map((d) => d.toLowerCase())}::text[])`;
    return rows.map((r) => r.warehouseId);
  }

  batches(vendorId: string, f: { warehouseId?: string }, limit: number) {
    return this.db.$queryRaw<BatchRow[]>`
      SELECT p."warehouseId", max(w."name") AS "warehouseName", p."variantId", p."batchId", max(b."batchNo") AS "batchNo",
        max(v."name") AS "item", max(v."packLabel") AS "pack", max(p."expiryDate") AS "expiryDate", max(b."mfgDate") AS "mfgDate",
        max(v."shelfLifeMonths")::int AS "shelfLifeMonths", max(${PRICE})::text AS "price",
        SUM(${PHYS})::int AS "units", SUM(p."quarantined" + p."damaged")::int AS "held", SUM(p."expired")::int AS "expired",
        max(v."categoryId"::text) AS "categoryId", max(v."sku") AS "sku", SUM(p."available")::int AS "available", min(b."createdAt") AS "receivedAt"
      FROM "warehouse_stock_positions" p
      JOIN "warehouse_warehouses" w ON w."id" = p."warehouseId"
      JOIN "warehouse_batches" b ON b."id" = p."batchId"
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = p."variantId"
      WHERE p."vendorId" = ${vendorId}::uuid AND ${PHYS} > 0
        ${f.warehouseId === undefined ? Prisma.empty : Prisma.sql`AND p."warehouseId" = ${f.warehouseId}::uuid`}
      GROUP BY p."warehouseId", p."variantId", p."batchId"
      ORDER BY max(p."expiryDate") NULLS LAST, p."batchId", p."warehouseId"
      LIMIT ${limit}`;
  }

  /** Net units sold (TRANSFER − REVERSAL) per node × SKU since a day. */
  offtake(vendorId: string, since: string) {
    return this.db.$queryRaw<{ warehouseId: string; variantId: string; units: number }[]>`
      SELECT "warehouseId", "variantId",
        SUM(CASE WHEN "kind" = 'REVERSAL' THEN -"qty" WHEN "kind" = 'TRANSFER' THEN "qty" ELSE 0 END)::int AS "units"
      FROM "warehouse_title_events"
      WHERE "vendorId" = ${vendorId}::uuid AND "occurredAt" >= ${since}::date
      GROUP BY "warehouseId", "variantId"`;
  }

  /** Open disposition work on these batches (hold awaiting disposition, RTV, write-off, incident). */
  async openDispositions(vendorId: string, batchIds: readonly string[]): Promise<Set<string>> {
    if (batchIds.length === 0) return new Set();
    const rows = await this.db.$queryRaw<{ key: string }[]>`
      SELECT DISTINCT l."batchId"::text || ':' || r."warehouseId"::text AS "key"
        FROM "warehouse_vendor_returns" r JOIN "warehouse_vendor_return_lines" l ON l."vendorReturnId" = r."id"
        WHERE r."vendorId" = ${vendorId}::uuid AND r."status" IN ('DRAFT', 'APPROVED') AND l."batchId" = ANY(${[...batchIds]}::uuid[])
      UNION
      SELECT DISTINCT "batchId"::text || ':' || "warehouseId"::text FROM "warehouse_write_offs"
        WHERE "status" IN ('DRAFT', 'PENDING_QA', 'PENDING_FINANCE', 'APPROVED') AND "batchId" = ANY(${[...batchIds]}::uuid[])
      UNION
      SELECT DISTINCT "batchId"::text || ':' || "warehouseId"::text FROM "warehouse_damage_incidents"
        WHERE "vendorId" = ${vendorId}::uuid AND "status" IN ('AWAITING_ELECTION', 'RETURN_CHOSEN', 'DESTROY_CHOSEN') AND "batchId" = ANY(${[...batchIds]}::uuid[])`;
    return new Set(rows.map((r) => r.key));
  }

  // ── consignments (#69–72) ──

  /** Received vendor-owned (SOR / JIT) goods, one row per posted receiving; open = stock left. */
  consignments(
    vendorId: string,
    f: { status?: 'open' | 'closed'; q?: string; from?: string; to?: string; ids?: readonly string[] },
    limit: number,
    after: [string, string] | null,
  ) {
    const like = f.q === undefined ? null : `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const open = Prisma.sql`EXISTS (
      SELECT 1 FROM "warehouse_receiving_lines" l2
      JOIN "warehouse_batches" b2 ON b2."variantId" = l2."variantId" AND b2."batchNo" = l2."batchNo"
      JOIN "warehouse_stock_positions" p ON p."batchId" = b2."id" AND p."vendorId" = ${vendorId}::uuid
      WHERE l2."receivingId" = r."id" AND l2."ownerType" IN ('SOR', 'JIT') AND ${PHYS} > 0)`;
    return this.db.$queryRaw<ConsignmentRow[]>`
      SELECT r."id", r."rcvNo", r."warehouseId", w."name" AS "warehouseName", r."poNo", r."createdAt", r."grnPostedAt", ${open} AS "open"
      FROM "warehouse_receivings" r
      JOIN "warehouse_warehouses" w ON w."id" = r."warehouseId"
      WHERE r."vendorId" = ${vendorId}::uuid AND r."status" = 'GRN_POSTED'
        AND EXISTS (SELECT 1 FROM "warehouse_receiving_lines" l WHERE l."receivingId" = r."id" AND l."ownerType" IN ('SOR', 'JIT'))
        ${f.ids === undefined ? Prisma.empty : Prisma.sql`AND r."id" = ANY(${[...f.ids]}::uuid[])`}
        ${f.status === 'open' ? Prisma.sql`AND ${open}` : f.status === 'closed' ? Prisma.sql`AND NOT ${open}` : Prisma.empty}
        ${like === null ? Prisma.empty : Prisma.sql`AND (r."rcvNo" ILIKE ${like} OR r."poNo" ILIKE ${like} OR r."searchText" ILIKE ${like})`}
        ${f.from === undefined ? Prisma.empty : Prisma.sql`AND r."createdAt" >= ${f.from}::date`}
        ${f.to === undefined ? Prisma.empty : Prisma.sql`AND r."createdAt" < ${f.to}::date + 1`}
        ${after === null ? Prisma.empty : Prisma.sql`AND (r."createdAt", r."id") < (${after[0]}::timestamptz, ${after[1]}::uuid)`}
      ORDER BY r."createdAt" DESC, r."id" DESC
      LIMIT ${limit + 1}`;
  }

  /** D-79 P10 vendor search: own batches by batch-number prefix (≤ 5) and the receiving each came in on. */
  searchBatches(vendorId: string, q: string) {
    const like = `${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return this.db.$queryRaw<{ id: string; batchNo: string; item: string | null; expiryDate: Date | null; consignmentId: string | null }[]>`
      SELECT DISTINCT ON (b."batchNo", b."id") b."id", b."batchNo", v."name" AS "item", b."expiryDate",
        (SELECT l."receivingId" FROM "warehouse_receiving_lines" l JOIN "warehouse_receivings" r ON r."id" = l."receivingId"
          WHERE l."variantId" = b."variantId" AND l."batchNo" = b."batchNo" AND r."vendorId" = ${vendorId}::uuid AND r."status" = 'GRN_POSTED'
          ORDER BY r."createdAt" LIMIT 1) AS "consignmentId"
      FROM "warehouse_stock_positions" p
      JOIN "warehouse_batches" b ON b."id" = p."batchId"
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = b."variantId"
      WHERE p."vendorId" = ${vendorId}::uuid AND b."batchNo" ILIKE ${like}
      ORDER BY b."batchNo", b."id"
      LIMIT 5`;
  }

  /** Vendor-owned lines of these receivings with their batch and SKU facts. */
  consignmentLines(vendorId: string, receivingIds: readonly string[]) {
    if (receivingIds.length === 0) return Promise.resolve([]);
    return this.db.$queryRaw<ConsignmentLineRow[]>`
      SELECT l."receivingId", l."lineNo", r."createdAt", l."variantId", b."id" AS "batchId", l."batchNo",
        COALESCE(b."expiryDate", l."expiryDate") AS "expiryDate", COALESCE(b."mfgDate", l."mfgDate") AS "mfgDate",
        v."shelfLifeMonths", v."name" AS "item", v."packLabel" AS "pack", ${PRICE}::text AS "price",
        l."expectedQty", l."countedQty", l."damagedQty", GREATEST(l."countedQty" - l."damagedQty", 0)::int AS "received"
      FROM "warehouse_receiving_lines" l
      JOIN "warehouse_receivings" r ON r."id" = l."receivingId"
      LEFT JOIN "warehouse_batches" b ON b."variantId" = l."variantId" AND b."batchNo" = l."batchNo"
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = l."variantId"
      WHERE l."receivingId" = ANY(${[...receivingIds]}::uuid[]) AND r."vendorId" = ${vendorId}::uuid
        AND l."ownerType" IN ('SOR', 'JIT')
      ORDER BY l."receivingId", l."lineNo"`;
  }

  /** Units of the same batch received earlier (FIFO base of each consignment line): (createdAt, id) before the line's receiving. */
  receivedBefore(vendorId: string, keys: readonly { batchId: string; at: Date; receivingId: string }[]) {
    if (keys.length === 0) return Promise.resolve([]);
    return this.db.$queryRaw<{ batchId: string; receivingId: string; units: number }[]>`
      SELECT k."batchId", k."receivingId",
        COALESCE((SELECT SUM(GREATEST(l."countedQty" - l."damagedQty", 0)) FROM "warehouse_receivings" r
          JOIN "warehouse_receiving_lines" l ON l."receivingId" = r."id"
          WHERE r."vendorId" = ${vendorId}::uuid AND r."status" = 'GRN_POSTED' AND (r."createdAt", r."id") < (k."at", k."receivingId")
            AND l."variantId" = b."variantId" AND l."batchNo" = b."batchNo" AND l."ownerType" IN ('SOR', 'JIT')), 0)::int AS "units"
      FROM unnest(${keys.map((k) => k.batchId)}::uuid[], ${keys.map((k) => k.at)}::timestamptz[], ${keys.map((k) => k.receivingId)}::uuid[]) AS k("batchId", "at", "receivingId")
      JOIN "warehouse_batches" b ON b."id" = k."batchId"`;
  }

  /** Batch-wide totals for one vendor: received (posted, vendor-owned), in stock, held, sold (net title; KEPT units were counted by their sale). */
  batchTotals(vendorId: string, batchIds: readonly string[]) {
    if (batchIds.length === 0) return Promise.resolve([]);
    const ids = [...batchIds];
    return this.db.$queryRaw<BatchTotals[]>`
      SELECT b."id" AS "batchId",
        COALESCE((SELECT SUM(GREATEST(l."countedQty" - l."damagedQty", 0)) FROM "warehouse_receivings" r
          JOIN "warehouse_receiving_lines" l ON l."receivingId" = r."id"
          WHERE r."vendorId" = ${vendorId}::uuid AND r."status" = 'GRN_POSTED'
            AND l."variantId" = b."variantId" AND l."batchNo" = b."batchNo" AND l."ownerType" IN ('SOR', 'JIT')), 0)::int AS "received",
        COALESCE((SELECT SUM(${PHYS}) FROM "warehouse_stock_positions" p WHERE p."batchId" = b."id" AND p."vendorId" = ${vendorId}::uuid), 0)::int AS "phys",
        COALESCE((SELECT SUM(p."quarantined" + p."damaged" + p."expired") FROM "warehouse_stock_positions" p WHERE p."batchId" = b."id" AND p."vendorId" = ${vendorId}::uuid), 0)::int AS "held",
        COALESCE((SELECT SUM(CASE t."kind" WHEN 'REVERSAL' THEN -t."qty" WHEN 'KEPT' THEN 0 ELSE t."qty" END) FROM "warehouse_title_events" t
          WHERE t."batchId" = b."id" AND t."vendorId" = ${vendorId}::uuid), 0)::int AS "sold"
      FROM "warehouse_batches" b
      WHERE b."id" = ANY(${ids}::uuid[])`;
  }

  /** Day-150 flags already raised (W19.06 DUE) on these batches. */
  async dueFlags(vendorId: string, batchIds: readonly string[]): Promise<Set<string>> {
    if (batchIds.length === 0) return new Set();
    const rows = await withPrismaErrors(() =>
      this.db.wmsSorFlag.findMany({ where: { vendorId, batchId: { in: [...batchIds] }, kind: 'DUE' }, select: { batchId: true } }),
    );
    return new Set(rows.map((r) => r.batchId));
  }

  receiving(vendorId: string, id: string) {
    return withPrismaErrors(() =>
      this.db.wmsReceiving.findFirst({
        where: { id, vendorId, status: 'GRN_POSTED' },
        select: { id: true, rcvNo: true, warehouseId: true, poNo: true, createdAt: true, grnPostedAt: true, inspectionMediaIds: true },
      }),
    );
  }

  // ── damage incidents (#98–100, #268–269) ──

  incidents(
    f: { vendorId?: string; warehouseIds?: 'ALL' | readonly string[]; status?: readonly string[]; from?: string; to?: string },
    limit: number,
    after: { at: Date; id: string } | null,
  ) {
    return withPrismaErrors(() =>
      this.db.wmsDamageIncident.findMany({
        where: {
          ...(f.vendorId === undefined ? {} : { vendorId: f.vendorId }),
          ...(f.warehouseIds === undefined || f.warehouseIds === 'ALL' ? {} : { warehouseId: { in: [...f.warehouseIds] } }),
          ...(f.status === undefined ? {} : { status: { in: [...f.status] } }),
          ...(f.from === undefined && f.to === undefined
            ? {}
            : {
                createdAt: {
                  ...(f.from === undefined ? {} : { gte: new Date(`${f.from}T00:00:00+05:30`) }),
                  ...(f.to === undefined ? {} : { lt: new Date(Date.parse(`${f.to}T00:00:00+05:30`) + 86_400_000) }),
                },
              }),
          ...(after === null ? {} : { OR: [{ createdAt: { lt: after.at } }, { createdAt: after.at, id: { lt: after.id } }] }),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      }),
    );
  }

  incident(id: string) {
    return withPrismaErrors(() => this.db.wmsDamageIncident.findUnique({ where: { id } }));
  }

  async lockIncident(tx: Tx, id: string): Promise<IncidentRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_damage_incidents" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsDamageIncident.findUnique({ where: { id } });
  }

  incidentBySource(sourceType: string, sourceId: string) {
    return withPrismaErrors(() => this.db.wmsDamageIncident.findUnique({ where: { sourceType_sourceId: { sourceType, sourceId } } }));
  }

  createIncident(tx: Tx, d: IncidentInsert) {
    return tx.wmsDamageIncident.create({ data: d });
  }

  updateIncident(tx: Tx, id: string, d: Prisma.WmsDamageIncidentUncheckedUpdateInput) {
    return tx.wmsDamageIncident.update({ where: { id }, data: { ...d, version: { increment: 1 } } });
  }

  /** Source facts of a DAMAGED receiving variance (vendor, batch via the receiving line). */
  async varianceSource(id: string) {
    const [row] = await this.db.$queryRaw<
      { id: string; warehouseId: string; vendorId: string | null; variantId: string; qty: number; value: string; type: string; receivingId: string; batchId: string | null; ownerType: string | null; mediaIds: string[] }[]
    >`
      SELECT x."id", x."warehouseId", COALESCE(l."vendorId", x."vendorId") AS "vendorId", x."variantId", x."qty", x."value"::text AS "value",
        x."type"::text AS "type", x."receivingId", b."id" AS "batchId", l."ownerType"::text AS "ownerType", x."mediaIds"::text[] AS "mediaIds"
      FROM "warehouse_receiving_variances" x
      LEFT JOIN "warehouse_receiving_lines" l ON l."receivingId" = x."receivingId" AND l."lineNo" = x."lineNo"
      LEFT JOIN "warehouse_batches" b ON b."variantId" = l."variantId" AND b."batchNo" = l."batchNo"
      WHERE x."id" = ${id}::uuid`;
    return row ?? null;
  }

  /** Source facts of a quality hold on vendor-owned stock (vendor from the held positions). */
  async holdSource(id: string) {
    const [row] = await this.db.$queryRaw<
      { id: string; warehouseId: string; variantId: string; batchId: string; qty: number; evidenceKeys: string[]; status: string; vendorId: string | null; ownerType: string | null; price: string }[]
    >`
      SELECT h."id", h."warehouseId", h."variantId", h."batchId", h."qty", h."evidenceKeys", h."status"::text AS "status",
        (SELECT p."vendorId" FROM "warehouse_stock_positions" p
          WHERE p."id" = ANY(ARRAY(SELECT (e->>'positionId')::uuid FROM jsonb_array_elements(h."positions") e)) AND p."vendorId" IS NOT NULL LIMIT 1) AS "vendorId",
        (SELECT p."ownerType"::text FROM "warehouse_stock_positions" p
          WHERE p."id" = ANY(ARRAY(SELECT (e->>'positionId')::uuid FROM jsonb_array_elements(h."positions") e)) LIMIT 1) AS "ownerType",
        COALESCE(v."sellingPrice", v."mrp", 0)::text AS "price"
      FROM "warehouse_quality_holds" h
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = h."variantId"
      WHERE h."id" = ${id}::uuid`;
    return row ?? null;
  }

  /** A finished RTV (dispatched / closed) of this vendor at this node carrying the batch. */
  async doneReturn(vendorId: string, warehouseId: string, batchId: string, id: string) {
    const [row] = await this.db.$queryRaw<{ id: string; rtvNo: string }[]>`
      SELECT r."id", r."rtvNo" FROM "warehouse_vendor_returns" r
      WHERE r."id" = ${id}::uuid AND r."vendorId" = ${vendorId}::uuid AND r."warehouseId" = ${warehouseId}::uuid
        AND r."status" IN ('DISPATCHED', 'CLOSED')
        AND EXISTS (SELECT 1 FROM "warehouse_vendor_return_lines" l WHERE l."vendorReturnId" = r."id" AND l."batchId" = ${batchId}::uuid)`;
    return row ?? null;
  }

  /** A posted write-off (destruction certificate attached) of the batch at this node. */
  async doneWriteOff(warehouseId: string, batchId: string, id: string) {
    const [row] = await this.db.$queryRaw<{ id: string; woNo: string }[]>`
      SELECT "id", "woNo" FROM "warehouse_write_offs"
      WHERE "id" = ${id}::uuid AND "warehouseId" = ${warehouseId}::uuid AND "batchId" = ${batchId}::uuid
        AND "status" = 'POSTED' AND "certificateKey" IS NOT NULL`;
    return row ?? null;
  }
}
