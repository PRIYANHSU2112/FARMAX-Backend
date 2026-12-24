import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { WarehouseScope } from '../../middleware/access.js';
import { SOR_MAX_DAYS } from '../stock/index.js';

export type OwnershipRuleRow = Prisma.WmsOwnershipRuleGetPayload<object>;
export type TitleEventRow = Prisma.WmsTitleEventGetPayload<object>;
export type TitleInsert = Prisma.WmsTitleEventUncheckedCreateInput;

const PHYS = Prisma.sql`(p."qcHold" + p."available" + p."reserved" + p."picked" + p."packed" + p."quarantined" + p."damaged" + p."expired" + p."returned")`;
const PRICE = Prisma.sql`COALESCE(v."sellingPrice", v."mrp", 0)`;
const whIn = (col: Prisma.Sql, scope: WarehouseScope, warehouseId?: string) =>
  warehouseId !== undefined
    ? Prisma.sql`${col} = ${warehouseId}::uuid`
    : scope === 'ALL'
      ? Prisma.sql`true`
      : Prisma.sql`${col} = ANY(${[...scope]}::uuid[])`;

/** A vendor-owned allocation of a shipment, with what title needs (lines + active rule). */
export interface TitleAllocation {
  allocationId: string;
  /** Shipment status and order (D-84 decisions on returned units). */
  status: string;
  orderId: string;
  lineNo: number;
  orderLineNo: number | null;
  warehouseId: string;
  variantId: string;
  batchId: string;
  ownerType: 'SOR' | 'JIT';
  vendorId: string;
  qty: number;
  pickedQty: number;
  dispatchedQty: number;
  deliveredQty: number;
  unitPricePaise: bigint;
  /** The order line: its units and, for all of them, the offers this vendor pays for / the membership saving. */
  lineQty: number;
  vendorDiscountPaise: bigint;
  farmxDiscountPaise: bigint;
  ruleId: string | null;
  titleTrigger: string;
  sku: string | null;
  gstRate: string | null;
}

export interface SorDueRow {
  warehouseId: string;
  vendorId: string;
  variantId: string;
  batchId: string;
  batchNo: string;
  sku: string | null;
  productName: string | null;
  vendorName: string | null;
  units: number;
  available: number;
  value: string;
  firstReceivedAt: Date;
  /** Date of the vendor's challan: day 0 of the return window (D-84). */
  challanDate: Date;
  windowDays: number;
  dueOn: Date;
  ruleId: string | null;
}

/** Only place that touches ownership rules, title events, ownership reviews and SOR flags (D-77 W19). */
export class ConsignmentRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  // ── W19.02 ownership rules ──

  rules(
    f: { vendorId?: string; variantId?: string; status?: string[] },
    limit: number,
    after: { at: Date; id: string } | null,
  ): Promise<OwnershipRuleRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsOwnershipRule.findMany({
        where: {
          ...(f.vendorId === undefined ? {} : { vendorId: f.vendorId }),
          ...(f.variantId === undefined ? {} : { variantId: f.variantId }),
          ...(f.status === undefined ? {} : { status: { in: f.status } }),
          ...(after === null
            ? {}
            : {
                OR: [
                  { createdAt: { lt: after.at } },
                  { createdAt: after.at, id: { lt: after.id } },
                ],
              }),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      }),
    );
  }

  rule(id: string): Promise<OwnershipRuleRow | null> {
    return withPrismaErrors(() => this.db.wmsOwnershipRule.findUnique({ where: { id } }));
  }

  async lockRule(tx: Tx, id: string): Promise<OwnershipRuleRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_ownership_rules" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsOwnershipRule.findUnique({ where: { id } });
  }

  /** The ACTIVE rule of a vendor × SKU, locked (activation swaps it). */
  async lockActiveRule(
    tx: Tx,
    vendorId: string,
    variantId: string,
  ): Promise<OwnershipRuleRow | null> {
    const [r] = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "warehouse_ownership_rules"
      WHERE "vendorId" = ${vendorId}::uuid AND "variantId" = ${variantId}::uuid AND "status" = 'ACTIVE'
      FOR UPDATE`;
    return r === undefined ? null : tx.wmsOwnershipRule.findUnique({ where: { id: r.id } });
  }

  createRule(tx: Tx, data: Prisma.WmsOwnershipRuleUncheckedCreateInput) {
    return tx.wmsOwnershipRule.create({ data });
  }

  updateRule(tx: Tx, id: string, data: Prisma.WmsOwnershipRuleUncheckedUpdateInput) {
    return tx.wmsOwnershipRule.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
    });
  }

  /** Activation mirrors the model into the vendor SKU row (receipt default). */
  mirrorModel(tx: Tx, vendorId: string, variantId: string, model: OwnershipRuleRow['model']) {
    return tx.$executeRaw`
      INSERT INTO "warehouse_vendor_variants" ("vendorId", "variantId", "ownershipModel", "updatedAt")
      VALUES (${vendorId}::uuid, ${variantId}::uuid, ${model}::"WmsOwnerType", (now() AT TIME ZONE 'UTC'))
      ON CONFLICT ("vendorId", "variantId") DO UPDATE SET "ownershipModel" = EXCLUDED."ownershipModel", "updatedAt" = (now() AT TIME ZONE 'UTC')`;
  }

  // ── W19.03 title events ──

  /**
   * Vendor-owned allocations of a shipment (not released) with the line quantities and the
   * ACTIVE ownership rule; empty for FarmX stock (the common case: one indexed query).
   * `withReleased`: also the lots of a shipment that came back to the warehouse.
   */
  titleAllocations(
    tx: Tx | undefined,
    shipmentId: string,
    withReleased = false,
  ): Promise<TitleAllocation[]> {
    return (tx ?? this.db).$queryRaw<TitleAllocation[]>`
      SELECT a."id" AS "allocationId", s."status"::text AS "status", s."orderId", a."lineNo", l."orderLineNo", a."warehouseId", a."variantId", a."batchId",
        p."ownerType"::text AS "ownerType", COALESCE(p."vendorId", b."vendorId") AS "vendorId",
        a."qty", a."pickedQty", l."dispatchedQty", l."deliveredQty",
        ROUND(l."unitPrice" * 100)::bigint AS "unitPricePaise",
        COALESCE(o."qty", 1) AS "lineQty",
        ROUND(COALESCE((o."vendorDiscounts" ->> COALESCE(p."vendorId", b."vendorId")::text)::numeric, 0) * 100)::bigint AS "vendorDiscountPaise",
        ROUND(COALESCE(o."memberDiscount", 0) * 100)::bigint AS "farmxDiscountPaise",
        r."id" AS "ruleId", COALESCE(a."titleTrigger", r."titleTrigger", 'FULFILMENT') AS "titleTrigger",
        v."sku", v."gstRate"::text AS "gstRate"
      FROM "warehouse_lot_allocations" a
      JOIN "warehouse_stock_positions" p ON p."id" = a."positionId"
      JOIN "warehouse_batches" b ON b."id" = a."batchId"
      JOIN "warehouse_shipment_lines" l ON l."shipmentId" = a."shipmentId" AND l."lineNo" = a."lineNo"
      JOIN "warehouse_shipments" s ON s."id" = a."shipmentId"
      LEFT JOIN "warehouse_order_lines" o ON o."orderId" = s."orderId" AND o."lineNo" = l."orderLineNo"
      LEFT JOIN "warehouse_ownership_rules" r ON r."status" = 'ACTIVE'
        AND r."vendorId" = COALESCE(p."vendorId", b."vendorId") AND r."variantId" = a."variantId"
      LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = a."variantId"
      WHERE a."shipmentId" = ${shipmentId}::uuid ${withReleased ? Prisma.empty : Prisma.sql`AND a."status" <> 'RELEASED'`}
        AND p."ownerType" IN ('SOR', 'JIT') AND COALESCE(p."vendorId", b."vendorId") IS NOT NULL
      ORDER BY a."lineNo", a."createdAt", a."id"`;
  }

  /**
   * D-84: fixes when title passes on every vendor-owned lot not fixed yet: the active rule, else
   * dispatch for lots allocated from the cut-over on, else the old default. A later change of the rule
   * or of the setting never moves goods that are already on their way.
   */
  async freezeTriggers(tx: Tx, shipmentId: string, cutoverAt: string | null): Promise<void> {
    await tx.$executeRaw`
      UPDATE "warehouse_lot_allocations" a SET "titleTrigger" = COALESCE(
        (SELECT r."titleTrigger" FROM "warehouse_ownership_rules" r WHERE r."status" = 'ACTIVE'
          AND r."vendorId" = COALESCE(p."vendorId", b."vendorId") AND r."variantId" = a."variantId" LIMIT 1),
        CASE WHEN a."createdAt" >= ${cutoverAt === null ? null : new Date(cutoverAt)}::timestamp THEN 'DISPATCH' ELSE 'FULFILMENT' END)
      FROM "warehouse_stock_positions" p, "warehouse_batches" b
      WHERE p."id" = a."positionId" AND b."id" = a."batchId" AND a."shipmentId" = ${shipmentId}::uuid
        AND a."titleTrigger" IS NULL AND a."status" <> 'RELEASED'
        AND p."ownerType" IN ('SOR', 'JIT') AND COALESCE(p."vendorId", b."vendorId") IS NOT NULL`;
  }

  /** When a shipment was delivered (null = not yet). */
  async deliveredAt(shipmentId: string): Promise<Date | null> {
    const [r] = await this.db.$queryRaw<{ at: Date | null }[]>`
      SELECT COALESCE("deliveredAt", "fulfilledAt") AS "at" FROM "warehouse_shipments"
      WHERE "id" = ${shipmentId}::uuid AND "status" IN ('DELIVERED', 'FULFILLED')`;
    return r?.at ?? null;
  }

  /** Insert-once (unique source × key); returns the ids actually written (replays write nothing). */
  async insertTitles(tx: Tx, rows: readonly TitleInsert[]): Promise<string[]> {
    if (rows.length === 0) return [];
    const r = await tx.wmsTitleEvent.createManyAndReturn({
      data: [...rows],
      skipDuplicates: true,
      select: { id: true },
    });
    return r.map((x) => x.id);
  }

  /** TRANSFER events of a shipment's lots with the units not yet reversed or kept. */
  async openTransfers(tx: Tx, shipmentId: string) {
    // Lock first, then read in a new statement (fresh snapshot): two returns of one shipment
    // decided at once never settle the same units twice.
    await tx.$queryRaw`SELECT 1 FROM "warehouse_title_events"
      WHERE "shipmentId" = ${shipmentId}::uuid AND "kind" = 'TRANSFER' ORDER BY "id" FOR UPDATE`;
    return tx.$queryRaw<(TitleEventRow & { open: number })[]>`
      SELECT t.*, (t."qty" - COALESCE((SELECT SUM(x."qty") FROM "warehouse_title_events" x
        WHERE x."reversesId" = t."id"), 0))::int AS "open"
      FROM "warehouse_title_events" t
      WHERE t."shipmentId" = ${shipmentId}::uuid AND t."kind" = 'TRANSFER' AND t."sourceType" = 'ALLOCATION'
      ORDER BY t."occurredAt" DESC, t."id" DESC`;
  }

  /** Selling price, else MRP, in paise (LOSS snapshot), read in the caller's tx. */
  async listPrices(tx: Tx, variantIds: readonly string[]): Promise<Map<string, bigint>> {
    if (variantIds.length === 0) return new Map();
    const rows = await tx.$queryRaw<{ variantId: string; p: bigint | null }[]>`
      SELECT "variantId", ROUND(COALESCE("sellingPrice", "mrp") * 100)::bigint AS "p"
      FROM "warehouse_variant_projection" WHERE "variantId" = ANY(${[...new Set(variantIds)]}::uuid[])`;
    return new Map(rows.flatMap((r) => (r.p === null ? [] : [[r.variantId, r.p] as const])));
  }

  titleEvents(
    scope: WarehouseScope,
    f: {
      vendorId?: string;
      kind?: string;
      warehouseId?: string;
      from?: Date;
      to?: Date;
      reviewed?: boolean;
    },
    limit: number,
    after: { at: Date; id: string } | null,
  ): Promise<TitleEventRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsTitleEvent.findMany({
        where: {
          ...(f.warehouseId !== undefined
            ? { warehouseId: f.warehouseId }
            : scope === 'ALL'
              ? {}
              : { warehouseId: { in: [...scope] } }),
          ...(f.vendorId === undefined ? {} : { vendorId: f.vendorId }),
          ...(f.kind === undefined ? {} : { kind: f.kind }),
          ...(f.reviewed === undefined ? {} : { reviewedAt: f.reviewed ? { not: null } : null }),
          ...(f.from === undefined && f.to === undefined
            ? {}
            : {
                occurredAt: {
                  ...(f.from === undefined ? {} : { gte: f.from }),
                  ...(f.to === undefined ? {} : { lt: f.to }),
                },
              }),
          ...(after === null
            ? {}
            : {
                OR: [
                  { occurredAt: { lt: after.at } },
                  { occurredAt: after.at, id: { lt: after.id } },
                ],
              }),
        },
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      }),
    );
  }

  /** vendor-service reads: SKU facts of a title event and a vendor (internal routes). */
  async variantFacts(variantId: string) {
    const [r] = await this.db.$queryRaw<
      { sku: string; name: string; gstRate: string | null; hsnCode: string | null }[]
    >`
      SELECT "sku", "name", "gstRate"::text AS "gstRate", "hsnCode" FROM "warehouse_variant_projection" WHERE "variantId" = ${variantId}::uuid`;
    return r ?? null;
  }

  /** The GSTIN a warehouse buys and sells under (null = the company's main one). */
  async warehouseGstin(id: string): Promise<string | null> {
    const [r] = await this.db.$queryRaw<{ gstin: string | null }[]>`
      SELECT "gstin" FROM "warehouse_warehouses" WHERE "id" = ${id}::uuid`;
    return r?.gstin ?? null;
  }

  async vendorFacts(id: string) {
    const [r] = await this.db.$queryRaw<
      { id: string; code: string; name: string; gstin: string | null; status: string }[]
    >`
      SELECT "id", "code", "name", "gstin", "status"::text AS "status" FROM "warehouse_vendors" WHERE "id" = ${id}::uuid`;
    return r ?? null;
  }

  titleEvent(id: string): Promise<TitleEventRow | null> {
    return withPrismaErrors(() => this.db.wmsTitleEvent.findUnique({ where: { id } }));
  }

  titlesOf(f: { shipmentId?: string; batchId?: string }): Promise<TitleEventRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsTitleEvent.findMany({
        where:
          f.shipmentId !== undefined ? { shipmentId: f.shipmentId } : { batchId: f.batchId ?? '' },
        orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
        take: 200,
      }),
    );
  }

  /** Attestation once: 0 when someone reviewed it first. */
  reviewTitle(id: string, by: string, remarks: string): Promise<number> {
    return withPrismaErrors(() =>
      this.db.wmsTitleEvent.updateMany({
        where: { id, reviewedAt: null },
        data: { reviewedBy: by, reviewedAt: new Date(), reviewRemarks: remarks },
      }),
    ).then((r) => r.count);
  }

  // ── W19.01 attestation ──

  addOwnershipReview(data: { warehouseId: string | null; remarks: string; reviewedBy: string }) {
    return withPrismaErrors(() => this.db.wmsOwnershipReview.create({ data }));
  }

  lastOwnershipReview() {
    return withPrismaErrors(() =>
      this.db.wmsOwnershipReview.findFirst({ orderBy: { reviewedAt: 'desc' } }),
    );
  }

  // ── W19.06 SOR returns due ──

  /**
   * SOR stock per warehouse × vendor × batch with its return window (active rule, at most 180 days
   * from the vendor's challan) due within `dueWithinDays` (negative days left = overdue). Keyset on (dueOn, batch, vendor, warehouse).
   */
  sorDue(
    scope: WarehouseScope,
    f: { vendorId?: string; warehouseId?: string; dueWithinDays: number },
    limit: number,
    after: [string, string, string, string] | null,
  ): Promise<SorDueRow[]> {
    return this.db.$queryRaw<SorDueRow[]>`
      SELECT * FROM (
        SELECT p."warehouseId", p."vendorId", p."variantId", p."batchId", max(b."batchNo") AS "batchNo",
          max(v."sku") AS "sku", max(v."name") AS "productName", max(wv."name") AS "vendorName",
          SUM(${PHYS})::int AS "units", SUM(p."available")::int AS "available",
          COALESCE(SUM(${PHYS} * ${PRICE}), 0)::text AS "value",
          MIN(p."firstReceivedAt") AS "firstReceivedAt", MIN(p."challanDate") AS "challanDate",
          LEAST(COALESCE(max(r."returnWindowDays"), ${SOR_MAX_DAYS}::int), ${SOR_MAX_DAYS}::int)::int AS "windowDays",
          MIN(p."challanDate") + LEAST(COALESCE(max(r."returnWindowDays"), ${SOR_MAX_DAYS}::int), ${SOR_MAX_DAYS}::int) AS "dueOn",
          max(r."id"::text)::uuid AS "ruleId"
        FROM "warehouse_stock_positions" p
        JOIN "warehouse_batches" b ON b."id" = p."batchId"
        LEFT JOIN "warehouse_ownership_rules" r
          ON r."status" = 'ACTIVE' AND r."vendorId" = p."vendorId" AND r."variantId" = p."variantId"
        LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = p."variantId"
        LEFT JOIN "warehouse_vendors" wv ON wv."id" = p."vendorId"
        WHERE p."ownerType" = 'SOR' AND p."vendorId" IS NOT NULL AND ${PHYS} > 0
          AND ${whIn(Prisma.sql`p."warehouseId"`, scope, f.warehouseId)}
          ${f.vendorId === undefined ? Prisma.empty : Prisma.sql`AND p."vendorId" = ${f.vendorId}::uuid`}
        GROUP BY p."warehouseId", p."vendorId", p."variantId", p."batchId"
      ) d
      WHERE d."dueOn" <= (now() AT TIME ZONE 'Asia/Kolkata')::date + ${f.dueWithinDays}::int
        ${after === null ? Prisma.empty : Prisma.sql`AND (d."dueOn", d."batchId", d."vendorId", d."warehouseId") > (${after[0]}::date, ${after[1]}::uuid, ${after[2]}::uuid, ${after[3]}::uuid)`}
      ORDER BY d."dueOn", d."batchId", d."vendorId", d."warehouseId"
      LIMIT ${limit + 1}`;
  }

  /** Steps already taken for these rows (DUE / RTV flags). */
  async flags(keys: readonly { warehouseId: string; batchId: string; vendorId: string }[]) {
    if (keys.length === 0) return [];
    return withPrismaErrors(() =>
      this.db.wmsSorFlag.findMany({
        where: {
          OR: keys.map((k) => ({
            warehouseId: k.warehouseId,
            batchId: k.batchId,
            vendorId: k.vendorId,
          })),
        },
      }),
    );
  }

  /** The job's step, once per warehouse × batch × vendor × kind: false when it was already taken. */
  async flag(tx: Tx | undefined, d: Prisma.WmsSorFlagUncheckedCreateInput): Promise<boolean> {
    const r = await (tx ?? this.db).wmsSorFlag.createMany({ data: [d], skipDuplicates: true });
    return r.count === 1;
  }

  setFlagRtv(tx: Tx, k: { warehouseId: string; batchId: string; vendorId: string }, rtvId: string) {
    return tx.wmsSorFlag.update({
      where: { warehouseId_batchId_vendorId_kind: { ...k, kind: 'RTV' } },
      data: { rtvId },
    });
  }
}
