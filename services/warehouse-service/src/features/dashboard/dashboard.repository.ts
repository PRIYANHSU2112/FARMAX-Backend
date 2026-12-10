import type { Tx } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from '../../adapters/uuid.js';
import type { AlertCandidate, AlertStatus, AlertType } from './dashboard.types.js';

export interface AlertRow {
  id: string;
  warehouseId: string;
  type: AlertType;
  severity: string;
  dedupeKey: string;
  subjectKind: string;
  subjectId: string | null;
  subjectLabel: string;
  detail: string;
  actionLabel: string | null;
  actionKind: string | null;
  actionRefId: string | null;
  status: AlertStatus;
  raisedAt: Date;
  acknowledgedAt: Date | null;
  acknowledgedBy: string | null;
  resolvedAt: Date | null;
  resolvedBy: string | null;
}

export interface AlertFilter {
  warehouseIds: 'ALL' | readonly string[];
  warehouseId?: string;
  statuses: readonly AlertStatus[];
  types?: readonly AlertType[];
  severity?: string;
  from?: Date;
  to?: Date;
  after?: [string, string];
  limit: number;
}

const whIn = (ids: 'ALL' | readonly string[]) => (ids === 'ALL' ? Prisma.sql`TRUE` : Prisma.sql`"warehouseId" = ANY(${[...ids]}::uuid[])`);

/** Only place that touches `warehouse_alerts` (D-74 W1). */
export class DashboardRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** Insert the candidates that have no live alert yet (partial unique on dedupeKey) → new rows. */
  async raise(tx: Tx, c: readonly AlertCandidate[]): Promise<AlertRow[]> {
    if (c.length === 0) return [];
    const col = <T>(f: (x: AlertCandidate) => T) => c.map(f);
    return tx.$queryRaw<AlertRow[]>(Prisma.sql`
      INSERT INTO "warehouse_alerts" ("id", "warehouseId", "type", "severity", "dedupeKey", "subjectKind", "subjectId", "subjectLabel",
                                      "detail", "actionLabel", "actionKind", "actionRefId")
      SELECT t."id", t."w", t."t"::"WmsAlertType", t."s"::"WmsAlertSeverity", t."k", t."sk", t."sid", t."sl", t."d", t."al", t."ak", t."ar"
      FROM unnest(${col(() => uuidv7())}::uuid[], ${col((x) => x.warehouseId)}::uuid[], ${col((x) => x.type)}::text[],
                  ${col((x) => x.severity)}::text[], ${col((x) => x.dedupeKey)}::text[], ${col((x) => x.subject.kind)}::text[],
                  ${col((x) => x.subject.id)}::uuid[], ${col((x) => x.subject.label.slice(0, 200))}::text[], ${col((x) => x.detail.slice(0, 500))}::text[],
                  ${col((x) => x.action?.label ?? null)}::text[], ${col((x) => x.action?.kind ?? null)}::text[], ${col((x) => x.action?.refId ?? null)}::uuid[])
        AS t("id", "w", "t", "s", "k", "sk", "sid", "sl", "d", "al", "ak", "ar")
      ON CONFLICT ("dedupeKey") WHERE "status" <> 'RESOLVED' DO NOTHING
      RETURNING *`);
  }

  /** Resolve live alerts of the given types whose condition is gone (AUTO). */
  resolveMissing(tx: Tx, types: readonly AlertType[], keep: readonly string[]): Promise<number> {
    if (types.length === 0) return Promise.resolve(0);
    return tx.$executeRaw(Prisma.sql`
      UPDATE "warehouse_alerts" SET "status" = 'RESOLVED', "resolvedAt" = now(), "resolvedBy" = 'AUTO'
      WHERE "status" <> 'RESOLVED' AND "type"::text = ANY(${[...types]}::text[]) AND NOT ("dedupeKey" = ANY(${[...keep]}::text[]))`);
  }

  list(f: AlertFilter): Promise<AlertRow[]> {
    return this.db.$queryRaw<AlertRow[]>(Prisma.sql`
      SELECT * FROM "warehouse_alerts"
      WHERE ${whIn(f.warehouseIds)} AND "status"::text = ANY(${[...f.statuses]}::text[])
        ${f.warehouseId === undefined ? Prisma.empty : Prisma.sql`AND "warehouseId" = ${f.warehouseId}::uuid`}
        ${f.types === undefined ? Prisma.empty : Prisma.sql`AND "type"::text = ANY(${[...f.types]}::text[])`}
        ${f.severity === undefined ? Prisma.empty : Prisma.sql`AND "severity"::text = ${f.severity}`}
        ${f.from === undefined ? Prisma.empty : Prisma.sql`AND "raisedAt" >= ${f.from} AND "raisedAt" < ${f.to}`}
        ${f.after === undefined ? Prisma.empty : Prisma.sql`AND ("raisedAt", "id") < (${new Date(f.after[0])}, ${f.after[1]}::uuid)`}
      ORDER BY "raisedAt" DESC, "id" DESC LIMIT ${f.limit + 1}`);
  }

  /** Live alerts per type + severity, and per status (tab badges). */
  async counts(ids: 'ALL' | readonly string[], warehouseId?: string) {
    const rows = await this.db.$queryRaw<{ type: string; severity: string; status: string; n: bigint }[]>(Prisma.sql`
      SELECT "type"::text AS "type", "severity"::text AS "severity", "status"::text AS "status", COUNT(*) AS "n" FROM "warehouse_alerts"
      WHERE "status" <> 'RESOLVED' AND ${whIn(ids)} ${warehouseId === undefined ? Prisma.empty : Prisma.sql`AND "warehouseId" = ${warehouseId}::uuid`}
      GROUP BY 1, 2, 3`);
    return rows.map((r) => ({ ...r, n: Number(r.n) }));
  }

  get(id: string): Promise<AlertRow | null> {
    return this.db.wmsAlert.findUnique({ where: { id } });
  }

  /** OPEN → ACKNOWLEDGED (idempotent: an acknowledged alert stays as it is). */
  async acknowledge(tx: Tx, id: string, userId: string): Promise<boolean> {
    const n = await tx.$executeRaw`
      UPDATE "warehouse_alerts" SET "status" = 'ACKNOWLEDGED', "acknowledgedAt" = now(), "acknowledgedBy" = ${userId}::uuid
      WHERE "id" = ${id}::uuid AND "status" = 'OPEN'`;
    return n > 0;
  }
}
