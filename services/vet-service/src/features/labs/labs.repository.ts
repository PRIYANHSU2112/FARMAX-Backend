import { type Tx, prismaErrorCode } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

import type { LabBookingStatus } from './labs.types.js';

export type LabRow = NonNullable<Awaited<ReturnType<LabsRepository['labById']>>>;
export type CategoryRow = NonNullable<Awaited<ReturnType<LabsRepository['categoryById']>>>;
export type TestRow = NonNullable<Awaited<ReturnType<LabsRepository['testById']>>>;
export type SlotRow = NonNullable<Awaited<ReturnType<LabsRepository['slotById']>>>;
export type BookingRow = NonNullable<Awaited<ReturnType<LabsRepository['byId']>>>;
export type ItemRow = Awaited<ReturnType<LabsRepository['items']>>[number];
export type ResultRow = Awaited<ReturnType<LabsRepository['results']>>[number];

/** Labs catalog, pickup slots, bookings + items, results and events (`vet_lab_*`). */
export class LabsRepository {
  constructor(private readonly deps: { db: Database }) {}

  private client(tx?: Tx) {
    return tx ?? this.deps.db;
  }

  /** A versioned edit: P2025 (stale version / gone) → null. */
  private async edit<T>(work: () => Promise<T>): Promise<T | null> {
    try {
      return await work();
    } catch (err) {
      if (prismaErrorCode(err) === 'P2025') return null;
      throw err;
    }
  }

  // ── catalog ──

  labs() {
    return this.deps.db.lab.findMany({ orderBy: { name: 'asc' }, take: 200 });
  }

  labById(id: string) {
    return this.deps.db.lab.findUnique({ where: { id } });
  }

  labsByIds(ids: readonly string[]) {
    return this.deps.db.lab.findMany({ where: { id: { in: [...ids] } } });
  }

  createLab(data: Prisma.LabUncheckedCreateInput) {
    return this.deps.db.lab.create({ data });
  }

  updateLab(id: string, version: number, data: Prisma.LabUncheckedUpdateInput) {
    return this.edit(() =>
      this.deps.db.lab.update({
        where: { id, version },
        data: { ...data, version: { increment: 1 } },
      }),
    );
  }

  categories(activeOnly: boolean) {
    return this.deps.db.labTestCategory.findMany({
      where: activeOnly ? { active: true } : {},
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
  }

  categoryById(id: string) {
    return this.deps.db.labTestCategory.findUnique({ where: { id } });
  }

  categoriesByIds(ids: readonly string[]) {
    return this.deps.db.labTestCategory.findMany({ where: { id: { in: [...new Set(ids)] } } });
  }

  categoryByCode(code: string) {
    return this.deps.db.labTestCategory.findUnique({ where: { code } });
  }

  createCategory(data: Prisma.LabTestCategoryUncheckedCreateInput) {
    return this.deps.db.labTestCategory.create({ data });
  }

  updateCategory(id: string, version: number, data: Prisma.LabTestCategoryUncheckedUpdateInput) {
    return this.edit(() =>
      this.deps.db.labTestCategory.update({
        where: { id, version },
        data: { ...data, version: { increment: 1 } },
      }),
    );
  }

  tests(q: {
    categoryId?: string;
    labId?: string;
    q?: string;
    activeOnly: boolean;
    cursor?: string;
    take: number;
  }) {
    return this.deps.db.labTest.findMany({
      where: {
        ...(q.activeOnly ? { active: true } : {}),
        ...(q.categoryId === undefined ? {} : { categoryId: q.categoryId }),
        ...(q.labId === undefined ? {} : { labId: q.labId }),
        ...(q.q === undefined ? {} : { name: { contains: q.q, mode: 'insensitive' as const } }),
        ...(q.cursor === undefined ? {} : { id: { gt: q.cursor } }),
      },
      orderBy: { id: 'asc' },
      take: q.take,
    });
  }

  testById(id: string) {
    return this.deps.db.labTest.findUnique({ where: { id } });
  }

  testsByIds(ids: readonly string[]) {
    return this.deps.db.labTest.findMany({ where: { id: { in: [...ids] } } });
  }

  createTest(data: Prisma.LabTestUncheckedCreateInput) {
    return this.deps.db.labTest.create({ data });
  }

  updateTest(id: string, version: number, data: Prisma.LabTestUncheckedUpdateInput) {
    return this.edit(() =>
      this.deps.db.labTest.update({
        where: { id, version },
        data: { ...data, version: { increment: 1 } },
      }),
    );
  }

  // ── pickup slots ──

  slots(q: {
    labIds?: readonly string[];
    from: Date;
    to?: Date;
    territoryCode?: string | null;
    activeOnly: boolean;
    cursor?: string;
    take: number;
  }) {
    return this.deps.db.labPickupSlot.findMany({
      where: {
        startsAt: { gte: q.from, ...(q.to === undefined ? {} : { lt: q.to }) },
        ...(q.activeOnly ? { active: true } : {}),
        ...(q.labIds === undefined ? {} : { labId: { in: [...q.labIds] } }),
        ...(q.territoryCode === undefined
          ? {}
          : { OR: [{ territoryCode: null }, { territoryCode: q.territoryCode }] }),
        ...(q.cursor === undefined ? {} : { id: { gt: q.cursor } }),
      },
      orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
      take: q.take,
    });
  }

  slotById(id: string, tx?: Tx) {
    return this.client(tx).labPickupSlot.findUnique({ where: { id } });
  }

  slotsByIds(ids: readonly string[]) {
    return this.deps.db.labPickupSlot.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true, startsAt: true },
    });
  }

  createSlot(data: Prisma.LabPickupSlotUncheckedCreateInput) {
    return this.deps.db.labPickupSlot.create({ data });
  }

  /** Capacity can never go below what is booked (checked in the same statement). */
  async updateSlot(
    id: string,
    version: number,
    data: { capacity?: number; active?: boolean; startsAt?: Date; endsAt?: Date },
  ) {
    const n = await this.deps.db.$executeRaw`
      UPDATE "vet_lab_pickup_slots" SET
        "capacity" = COALESCE(${data.capacity ?? null}::int, "capacity"),
        "active" = COALESCE(${data.active ?? null}::boolean, "active"),
        "startsAt" = COALESCE(${data.startsAt ?? null}::timestamp, "startsAt"),
        "endsAt" = COALESCE(${data.endsAt ?? null}::timestamp, "endsAt"),
        "version" = "version" + 1, "updatedAt" = now()
      WHERE "id" = ${id}::uuid AND "version" = ${version}
        AND COALESCE(${data.capacity ?? null}::int, "capacity") >= "booked"`;
    return n === 1;
  }

  /** Take one pickup place: only while the slot is active, in the future and not full (#32). */
  async takeSlot(tx: Tx, slotId: string): Promise<boolean> {
    const n = await tx.$executeRaw`
      UPDATE "vet_lab_pickup_slots" SET "booked" = "booked" + 1, "updatedAt" = now()
      WHERE "id" = ${slotId}::uuid AND "active" AND "booked" < "capacity" AND "startsAt" > ${new Date()}`;
    return n === 1;
  }

  /** Give the place back ONCE per booking (slotReleasedAt guard). */
  async releaseSlot(tx: Tx, bookingId: string, slotId: string): Promise<boolean> {
    const n = await tx.$executeRaw`
      UPDATE "vet_lab_bookings" SET "slotReleasedAt" = now() WHERE "id" = ${bookingId}::uuid AND "slotReleasedAt" IS NULL`;
    if (n !== 1) return false;
    await tx.$executeRaw`
      UPDATE "vet_lab_pickup_slots" SET "booked" = "booked" - 1, "updatedAt" = now()
      WHERE "id" = ${slotId}::uuid AND "booked" > 0`;
    return true;
  }

  // ── bookings ──

  createBooking(tx: Tx, data: Prisma.LabBookingUncheckedCreateInput) {
    return tx.labBooking.create({ data });
  }

  /** Items snapshot the tests (name, category, price, template) at booking time. */
  createItems(
    tx: Tx,
    bookingId: string,
    tests: readonly TestRow[],
    categoryNames: ReadonlyMap<string, string>,
  ) {
    return tx.labBookingItem.createMany({
      data: tests.map((t) => ({
        bookingId,
        testId: t.id,
        testName: t.name,
        categoryName: categoryNames.get(t.categoryId) ?? '',
        sampleType: t.sampleType,
        price: t.price,
        tatDays: t.tatDays,
        resultTemplate: t.resultTemplate,
        ...(t.resultConfig === null ? {} : { resultConfig: t.resultConfig }),
      })),
    });
  }

  byId(id: string, tx?: Tx) {
    return this.client(tx).labBooking.findUnique({ where: { id } });
  }

  async lock(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT "id" FROM "vet_lab_bookings" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.labBooking.findUnique({ where: { id } });
  }

  /** Conditional status change (D-63 state machines): from-status guard; 0 rows → null. */
  async move(
    tx: Tx,
    id: string,
    from: LabBookingStatus,
    to: LabBookingStatus,
    data: Prisma.LabBookingUncheckedUpdateInput = {},
  ) {
    return this.edit(() =>
      tx.labBooking.update({
        where: { id, status: from },
        data: { ...data, status: to, prevStatus: from, version: { increment: 1 } },
      }),
    );
  }

  setPaymentId(tx: Tx | undefined, id: string, paymentId: string) {
    return this.client(tx).labBooking.updateMany({
      where: { id, paymentId: null },
      data: { paymentId },
    });
  }

  setKitDispatched(id: string) {
    return this.deps.db.labBooking.updateMany({
      where: { id, kitDispatchedAt: null, status: 'PICKUP_SCHEDULED' },
      data: { kitDispatchedAt: new Date() },
    });
  }

  /** D-81: a vet's bookings, newest first (index vetId, createdAt). */
  listForVet(vetId: string, take: number) {
    return this.deps.db.labBooking.findMany({
      where: { vetId },
      orderBy: { createdAt: 'desc' },
      take,
    });
  }

  markVetSeen(id: string) {
    return this.deps.db.labBooking.updateMany({
      where: { id, vetSeenAt: null },
      data: { vetSeenAt: new Date() },
    });
  }

  markViewed(id: string) {
    return this.deps.db.labBooking.updateMany({
      where: { id, resultViewedAt: null },
      data: { resultViewedAt: new Date() },
    });
  }

  async markRefundRequested(tx: Tx, id: string, amount: string): Promise<boolean> {
    const n = await tx.labBooking.updateMany({
      where: { id, refundStatus: null },
      data: { refundStatus: 'REQUESTED', refundAmount: amount },
    });
    return n.count === 1;
  }

  setRefundOutcome(tx: Tx, id: string, status: 'PROCESSED' | 'FAILED') {
    return tx.labBooking.updateMany({
      where: { id, refundStatus: 'REQUESTED' },
      data: { refundStatus: status },
    });
  }

  items(bookingIds: readonly string[], tx?: Tx) {
    if (bookingIds.length === 0) return Promise.resolve([]);
    return this.client(tx).labBookingItem.findMany({
      where: { bookingId: { in: [...bookingIds] } },
      orderBy: { testName: 'asc' },
    });
  }

  results(bookingIds: readonly string[], tx?: Tx) {
    if (bookingIds.length === 0) return Promise.resolve([]);
    return this.client(tx).labResult.findMany({ where: { bookingId: { in: [...bookingIds] } } });
  }

  listForFarm(farmId: string, cursor: string | undefined, take: number) {
    return this.deps.db.labBooking.findMany({
      where: { farmId, ...(cursor === undefined ? {} : { id: { lt: cursor } }) },
      orderBy: { id: 'desc' },
      take,
    });
  }

  adminList(q: { status?: LabBookingStatus; labId?: string; cursor?: string; take: number }) {
    return this.deps.db.labBooking.findMany({
      where: {
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.labId === undefined ? {} : { labId: q.labId }),
        ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
      },
      orderBy: { id: 'desc' },
      take: q.take,
    });
  }

  /** Bookings created in a range per status (index: createdAt, status). */
  async stats(createdAt: { gte: Date; lt: Date }) {
    const rows = await this.deps.db.labBooking.groupBy({
      by: ['status'],
      where: { createdAt },
      _count: { _all: true },
    });
    return rows.map((r) => ({ status: r.status, count: r._count._all }));
  }

  consentPending(farmId: string) {
    return this.deps.db.labBooking.findMany({
      where: { farmId, status: 'AWAITING_FARMER_CONSENT' },
      orderBy: { createdAt: 'asc' },
      take: 20,
    });
  }

  duePayment(now: Date) {
    return this.deps.db.labBooking.findMany({
      where: { status: 'PENDING_PAYMENT', paymentExpiresAt: { lte: now } },
      select: { id: true },
      take: 200,
    });
  }

  dueConsent(now: Date) {
    return this.deps.db.labBooking.findMany({
      where: { status: 'AWAITING_FARMER_CONSENT', consentExpiresAt: { lte: now } },
      select: { id: true },
      take: 200,
    });
  }

  // ── results ──

  /** Maker entry: insert, or replace while still ENTERED (a released result is frozen). */
  async putResult(
    tx: Tx,
    row: {
      bookingId: string;
      itemId: string;
      data: Prisma.InputJsonValue;
      remarks: string | null;
      enteredBy: string;
    },
  ) {
    const n = await tx.labResult.updateMany({
      where: { itemId: row.itemId, status: 'ENTERED' },
      data: {
        data: row.data,
        remarks: row.remarks,
        enteredBy: row.enteredBy,
        enteredAt: new Date(),
        version: { increment: 1 },
      },
    });
    if (n.count === 1) return true;
    if ((await tx.labResult.count({ where: { itemId: row.itemId } })) > 0) return false;
    await tx.labResult.create({ data: row });
    return true;
  }

  releaseResults(tx: Tx, bookingId: string, by: string) {
    return tx.labResult.updateMany({
      where: { bookingId, status: 'ENTERED' },
      data: {
        status: 'RELEASED',
        releasedBy: by,
        releasedAt: new Date(),
        version: { increment: 1 },
      },
    });
  }

  // ── events ──

  addEvent(
    tx: Tx,
    row: {
      bookingId: string;
      type: string;
      actorUserId: string | null;
      data?: Prisma.InputJsonValue;
    },
  ) {
    return tx.labEvent.create({ data: row });
  }

  events(bookingId: string) {
    return this.deps.db.labEvent.findMany({ where: { bookingId }, orderBy: { createdAt: 'asc' } });
  }
}
