import { type Tx, cursorArgs } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { DraftPurchase } from './sync.types.js';

export type DraftRow = Prisma.AccDispatchDraftGetPayload<object>;
export type IssueRow = Prisma.AccIssueGetPayload<object>;

export interface IssueInput {
  kind: string;
  refKey: string;
  source?: string | null;
  subject: string;
  detail: string;
  payload?: unknown;
}
export interface IssueQuery {
  status?: string;
  kind?: string;
  ownerId?: string;
  cursor?: string;
  limit: number;
}

/** Only place that touches acc_dispatch_drafts, acc_sync_cursors and acc_issues. */
export class SyncRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  private get db() {
    return this.deps.db;
  }

  // ── drafts and dispatches ──

  draft(tx: Tx | undefined, shipmentId: string): Promise<DraftRow | null> {
    return (tx ?? this.db).accDispatchDraft.findUnique({ where: { shipmentId } });
  }

  /** Writes the draft of a shipment that is still here; one that left is never changed. */
  async putDraft(
    tx: Tx,
    d: {
      shipmentId: string;
      shipmentNo: string;
      orderId: string;
      warehouseId: string;
      invoiceNo: string;
      status: 'READY' | 'ERROR';
      error: string | null;
      purchases: DraftPurchase[];
    },
  ): Promise<void> {
    const { shipmentId, purchases, ...rest } = d;
    const data = { ...rest, purchases: purchases as unknown as Prisma.InputJsonValue };
    await tx.$queryRaw`SELECT 1 FROM "acc_dispatch_drafts" WHERE "shipmentId" = ${shipmentId}::uuid FOR UPDATE`;
    const n = await tx.accDispatchDraft.updateMany({
      where: { shipmentId, dispatchedAt: null },
      data,
    });
    if (n.count === 0)
      await tx.accDispatchDraft.createMany({ data: { shipmentId, ...data }, skipDuplicates: true });
  }

  /** The shipment left. Its draft counts only for the invoice it was made for. */
  async left(
    tx: Tx,
    s: Pick<DraftRow, 'shipmentId' | 'shipmentNo' | 'orderId' | 'warehouseId' | 'invoiceNo'> & {
      dispatchedAt: Date;
    },
  ): Promise<void> {
    await tx.$executeRaw`
      INSERT INTO "acc_dispatch_drafts" AS d
        ("shipmentId", "shipmentNo", "orderId", "warehouseId", "invoiceNo", "status", "dispatchedAt", "updatedAt")
      VALUES (${s.shipmentId}::uuid, ${s.shipmentNo}, ${s.orderId}::uuid, ${s.warehouseId}::uuid, ${s.invoiceNo}, 'POSTED', ${s.dispatchedAt}, now())
      ON CONFLICT ("shipmentId") DO UPDATE SET
        "purchases" = CASE WHEN d."status" = 'ERROR' OR d."invoiceNo" <> ${s.invoiceNo} THEN '[]'::jsonb ELSE d."purchases" END,
        "invoiceNo" = ${s.invoiceNo}, "status" = 'POSTED', "error" = NULL,
        "dispatchedAt" = ${s.dispatchedAt}, "updatedAt" = now()
      WHERE d."dispatchedAt" IS NULL`;
  }

  async dropDraft(tx: Tx, shipmentId: string): Promise<void> {
    await tx.accDispatchDraft.updateMany({
      where: { shipmentId, dispatchedAt: null },
      data: { status: 'DROPPED' },
    });
  }

  drafts(ids: readonly string[]) {
    return this.db.accDispatchDraft.findMany({ where: { shipmentId: { in: [...ids] } } });
  }

  /** Left more than two hours ago and still without a sale in the books or their opening balances. */
  unsold(before: Date, limit: number) {
    return this.db.$queryRaw<
      { shipmentId: string; shipmentNo: string; dispatchedAt: Date; invoiceNo: string }[]
    >`
      SELECT d."shipmentId", d."shipmentNo", d."dispatchedAt", d."invoiceNo" FROM "acc_dispatch_drafts" d
      WHERE d."dispatchedAt" < ${before} AND NOT EXISTS (
        SELECT 1 FROM "acc_documents" i
        WHERE i."shipmentId" = d."shipmentId" AND i."type" = 'SALES_INVOICE' AND (
          EXISTS (SELECT 1 FROM "acc_journals" j WHERE j."sourceKey" = i."postKey")
          OR EXISTS (SELECT 1 FROM "acc_opening_keys" k WHERE k."sourceKey" = i."postKey")))
      ORDER BY d."dispatchedAt" LIMIT ${limit}`;
  }

  // ── cursors ──

  cursors() {
    return this.db.accSyncCursor.findMany();
  }

  cursor(source: string) {
    return this.db.accSyncCursor.findUnique({ where: { source } });
  }

  async started(source: string): Promise<void> {
    const at = new Date();
    await this.db.accSyncCursor.upsert({
      where: { source },
      create: { source, lastRunAt: at },
      update: { lastRunAt: at },
    });
  }

  /** Only forward: a deep re-read never moves the cursor back. */
  async advance(tx: Tx, source: string, cursor: string): Promise<void> {
    await tx.$executeRaw`
      UPDATE "acc_sync_cursors" SET "cursor" = ${cursor}
      WHERE "source" = ${source} AND ("cursor" IS NULL OR "cursor" < ${cursor})`;
  }

  async finished(source: string, error: string | null): Promise<void> {
    await this.db.accSyncCursor.update({
      where: { source },
      data:
        error === null
          ? { lastOkAt: new Date(), lastError: null }
          : { lastError: error.slice(0, 500) },
    });
  }

  /** Every source is read from its first row again (Rebuild). */
  async resetCursors(tx: Tx): Promise<void> {
    await tx.accSyncCursor.updateMany({ data: { cursor: null, lastOkAt: null } });
  }

  // ── issues ──

  /** Opens an issue, or counts one more attempt on the open one. */
  async raise(tx: Tx, i: IssueInput): Promise<void> {
    const data = {
      source: i.source ?? null,
      subject: i.subject.slice(0, 160),
      detail: i.detail.slice(0, 500),
      payload: i.payload === undefined ? Prisma.DbNull : (i.payload as Prisma.InputJsonValue),
    };
    await tx.accIssue.upsert({
      where: { kind_refKey: { kind: i.kind, refKey: i.refKey } },
      create: { kind: i.kind, refKey: i.refKey, ...data },
      update: {
        ...data,
        attempts: { increment: 1 },
        status: 'OPEN',
        resolvedAt: null,
        resolvedBy: null,
        version: { increment: 1 },
      },
    });
  }

  /** Opens an issue unless it was ever raised: one a person closed stays closed. */
  async raiseOnce(tx: Tx, i: IssueInput): Promise<void> {
    const known = await tx.accIssue.findUnique({
      where: { kind_refKey: { kind: i.kind, refKey: i.refKey } },
      select: { id: true },
    });
    if (known === null) await this.raise(tx, i);
  }

  async clear(tx: Tx, kind: string, refKeys: readonly string[]): Promise<void> {
    if (refKeys.length === 0) return;
    await tx.accIssue.updateMany({
      where: { kind, refKey: { in: [...refKeys] }, status: 'OPEN' },
      data: { status: 'RESOLVED', resolvedAt: new Date(), version: { increment: 1 } },
    });
  }

  /** Makes the open issues of a kind match a fresh check: new ones open, gone ones close. */
  async match(tx: Tx, kind: string, now: readonly Omit<IssueInput, 'kind'>[]): Promise<void> {
    const open = await tx.accIssue.findMany({
      where: { kind, status: 'OPEN' },
      select: { refKey: true, detail: true },
    });
    const known = new Map(open.map((o) => [o.refKey, o.detail]));
    const wanted = new Set(now.map((n) => n.refKey));
    await this.clear(
      tx,
      kind,
      open.filter((o) => !wanted.has(o.refKey)).map((o) => o.refKey),
    );
    // One a person closed with a note stays closed while nothing about it changed.
    const closed = new Map(
      (
        await tx.accIssue.findMany({
          where: { kind, status: 'CLOSED', refKey: { in: [...wanted] } },
          select: { refKey: true, detail: true },
        })
      ).map((c) => [c.refKey, c.detail]),
    );
    for (const n of now)
      if ((known.get(n.refKey) ?? closed.get(n.refKey)) !== n.detail.slice(0, 500))
        await this.raise(tx, { kind, ...n });
  }

  issues(q: IssueQuery) {
    return this.db.accIssue.findMany({
      where: { status: q.status, kind: q.kind, ownerId: q.ownerId },
      orderBy: { id: 'desc' },
      ...cursorArgs(q),
      omit: { payload: true },
    });
  }

  async openCounts(): Promise<Record<string, number>> {
    const rows = await this.db.accIssue.groupBy({
      by: ['kind'],
      where: { status: 'OPEN' },
      _count: { _all: true },
    });
    return Object.fromEntries(rows.map((r) => [r.kind, r._count._all]));
  }

  issue(id: string) {
    return this.db.accIssue.findUnique({ where: { id } });
  }

  /** Records that would not post, the longest waiting first. */
  retryable(limit: number) {
    return this.db.accIssue.findMany({
      where: { status: 'OPEN', kind: 'POSTING' },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
  }

  async lockIssue(tx: Tx, id: string): Promise<IssueRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "acc_issues" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.accIssue.findUnique({ where: { id } });
  }

  assign(tx: Tx, id: string, ownerId: string | null) {
    return tx.accIssue.update({
      where: { id },
      data: { ownerId, version: { increment: 1 } },
    });
  }

  close(tx: Tx, id: string, by: string, note: string) {
    return tx.accIssue.update({
      where: { id },
      data: {
        status: 'CLOSED',
        resolvedAt: new Date(),
        resolvedBy: by,
        note,
        version: { increment: 1 },
      },
    });
  }
}
