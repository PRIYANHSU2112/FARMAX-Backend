import type { Paginated } from '@farmx/common/types';
import { type Tx, cursorArgs, toPage, withPrismaErrors } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { WarehouseScope } from '../../middleware/access.js';
import type { WarehouseListQuery, WarehouseRecord, WarehouseStatus } from './warehouses.types.js';

const SELECT = {
  id: true,
  code: true,
  name: true,
  type: true,
  status: true,
  parentWarehouseId: true,
  managerUserId: true,
  phone: true,
  email: true,
  addressLine: true,
  landmark: true,
  city: true,
  district: true,
  stateCode: true,
  gstin: true,
  pinCode: true,
  latitude: true,
  longitude: true,
  tagline: true,
  totalAreaSqft: true,
  capacityKg: true,
  temperatureClasses: true,
  isAllocatable: true,
  priority: true,
  servesAllPins: true,
  allPinsPriority: true,
  timezone: true,
  statusReason: true,
  statusChangedAt: true,
  activatedAt: true,
  importedAt: true,
  reviewFields: true,
  version: true,
  coverageVersion: true,
  createdAt: true,
  updatedAt: true,
} as const satisfies Prisma.WmsWarehouseSelect;

type Row = Prisma.WmsWarehouseGetPayload<{ select: typeof SELECT }>;

const toRecord = (r: Row): WarehouseRecord => ({
  ...r,
  latitude: r.latitude?.toString() ?? null,
  longitude: r.longitude?.toString() ?? null,
  capacityKg: r.capacityKg?.toFixed(2) ?? null,
});

/** The search column: lower-case code, name and city (trigram index). */
export const searchTextOf = (w: { code: string; name: string; city: string }): string =>
  `${w.code} ${w.name} ${w.city}`.toLowerCase().slice(0, 400);

/**
 * Who may see what: GLOBAL viewers see everything (drafts included); warehouse-scoped viewers
 * see only their warehouses and never a SETUP draft. Deleted drafts are invisible to everyone.
 */
const visible = (scope: WarehouseScope): Prisma.WmsWarehouseWhereInput =>
  scope === 'ALL'
    ? { deletedAt: null }
    : { deletedAt: null, id: { in: [...scope] }, status: { not: 'SETUP' } };

/** D-78 C52 / D11 rows. */
export interface WarehouseDocRow {
  docType: string;
  mediaKey: string;
  mime: string;
  sizeBytes: number;
  fileName: string | null;
  uploadedAt: Date;
}

export interface BankAccountRow {
  holderName: string;
  ifsc: string;
  last4: string;
  accountCipher: Uint8Array;
  accountKid: string;
  proofKey: string | null;
  proofMime: string | null;
  version: number;
  updatedAt: Date;
}

export interface BankAccountWrite {
  holderName: string;
  ifsc: string;
  last4: string;
  accountCipher: Uint8Array<ArrayBuffer>;
  accountKid: string;
  proofKey: string | null;
  proofMime: string | null;
  updatedBy: string;
}

/** Update payload (the service builds it; only this file touches the Prisma client types). */
export type WarehouseUpdate = Prisma.WmsWarehouseUncheckedUpdateInput;

export type WarehouseWrite = Omit<
  Prisma.WmsWarehouseUncheckedCreateInput,
  'id' | 'version' | 'coverageVersion' | 'createdAt' | 'updatedAt'
>;

/** Only place that touches `warehouse_warehouses` and `warehouse_status_events`. */
export class WarehousesRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  async list(
    query: WarehouseListQuery,
    scope: WarehouseScope,
  ): Promise<{ page: Paginated<WarehouseRecord>; total: number }> {
    const q = query.q?.trim().toLowerCase();
    const where: Prisma.WmsWarehouseWhereInput = {
      ...visible(scope),
      ...(query.type === undefined ? {} : { type: query.type }),
      ...(query.status === undefined
        ? {}
        : scope === 'ALL' || query.status !== 'SETUP'
          ? { status: query.status }
          : { id: { in: [] } }),
      ...(query.stateCode === undefined ? {} : { stateCode: query.stateCode }),
      ...(query.city === undefined ? {} : { city: { equals: query.city, mode: 'insensitive' } }),
      ...(q === undefined || q === '' ? {} : { searchText: { contains: q } }),
    };
    const [rows, total] = await withPrismaErrors(() =>
      Promise.all([
        this.db.wmsWarehouse.findMany({
          where,
          select: SELECT,
          orderBy: { id: 'asc' },
          ...cursorArgs(query),
        }),
        this.db.wmsWarehouse.count({ where }),
      ]),
    );
    return { page: toPage(rows.map(toRecord), query.limit), total };
  }

  /** Every visible warehouse matching the filters (export), at most `max`. */
  async listAll(
    query: Omit<WarehouseListQuery, 'cursor' | 'limit'>,
    scope: WarehouseScope,
    max: number,
  ): Promise<WarehouseRecord[]> {
    const { page } = await this.list({ ...query, limit: max }, scope);
    return page.items;
  }

  async find(id: string, tx?: Tx): Promise<WarehouseRecord | null> {
    const row = await withPrismaErrors(() =>
      (tx ?? this.db).wmsWarehouse.findFirst({ where: { id, deletedAt: null }, select: SELECT }),
    );
    return row === null ? null : toRecord(row);
  }

  /** D-80 backfill: every live (not deleted) warehouse, locked FOR SHARE so a writer waits. */
  async allLive(tx: Tx): Promise<WarehouseRecord[]> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_warehouses" WHERE "deletedAt" IS NULL FOR SHARE`;
    const rows = await withPrismaErrors(() =>
      tx.wmsWarehouse.findMany({
        where: { deletedAt: null },
        select: SELECT,
        orderBy: { code: 'asc' },
      }),
    );
    return rows.map(toRecord);
  }

  async findMany(ids: readonly string[]): Promise<WarehouseRecord[]> {
    if (ids.length === 0) return [];
    const rows = await withPrismaErrors(() =>
      this.db.wmsWarehouse.findMany({
        where: { id: { in: [...ids] }, deletedAt: null },
        select: SELECT,
      }),
    );
    return rows.map(toRecord);
  }

  /** Row lock: serialises every change of one warehouse (details, status, coverage). */
  async lock(tx: Tx, id: string): Promise<WarehouseRecord | null> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "warehouse_warehouses" WHERE "id" = ${id}::uuid AND "deletedAt" IS NULL
      FOR UPDATE`;
    return rows.length === 0 ? null : this.find(id, tx);
  }

  async codeExists(code: string): Promise<boolean> {
    const row = await withPrismaErrors(() =>
      this.db.wmsWarehouse.findUnique({ where: { code }, select: { id: true } }),
    );
    return row !== null;
  }

  /** The live central warehouse (not deleted, not inactive), if any. */
  async liveMother(tx?: Tx): Promise<WarehouseRecord | null> {
    const row = await withPrismaErrors(() =>
      (tx ?? this.db).wmsWarehouse.findFirst({
        where: { type: 'MOTHER', deletedAt: null, status: { not: 'INACTIVE' } },
        select: SELECT,
      }),
    );
    return row === null ? null : toRecord(row);
  }

  async create(tx: Tx, data: WarehouseWrite): Promise<WarehouseRecord> {
    const row = await withPrismaErrors(() => tx.wmsWarehouse.create({ data, select: SELECT }));
    return toRecord(row);
  }

  /** Applies the changes and bumps `version` (the caller holds the row lock). */
  async update(
    tx: Tx,
    id: string,
    data: Prisma.WmsWarehouseUncheckedUpdateInput,
  ): Promise<WarehouseRecord> {
    const row = await withPrismaErrors(() =>
      tx.wmsWarehouse.update({
        where: { id },
        data: { ...data, version: { increment: 1 } },
        select: SELECT,
      }),
    );
    return toRecord(row);
  }

  /** Coverage changed (service-areas feature): the new coverage version. Row lock held. */
  async bumpCoverageVersion(tx: Tx, id: string, userId: string): Promise<number> {
    const row = await withPrismaErrors(() =>
      tx.wmsWarehouse.update({
        where: { id },
        data: { coverageVersion: { increment: 1 }, updatedByUserId: userId },
        select: { coverageVersion: true },
      }),
    );
    return row.coverageVersion;
  }

  async addStatusEvent(
    tx: Tx,
    e: {
      warehouseId: string;
      fromStatus: WarehouseStatus | null;
      toStatus: WarehouseStatus;
      reason: string | null;
      actorUserId: string;
    },
  ): Promise<void> {
    await withPrismaErrors(() => tx.wmsStatusEvent.create({ data: e }));
  }

  async summary(scope: WarehouseScope) {
    const where = visible(scope);
    const [groups, capacity] = await withPrismaErrors(() =>
      Promise.all([
        this.db.wmsWarehouse.groupBy({ by: ['type', 'status'], where, _count: { _all: true } }),
        this.db.wmsWarehouse.aggregate({ where, _sum: { capacityKg: true } }),
      ]),
    );
    return {
      groups: groups.map((g) => ({
        type: g.type,
        status: g.status,
        count: g._count._all,
      })),
      totalCapacityKg: capacity._sum.capacityKg?.toFixed(2) ?? '0.00',
    };
  }

  /** Header search: code, name or city (trigram), best first. */
  async search(q: string, scope: WarehouseScope, limit: number): Promise<WarehouseRecord[]> {
    const rows = await withPrismaErrors(() =>
      this.db.wmsWarehouse.findMany({
        where: { ...visible(scope), searchText: { contains: q.trim().toLowerCase() } },
        select: SELECT,
        orderBy: [{ code: 'asc' }],
        take: limit,
      }),
    );
    return rows.map(toRecord);
  }

  /** Districts already used in one state (district suggestions). */
  async districts(stateCode: string): Promise<string[]> {
    const rows = await withPrismaErrors(() =>
      this.db.wmsWarehouse.findMany({
        where: { stateCode, deletedAt: null, district: { not: null } },
        select: { district: true },
        distinct: ['district'],
        take: 500,
      }),
    );
    return rows.map((r) => r.district).filter((d): d is string => d !== null);
  }

  /**
   * D-76 #45: every node with its status, the reason of its last change and the days it spent
   * LIMITED inside [gte, lt) (from the append-only status history).
   */
  health(gte: Date, lt: Date, now: Date) {
    return this.db.$queryRaw<
      {
        warehouseId: string;
        code: string;
        name: string;
        status: string;
        reason: string | null;
        since: Date | null;
        limitedDays: number;
      }[]
    >`
      WITH ev AS (
        SELECT e."warehouseId", e."toStatus", e."reason", e."createdAt",
          lead(e."createdAt") OVER (PARTITION BY e."warehouseId" ORDER BY e."createdAt", e."id") AS "until",
          row_number() OVER (PARTITION BY e."warehouseId" ORDER BY e."createdAt" DESC, e."id" DESC) AS rn
        FROM "warehouse_status_events" e
      )
      SELECT w."id" AS "warehouseId", w."code", w."name", w."status"::text AS status,
        max(ev."reason") FILTER (WHERE ev.rn = 1) AS reason,
        max(ev."createdAt") FILTER (WHERE ev.rn = 1) AS since,
        round((COALESCE(sum(EXTRACT(EPOCH FROM (LEAST(COALESCE(ev."until", ${now}), ${lt}) - GREATEST(ev."createdAt", ${gte}))))
          FILTER (WHERE ev."toStatus" = 'LIMITED' AND ev."createdAt" < ${lt} AND COALESCE(ev."until", ${now}) > ${gte}), 0)
          / 86400)::numeric, 1)::float8 AS "limitedDays"
      FROM "warehouse_warehouses" w
      LEFT JOIN ev ON ev."warehouseId" = w."id"
      WHERE w."status" <> 'SETUP' AND w."deletedAt" IS NULL
      GROUP BY w."id"
      ORDER BY w."code"`;
  }

  // ── D-78 C52 documents / D11 bank account ──────────────────────────────────────────────

  documents(warehouseId: string): Promise<WarehouseDocRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsWarehouseDocument.findMany({
        where: { warehouseId },
        select: {
          docType: true,
          mediaKey: true,
          mime: true,
          sizeBytes: true,
          fileName: true,
          uploadedAt: true,
        },
        orderBy: { docType: 'asc' },
      }),
    );
  }

  /** One current file per (warehouse, type): a new upload replaces the old row. */
  async upsertDoc(
    tx: Tx,
    warehouseId: string,
    d: {
      docType: string;
      mediaKey: string;
      mime: string;
      sizeBytes: number;
      fileName: string | null;
    },
    userId: string,
  ): Promise<void> {
    const file = {
      mediaKey: d.mediaKey,
      mime: d.mime,
      sizeBytes: d.sizeBytes,
      fileName: d.fileName,
      uploadedBy: userId,
      uploadedAt: new Date(),
    };
    await withPrismaErrors(() =>
      tx.wmsWarehouseDocument.upsert({
        where: { warehouseId_docType: { warehouseId, docType: d.docType } },
        create: { warehouseId, docType: d.docType, ...file },
        update: file,
      }),
    );
  }

  bankAccount(warehouseId: string, tx?: Tx): Promise<BankAccountRow | null> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsBankAccount.findUnique({
        where: { warehouseId },
        select: {
          holderName: true,
          ifsc: true,
          last4: true,
          accountCipher: true,
          accountKid: true,
          proofKey: true,
          proofMime: true,
          version: true,
          updatedAt: true,
        },
      }),
    );
  }

  /** false when a concurrent insert won (unique key). */
  async insertBankAccount(tx: Tx, warehouseId: string, data: BankAccountWrite): Promise<boolean> {
    const n = await tx.$executeRaw`
      INSERT INTO "warehouse_bank_accounts"
        ("warehouseId", "holderName", "ifsc", "last4", "accountCipher", "accountKid", "proofKey", "proofMime", "version", "updatedBy", "updatedAt")
      VALUES (${warehouseId}::uuid, ${data.holderName}, ${data.ifsc}, ${data.last4}, ${Buffer.from(data.accountCipher)}, ${data.accountKid},
        ${data.proofKey}, ${data.proofMime}, 1, ${data.updatedBy}::uuid, now())
      ON CONFLICT ("warehouseId") DO NOTHING`;
    return n === 1;
  }

  async updateBankAccount(
    tx: Tx,
    warehouseId: string,
    expectedVersion: number,
    data: BankAccountWrite,
  ): Promise<boolean> {
    const r = await withPrismaErrors(() =>
      tx.wmsBankAccount.updateMany({
        where: { warehouseId, version: expectedVersion },
        data: { ...data, version: { increment: 1 } },
      }),
    );
    return r.count === 1;
  }
}
