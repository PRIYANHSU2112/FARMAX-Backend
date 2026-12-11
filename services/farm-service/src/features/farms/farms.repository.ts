import type { SlaRow } from '@farmx/common/metrics';
import { ConflictError } from '@farmx/common/errors';
import type { Paginated } from '@farmx/common/types';
import { type Tx, cursorArgs, toPage, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import { farmCodePreview, normalizeName } from './farm.rules.js';
import type {
  ActorType,
  AdminFarmListItem,
  AdminFarmListQuery,
  AgeBand,
  AudienceQuery,
  FarmTargeting,
  CapacityInput,
  DuplicateCandidate,
  FarmCategory,
  FarmListQuery,
  FarmStatus,
  FarmSummary,
  FarmView,
  InvoiceNameReviewStatus,
  InvoiceNameSource,
  KycStatus,
  OwnerSegment,
  ProductionType,
  ReaderContext,
  FarmNameView,
} from './farms.types.js';

/** One SELECT for a full view: farm + capacities + owner (same feature → relations allowed). */
const FARM_SELECT = {
  id: true,
  farmCode: true,
  ownerId: true,
  category: true,
  productionTypes: true,
  name: true,
  gstin: true,
  invoiceNameSource: true,
  invoiceName: true,
  gstBusinessName: true,
  gstTradeName: true,
  gstVerifiedAt: true,
  invoiceNameReview: true,
  invoiceNameRequestedAt: true,
  invoiceNameReviewedAt: true,
  invoiceNameReviewNote: true,
  latitude: true,
  longitude: true,
  gpsAccuracyM: true,
  locationCapturedAt: true,
  addressLine: true,
  village: true,
  pinCode: true,
  territoryCode: true,
  districtName: true,
  mandalName: true,
  primaryNodeId: true,
  backupNodeId: true,
  totalBirdCapacity: true,
  status: true,
  statusReason: true,
  registrationStep: true,
  kycDeferredAt: true,
  submittedAt: true,
  activatedAt: true,
  mergedIntoFarmId: true,
  channel: true,
  createdByUserId: true,
  version: true,
  createdAt: true,
  updatedAt: true,
  capacities: {
    select: { productionType: true, metric: true, value: true, period: true, rank: true },
    orderBy: [{ rank: 'asc' }, { metric: 'asc' }],
  },
  owner: {
    select: {
      id: true,
      userId: true,
      fullName: true,
      phone: true,
      ageBand: true,
      panMasked: true,
      aadhaarLast4: true,
      kycStatus: true,
      personalizedOffers: true,
      panVerifiedAt: true,
      aadhaarVerifiedAt: true,
    },
  },
} satisfies Prisma.FarmSelect;

type FarmRow = Prisma.FarmGetPayload<{ select: typeof FARM_SELECT }>;

const SUMMARY_SELECT = {
  id: true,
  farmCode: true,
  name: true,
  category: true,
  productionTypes: true,
  status: true,
  registrationStep: true,
  village: true,
  pinCode: true,
  totalBirdCapacity: true,
  createdAt: true,
} satisfies Prisma.FarmSelect;

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

export const toFarmView = (row: FarmRow): FarmView => ({
  id: row.id,
  farmCode: row.farmCode,
  farmCodePreview: row.farmCode ?? farmCodePreview(row.territoryCode, row.productionTypes[0]),
  category: row.category,
  productionTypes: row.productionTypes,
  name: row.name,
  status: row.status,
  statusReason: row.statusReason,
  registrationStep: row.registrationStep,
  owner: {
    id: row.owner.id,
    userId: row.owner.userId,
    fullName: row.owner.fullName,
    phone: row.owner.phone,
    ageBand: row.owner.ageBand,
    panMasked: row.owner.panMasked,
    aadhaarLast4: row.owner.aadhaarLast4,
    kycStatus: row.owner.kycStatus,
    personalizedOffers: row.owner.personalizedOffers,
    panVerified: row.owner.panVerifiedAt !== null,
    aadhaarVerified: row.owner.aadhaarVerifiedAt !== null,
  },
  capacities: row.capacities.map((c) => ({ ...c, value: c.value.toNumber() })),
  totalBirdCapacity: row.totalBirdCapacity,
  location:
    // Present once a pin code is set; GPS is optional (backyard quick sign-up has none).
    row.pinCode === null
      ? null
      : {
          latitude: row.latitude?.toNumber() ?? null,
          longitude: row.longitude?.toNumber() ?? null,
          gpsAccuracyM: row.gpsAccuracyM,
          capturedAt: iso(row.locationCapturedAt),
          addressLine: row.addressLine,
          village: row.village,
          pinCode: row.pinCode,
          territoryCode: row.territoryCode,
          districtName: row.districtName,
          mandalName: row.mandalName,
          primaryNodeId: row.primaryNodeId,
          backupNodeId: row.backupNodeId,
          // Filled by FarmsService from the pin directory (another feature's data).
          primaryNodeName: null,
          backupNodeName: null,
          deliveryPromise: null,
        },
  billing: {
    gstin: row.gstin,
    invoiceNameSource: row.invoiceNameSource,
    invoiceName: row.invoiceName,
    gstVerified: row.gstin !== null,
    businessName: row.gstBusinessName,
    tradeName: row.gstTradeName,
    gstVerifiedAt: iso(row.gstVerifiedAt),
    invoiceNameReview:
      row.invoiceNameReview === null
        ? null
        : {
            status: row.invoiceNameReview,
            requestedAt: iso(row.invoiceNameRequestedAt),
            reviewedAt: iso(row.invoiceNameReviewedAt),
            note: row.invoiceNameReviewNote,
          },
  },
  kycDeferred: row.kycDeferredAt !== null,
  channel: row.channel,
  createdByUserId: row.createdByUserId,
  mergedIntoFarmId: row.mergedIntoFarmId,
  submittedAt: iso(row.submittedAt),
  activatedAt: iso(row.activatedAt),
  version: row.version,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

const toSummary = (row: Prisma.FarmGetPayload<{ select: typeof SUMMARY_SELECT }>): FarmSummary => ({
  ...row,
  createdAt: row.createdAt.toISOString(),
});

export interface FarmPatch {
  name?: string;
  nameNormalized?: string;
  productionTypes?: ProductionType[];
  totalBirdCapacity?: number | null;
  registrationStep?: number;
  latitude?: number;
  longitude?: number;
  gpsAccuracyM?: number;
  locationCapturedAt?: Date;
  addressLine?: string | null;
  village?: string;
  pinCode?: string;
  territoryId?: string;
  territoryCode?: string;
  districtName?: string;
  mandalName?: string | null;
  primaryNodeId?: string | null;
  backupNodeId?: string | null;
  gstin?: string | null;
  gstVerificationId?: string | null;
  invoiceNameSource?: InvoiceNameSource;
  invoiceName?: string | null;
  gstBusinessName?: string | null;
  gstTradeName?: string | null;
  gstVerifiedAt?: Date | null;
  invoiceNameReview?: InvoiceNameReviewStatus | null;
  invoiceNameRequestedAt?: Date | null;
  invoiceNameReviewedById?: string | null;
  invoiceNameReviewedAt?: Date | null;
  invoiceNameReviewNote?: string | null;
  kycDeferredAt?: Date | null;
  status?: FarmStatus;
  statusReason?: string | null;
  statusChangedAt?: Date;
  submittedAt?: Date;
  activatedAt?: Date;
  farmCode?: string;
  mergedIntoFarmId?: string;
}

export interface OwnerPatch {
  fullName?: string;
  ageBand?: AgeBand | null;
  personalizedOffers?: boolean;
  panCipher?: Uint8Array<ArrayBuffer>;
  panKeyId?: number;
  panHash?: string;
  panMasked?: string;
  panVerifiedAt?: Date;
  aadhaarLast4?: string;
  aadhaarRefId?: string;
  aadhaarNameMatch?: boolean;
  aadhaarVerifiedAt?: Date;
  kycStatus?: KycStatus;
  kycStatusChangedAt?: Date;
}

/** Only place that queries farms, farm_owners, farm_capacities, farm_status_events, sequences. */
export class FarmsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** D-76 #74: invoice-name reviews (entered = asked, decided = approved or rejected; index invoiceNameReview + invoiceNameRequestedAt). */
  invoiceNameSlaRows(gte: Date, lt: Date): Promise<SlaRow[]> {
    return withPrismaErrors(
      () => this.db.$queryRaw<SlaRow[]>`
      SELECT "invoiceNameRequestedAt" AS "enteredAt",
        CASE WHEN "invoiceNameReview" = 'PENDING' THEN NULL ELSE "invoiceNameReviewedAt" END AS "decidedAt"
      FROM "farms"
      WHERE "invoiceNameReview" = 'PENDING'
         OR ("invoiceNameReview" IN ('APPROVED', 'REJECTED')
             AND "invoiceNameRequestedAt" >= ${gte} AND "invoiceNameRequestedAt" < ${lt}
             AND "invoiceNameReviewedAt" >= "invoiceNameRequestedAt")`,
    );
  }

  // ── Owners ──

  /** D-71 referral fraud check: the owner's PAN hash + the GSTINs of their live farms. */
  async ownerIdentity(userId: string): Promise<{ gstins: string[]; panHashes: string[] }> {
    const owner = await this.findOwnerByUserId(userId);
    if (owner?.deletedAt !== null) return { gstins: [], panHashes: [] };
    const farms = await this.db.farm.findMany({
      where: { ownerId: owner.id, deletedAt: null, gstin: { not: null } },
      select: { gstin: true },
      take: 50,
    });
    return {
      gstins: [...new Set(farms.flatMap((f) => (f.gstin === null ? [] : [f.gstin])))],
      panHashes: owner.panHash === null ? [] : [owner.panHash],
    };
  }

  /** ads-service (D-73): live farms of an audience per mandal and offers consent (one GROUP BY). */
  audienceCount(
    q: AudienceQuery,
  ): Promise<{ mandalKey: string; optedIn: boolean; farms: number }[]> {
    const mandalKey = Prisma.sql`(f."territoryCode" || ':' || f."mandalName")`;
    const places = [
      q.territoryCodes.length > 0
        ? Prisma.sql`f."territoryCode" = ANY(${q.territoryCodes}::text[])`
        : null,
      q.mandalKeys.length > 0 ? Prisma.sql`${mandalKey} = ANY(${q.mandalKeys}::text[])` : null,
      q.pinCodes.length > 0 ? Prisma.sql`f."pinCode" = ANY(${q.pinCodes}::text[])` : null,
    ].filter((p) => p !== null);
    const ages =
      q.ageBands.length > 0
        ? Prisma.sql`AND o."ageBand"::text = ANY(${q.ageBands}::text[])`
        : Prisma.empty;
    const types =
      q.productionTypes.length > 0
        ? Prisma.sql`AND f."productionTypes"::text[] && ${q.productionTypes}::text[]`
        : Prisma.empty;
    const b2c = q.includeB2c ? Prisma.empty : Prisma.sql`AND f."category" <> 'BACKYARD'`;
    return withPrismaErrors(
      () =>
        this.db.$queryRaw<{ mandalKey: string; optedIn: boolean; farms: number }[]>`
        SELECT ${mandalKey} AS "mandalKey", o."personalizedOffers" AS "optedIn", count(*)::int AS "farms"
        FROM "farms" f JOIN "farm_owners" o ON o."id" = f."ownerId"
        WHERE f."status" = 'ACTIVE' AND f."deletedAt" IS NULL AND o."deletedAt" IS NULL
          AND f."territoryCode" IS NOT NULL AND f."mandalName" IS NOT NULL
          AND (${Prisma.join(places, ' OR ')}) ${ages} ${types} ${b2c}
        GROUP BY 1, 2 ORDER BY 1`,
    );
  }

  /** Live farms of a customer with their pin's depots (oldest first), for ad serving. */
  async targeting(userId: string): Promise<FarmTargeting> {
    const rows = await withPrismaErrors(
      () =>
        this.db.$queryRaw<
          (FarmTargeting['farms'][number] & {
            ageBand: AgeBand | null;
            personalizedOffers: boolean;
          })[]
        >`
        SELECT o."ageBand", o."personalizedOffers", f."id" AS "farmId",
          CASE WHEN f."territoryCode" IS NULL OR f."mandalName" IS NULL THEN NULL
               ELSE f."territoryCode" || ':' || f."mandalName" END AS "mandalKey",
          f."pinCode", f."productionTypes"::text[] AS "productionTypes",
          f."category" = 'BACKYARD' AS "b2c", p."primaryNodeId", p."backupNodeId"
        FROM "farm_owners" o
        JOIN "farms" f ON f."ownerId" = o."id" AND f."status" = 'ACTIVE' AND f."deletedAt" IS NULL
        LEFT JOIN "pin_codes" p ON p."pinCode" = f."pinCode"
        WHERE o."userId" = ${userId}::uuid AND o."deletedAt" IS NULL
        ORDER BY f."createdAt", f."id" LIMIT 20`,
    );
    const first = rows[0];
    return {
      ageBand: first?.ageBand ?? null,
      personalizedOffers: first?.personalizedOffers ?? false,
      farms: rows.map((r) => ({
        farmId: r.farmId,
        mandalKey: r.mandalKey,
        pinCode: r.pinCode,
        productionTypes: r.productionTypes,
        b2c: r.b2c,
        primaryNodeId: r.primaryNodeId,
        backupNodeId: r.backupNodeId,
      })),
    };
  }

  findOwnerByUserId(userId: string) {
    return withPrismaErrors(() =>
      this.db.farmOwner.findUnique({
        where: { userId },
        select: { id: true, panHash: true, deletedAt: true },
      }),
    );
  }

  /** Idempotent: one owner row per customer user. */
  upsertOwner(tx: Tx, userId: string, data: { fullName?: string; phone?: string | null }) {
    return tx.farmOwner.upsert({
      where: { userId },
      create: { userId, fullName: data.fullName ?? '', phone: data.phone ?? null },
      update: data.fullName === undefined ? {} : { fullName: data.fullName },
      select: { id: true },
    });
  }

  async updateOwner(tx: Tx, ownerId: string, patch: OwnerPatch): Promise<void> {
    await tx.farmOwner.update({ where: { id: ownerId }, data: patch });
  }

  /** Account profile sync (`user.profile_updated.v1`): owner name + phone snapshot by user id. */
  async syncOwnerContact(
    tx: Tx,
    userId: string,
    patch: { fullName?: string; phone?: string | null },
  ): Promise<void> {
    // No row = the user has no farm yet: nothing to sync (0 rows updated).
    await tx.farmOwner.updateMany({ where: { userId }, data: patch });
  }

  /** Ids of every farm (any status) owned by an auth user: cache invalidation. */
  async farmIdsOfUser(userId: string): Promise<string[]> {
    const rows = await withPrismaErrors(() =>
      this.db.farm.findMany({ where: { owner: { userId } }, select: { id: true } }),
    );
    return rows.map((r) => r.id);
  }

  findOwnerPan(ownerId: string) {
    return withPrismaErrors(() =>
      this.db.farmOwner.findUnique({
        where: { id: ownerId },
        select: { panCipher: true, panHash: true },
      }),
    );
  }

  async insertConsent(
    tx: Tx,
    ownerId: string,
    purpose: 'PERSONALIZED_OFFERS' | 'AADHAAR_EKYC',
    granted: boolean,
    ip: string | null,
  ): Promise<void> {
    await tx.farmOwnerConsent.create({
      data: { ownerId, purpose, granted, noticeVersion: '2026-11', ip },
    });
  }

  // ── Farms: reads ──

  async findView(id: string, tx?: Tx): Promise<FarmView | null> {
    const client = tx ?? this.db;
    const row = await withPrismaErrors(() =>
      client.farm.findFirst({ where: { id, deletedAt: null }, select: FARM_SELECT }),
    );
    return row === null ? null : toFarmView(row);
  }

  async findIdByCode(farmCode: string): Promise<string | null> {
    const row = await withPrismaErrors(() =>
      this.db.farm.findUnique({ where: { farmCode }, select: { id: true } }),
    );
    return row?.id ?? null;
  }

  async findViews(ids: readonly string[]): Promise<FarmView[]> {
    const rows = await withPrismaErrors(() =>
      this.db.farm.findMany({
        where: { id: { in: [...ids] }, deletedAt: null },
        select: FARM_SELECT,
      }),
    );
    return rows.map(toFarmView);
  }

  countOpenDrafts(ownerId: string): Promise<number> {
    return withPrismaErrors(() =>
      this.db.farm.count({ where: { ownerId, status: 'DRAFT', deletedAt: null } }),
    );
  }

  /** Farms the user owns; index (ownerId, status) + id cursor. */
  async listForUser(userId: string, query: FarmListQuery): Promise<Paginated<FarmSummary>> {
    const rows = await withPrismaErrors(() =>
      this.db.farm.findMany({
        where: {
          owner: { userId },
          deletedAt: null,
          ...(query.status === undefined ? {} : { status: query.status }),
        },
        orderBy: { id: 'desc' },
        select: SUMMARY_SELECT,
        ...cursorArgs(query),
      }),
    );
    const page = toPage(rows, query.limit);
    return { ...page, items: page.items.map(toSummary) };
  }

  /**
   * Admin search. `q`: Farm ID prefix (FX-…, trigram/unique index), exact GSTIN (15 chars),
   * phone (+91…), otherwise partial name (trigram GIN index on nameNormalized).
   */
  async adminList(query: AdminFarmListQuery): Promise<Paginated<AdminFarmListItem>> {
    const q = query.q?.trim();
    let search: Prisma.FarmWhereInput = {};
    if (q !== undefined && q !== '') {
      if (/^FX-/i.test(q)) search = { farmCode: { startsWith: q.toUpperCase() } };
      else if (/^[0-9]{2}[A-Z0-9]{13}$/i.test(q)) search = { gstin: q.toUpperCase() };
      else if (/^\+?[0-9]{10,13}$/.test(q))
        search = { owner: { phone: q.startsWith('+') ? q : `+91${q.slice(-10)}` } };
      else search = { nameNormalized: { contains: q.toLowerCase() } };
    }
    const where: Prisma.FarmWhereInput = {
      deletedAt: null,
      ...search,
      ...(query.status === undefined ? {} : { status: query.status }),
      ...(query.category === undefined ? {} : { category: query.category }),
      ...(query.productionType === undefined
        ? {}
        : { productionTypes: { has: query.productionType } }),
      ...(query.territoryCode === undefined ? {} : { territoryCode: query.territoryCode }),
      ...(query.pinCode === undefined ? {} : { pinCode: query.pinCode }),
      ...(query.channel === undefined
        ? {}
        : { channel: query.channel as Prisma.FarmWhereInput['channel'] }),
      ...(query.kycStatus === undefined ? {} : { owner: { kycStatus: query.kycStatus } }),
      ...(query.invoiceNameReview === undefined
        ? {}
        : { invoiceNameReview: query.invoiceNameReview }),
      ...(query.createdFrom === undefined && query.createdTo === undefined
        ? {}
        : {
            createdAt: {
              ...(query.createdFrom === undefined ? {} : { gte: new Date(query.createdFrom) }),
              ...(query.createdTo === undefined ? {} : { lt: new Date(query.createdTo) }),
            },
          }),
    };
    const rows = await withPrismaErrors(() =>
      this.db.farm.findMany({
        where,
        orderBy: { id: 'desc' },
        select: {
          ...SUMMARY_SELECT,
          ownerId: true,
          territoryCode: true,
          submittedAt: true,
          invoiceNameReview: true,
          owner: { select: { fullName: true, phone: true, kycStatus: true } },
        },
        ...cursorArgs(query),
      }),
    );
    const page = toPage(rows, query.limit);
    return {
      ...page,
      items: page.items.map(({ owner, submittedAt, invoiceNameReview, ...row }) => ({
        ...toSummary(row),
        ownerId: row.ownerId,
        territoryCode: row.territoryCode,
        ownerName: owner.fullName,
        ownerPhone: owner.phone,
        kycStatus: owner.kycStatus,
        submittedAt: iso(submittedAt),
        invoiceNameReview,
      })),
    };
  }

  async names(ids: readonly string[]): Promise<FarmNameView[]> {
    const rows = await withPrismaErrors(() =>
      this.db.farm.findMany({
        where: { id: { in: [...ids] } },
        select: {
          id: true,
          farmCode: true,
          name: true,
          ownerId: true,
          owner: { select: { fullName: true } },
        },
      }),
    );
    return rows.map(({ owner, ...farm }) => ({ ...farm, ownerName: owner.fullName }));
  }

  async stats(): Promise<{ status: FarmStatus; category: FarmCategory; count: number }[]> {
    const rows = await withPrismaErrors(() =>
      this.db.farm.groupBy({
        by: ['status', 'category'],
        where: { deletedAt: null },
        _count: { _all: true },
      }),
    );
    return rows.map((r) => ({ status: r.status, category: r.category, count: r._count._all }));
  }

  /** D-76 #23: registered (submitted, not merged) and verified (ACTIVE) Farm IDs now. */
  async totals(): Promise<{ registered: number; verified: number }> {
    const [r] = await withPrismaErrors(
      () => this.db.$queryRaw<{ registered: number; verified: number }[]>`
        SELECT (COUNT(*) FILTER (WHERE "status" NOT IN ('DRAFT', 'MERGED')))::int AS "registered",
          (COUNT(*) FILTER (WHERE "status" = 'ACTIVE'))::int AS "verified"
        FROM "farms" WHERE "deletedAt" IS NULL`,
    );
    return r ?? { registered: 0, verified: 0 };
  }

  /**
   * D-76 #24: per India month (from `gte`) and persona, farms first submitted (registered) and
   * activated (verified) that month. Merged duplicates are left out.
   */
  async newByMonth(
    gte: Date,
  ): Promise<{ month: string; persona: string; registered: number; verified: number }[]> {
    return withPrismaErrors(
      () => this.db.$queryRaw<
        { month: string; persona: string; registered: number; verified: number }[]
      >`
        SELECT "month", "persona", SUM("r")::int AS "registered", SUM("v")::int AS "verified"
        FROM (
          SELECT to_char("submittedAt" + interval '5 hours 30 minutes', 'YYYY-MM') AS "month",
            "category"::text AS "persona", 1 AS "r", 0 AS "v"
          FROM "farms"
          WHERE "deletedAt" IS NULL AND "status" NOT IN ('DRAFT', 'MERGED') AND "submittedAt" >= ${gte}
          UNION ALL
          SELECT to_char("activatedAt" + interval '5 hours 30 minutes', 'YYYY-MM'), "category"::text, 0, 1
          FROM "farms"
          WHERE "deletedAt" IS NULL AND "status" <> 'MERGED' AND "activatedAt" >= ${gte}) x
        GROUP BY 1, 2 ORDER BY 1, 2`,
    );
  }

  listStatusEvents(farmId: string, limit = 20) {
    return withPrismaErrors(() =>
      this.db.farmStatusEvent.findMany({
        where: { farmId },
        orderBy: { id: 'desc' },
        take: limit,
        select: {
          fromStatus: true,
          toStatus: true,
          reason: true,
          actorType: true,
          createdAt: true,
        },
      }),
    );
  }

  // ── Farms: writes ──

  create(
    tx: Tx,
    data: {
      ownerId: string;
      category: FarmCategory;
      productionTypes: ProductionType[];
      name: string;
      channel: 'SELF' | 'FIELD_ASSISTED';
      createdByUserId: string;
    },
  ) {
    return tx.farm.create({
      data: { ...data, nameNormalized: normalizeName(data.name) },
      select: { id: true },
    });
  }

  /**
   * Optimistic concurrency: updates only if `version` still matches, and bumps it. A concurrent
   * edit makes the update hit 0 rows → 409 (client refetches and retries).
   */
  async update(tx: Tx, id: string, version: number, patch: FarmPatch): Promise<void> {
    const { count } = await tx.farm.updateMany({
      where: { id, version, deletedAt: null },
      data: { ...patch, version: { increment: 1 } },
    });
    if (count === 0) {
      throw new ConflictError('The farm was changed by someone else; reload and retry', {
        details: { reason: 'FARM_VERSION_CONFLICT' },
      });
    }
  }

  async softDelete(tx: Tx, id: string): Promise<void> {
    await tx.farm.update({ where: { id }, data: { deletedAt: new Date() } });
  }

  async replaceCapacities(
    tx: Tx,
    farmId: string,
    types: readonly ProductionType[],
    capacities: readonly CapacityInput[],
  ): Promise<void> {
    await tx.farmCapacity.deleteMany({ where: { farmId } });
    if (capacities.length === 0) return;
    await tx.farmCapacity.createMany({
      data: capacities.map((c) => ({ farmId, ...c, rank: types.indexOf(c.productionType) + 1 })),
    });
  }

  async insertStatusEvent(
    tx: Tx,
    event: {
      farmId: string;
      fromStatus: FarmStatus | null;
      toStatus: FarmStatus;
      reason?: string | null;
      actorType: ActorType;
      actorUserId: string | null;
      requestId: string | null;
    },
  ): Promise<void> {
    await tx.farmStatusEvent.create({ data: { ...event, reason: event.reason ?? null } });
  }

  /** Atomic per-(territory, type) serial: one row lock, no gaps under concurrency. */
  async nextSerial(tx: Tx, territoryCode: string, typeCode: string): Promise<number> {
    const rows = await tx.$queryRaw<{ lastValue: number }[]>`
      INSERT INTO "farm_id_sequences" ("territoryCode", "typeCode", "lastValue", "updatedAt")
      VALUES (${territoryCode}, ${typeCode}, 1, now())
      ON CONFLICT ("territoryCode", "typeCode")
      DO UPDATE SET "lastValue" = "farm_id_sequences"."lastValue" + 1, "updatedAt" = now()
      RETURNING "lastValue"`;
    const value = rows[0]?.lastValue;
    if (value === undefined) throw new Error('farm id sequence returned no row');
    return value;
  }

  /**
   * Duplicate candidates in ONE statement. Each UNION branch hits its own index (owner panHash,
   * farms gstin, GiST earthdistance), so the cost stays flat as the table grows.
   */
  async findDuplicateCandidates(
    tx: Tx,
    input: {
      farmId: string;
      ownerId: string;
      panHash: string | null;
      gstin: string | null;
      latitude: number | null;
      longitude: number | null;
      nameNormalized: string;
      radiusM: number;
    },
  ): Promise<DuplicateCandidate[]> {
    const {
      farmId,
      ownerId,
      panHash,
      gstin,
      latitude: lat,
      longitude: lng,
      nameNormalized,
      radiusM,
    } = input;
    const live = Prisma.sql`f."deletedAt" IS NULL AND f."status" IN ('UNDER_REVIEW','NEEDS_ATTENTION','ACTIVE','SUSPENDED')`;
    const geo =
      lat === null || lng === null
        ? Prisma.empty
        : Prisma.sql`UNION SELECT f."id" FROM "farms" f WHERE ${live} AND f."latitude" IS NOT NULL
            AND earth_box(ll_to_earth(${lat}::float8, ${lng}::float8), ${radiusM}::float8)
                @> ll_to_earth(f."latitude"::float8, f."longitude"::float8)`;
    const rows = await tx.$queryRaw<
      {
        farmId: string;
        ownerId: string;
        farmCode: string | null;
        name: string;
        sameOwner: boolean;
        distanceM: number | null;
        nameSimilarity: number;
        panMatch: boolean;
        gstinMatch: boolean;
      }[]
    >`
      WITH cand AS (
        SELECT f."id" FROM "farms" f JOIN "farm_owners" o ON o."id" = f."ownerId"
          WHERE ${panHash}::text IS NOT NULL AND o."panHash" = ${panHash} AND o."id" <> ${ownerId}::uuid AND ${live}
        UNION SELECT f."id" FROM "farms" f
          WHERE ${gstin}::text IS NOT NULL AND f."gstin" = ${gstin} AND f."ownerId" <> ${ownerId}::uuid AND ${live}
        ${geo}
      )
      SELECT f."id" AS "farmId", f."ownerId", f."farmCode", f."name",
             (f."ownerId" = ${ownerId}::uuid) AS "sameOwner",
             CASE WHEN f."latitude" IS NULL OR ${lat}::float8 IS NULL THEN NULL
                  ELSE round(earth_distance(ll_to_earth(${lat}::float8, ${lng}::float8),
                                            ll_to_earth(f."latitude"::float8, f."longitude"::float8)))::int END AS "distanceM",
             similarity(f."nameNormalized", ${nameNormalized})::float8 AS "nameSimilarity",
             (${panHash}::text IS NOT NULL AND o."panHash" = ${panHash}) AS "panMatch",
             (${gstin}::text IS NOT NULL AND f."gstin" = ${gstin}) AS "gstinMatch"
      FROM "farms" f JOIN "farm_owners" o ON o."id" = f."ownerId"
      WHERE f."id" IN (SELECT "id" FROM cand) AND f."id" <> ${farmId}::uuid
      LIMIT 10`;
    return rows;
  }

  // ── Content feature (reader context + push audience) ──

  /**
   * Targeting facts of a reader's farm: the given farm (must be theirs) or their most recently
   * activated live farm. Coordinates stay server-side (distance buckets only).
   */
  async readerContext(userId: string, farmId?: string): Promise<ReaderContext | null> {
    const row = await withPrismaErrors(() =>
      this.db.farm.findFirst({
        where: {
          owner: { userId },
          deletedAt: null,
          ...(farmId === undefined
            ? { status: { in: ['ACTIVE', 'UNDER_REVIEW', 'NEEDS_ATTENTION'] } }
            : { id: farmId }),
        },
        orderBy: [{ activatedAt: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }],
        select: { territoryCode: true, productionTypes: true, latitude: true, longitude: true },
      }),
    );
    if (row === null) return null;
    return {
      territoryCode: row.territoryCode,
      productionTypes: [...row.productionTypes].sort(),
      lat: row.latitude?.toNumber() ?? null,
      lng: row.longitude?.toNumber() ?? null,
    };
  }

  /** One keyset page (by user id) of owners with an ACTIVE farm in the segment (empty = any). */
  async segmentOwnerIds(
    segment: OwnerSegment,
    after: string | null,
    limit: number,
  ): Promise<string[]> {
    const rows = await withPrismaErrors(
      () =>
        this.db.$queryRaw<{ userId: string }[]>`
        SELECT DISTINCT o."userId"::text AS "userId"
        FROM "farms" f JOIN "farm_owners" o ON o."id" = f."ownerId"
        WHERE f."status" = 'ACTIVE' AND f."deletedAt" IS NULL AND o."deletedAt" IS NULL
          AND (cardinality(${segment.territoryCodes}::text[]) = 0
               OR f."territoryCode" = ANY(${segment.territoryCodes}::text[]))
          AND (cardinality(${segment.productionTypes}::text[]) = 0
               OR f."productionTypes" && ${segment.productionTypes}::text[]::"ProductionType"[])
          AND (${after}::uuid IS NULL OR o."userId" > ${after}::uuid)
        ORDER BY 1
        LIMIT ${limit}`,
    );
    return rows.map((r) => r.userId);
  }
}
