import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import {
  type StaffDocType,
  type StatusMap,
  type TeamTaskCount,
  type TeamTaskFilter,
  type TeamTaskRow,
  type WorkArea,
  rawOf,
} from './team.types.js';

/** D-78 N02: filter, order and page the normalised rows of one source (`total` before LIMIT). */
export const teamTaskSql = (inner: Prisma.Sql, f: TeamTaskFilter, take: number): Prisma.Sql => {
  const like = f.q === undefined ? null : `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  return Prisma.sql`SELECT x.*, count(*) OVER()::int AS total FROM (${inner}) x WHERE TRUE
    ${f.doneSince === undefined ? Prisma.empty : Prisma.sql`AND (x.status <> 'DONE' OR x."doneAt" >= ${f.doneSince})`}
    ${f.assigneeId === undefined ? Prisma.empty : Prisma.sql`AND x."assigneeId" = ${f.assigneeId}`}
    ${f.priority === undefined ? Prisma.empty : Prisma.sql`AND x.priority = ${f.priority}`}
    ${like === null ? Prisma.empty : Prisma.sql`AND (x."taskNo" ILIKE ${like} OR x."refNo" ILIKE ${like} OR x.title ILIKE ${like})`}
    ORDER BY x."dueAt" ASC NULLS LAST, x."createdAt" ASC, x."taskId" LIMIT ${take}`;
};

/** D-78 N01: open / in progress / review / done-since counts per type, and how many are due before `soon`. */
export const teamTaskCountSql = (inner: Prisma.Sql, doneSince: Date, soon: Date): Prisma.Sql =>
  Prisma.sql`SELECT x.type, x.status, count(*)::int AS n,
      count(*) FILTER (WHERE x."dueAt" < ${soon} AND x.status <> 'DONE')::int AS "atRisk"
    FROM (${inner}) x WHERE x.status <> 'DONE' OR x."doneAt" >= ${doneSince} GROUP BY 1, 2`;

const TEAM_STATUS: StatusMap = {
  OPEN: ['OPEN'],
  IN_PROGRESS: ['IN_PROGRESS'],
  NEEDS_REVIEW: ['NEEDS_REVIEW'],
  DONE: ['DONE'],
  CANCELLED: ['CANCELLED'],
};
export type TeamTaskRecord = Prisma.WmsTeamTaskGetPayload<object>;

const PROFILE = {
  warehouseId: true,
  userId: true,
  phone: true,
  workAreas: true,
  jobTitle: true,
  shiftId: true,
  status: true,
} as const satisfies Prisma.WmsStaffProfileSelect;

const DOC = {
  userId: true,
  docType: true,
  mediaKey: true,
  mime: true,
  sizeBytes: true,
  uploadedAt: true,
} as const satisfies Prisma.WmsStaffDocumentSelect;

export type ProfileRow = Prisma.WmsStaffProfileGetPayload<{ select: typeof PROFILE }>;
export type DocRow = Prisma.WmsStaffDocumentGetPayload<{ select: typeof DOC }>;

/** Only place that touches `warehouse_staff_profiles` and `warehouse_staff_documents`. */
export class TeamRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  profiles(warehouseId: string): Promise<ProfileRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsStaffProfile.findMany({ where: { warehouseId }, select: PROFILE, take: 2_000 }),
    );
  }

  profile(warehouseId: string, userId: string): Promise<ProfileRow | null> {
    return withPrismaErrors(() =>
      this.db.wmsStaffProfile.findUnique({
        where: { warehouseId_userId: { warehouseId, userId } },
        select: PROFILE,
      }),
    );
  }

  upsertProfile(
    tx: Tx,
    key: { warehouseId: string; userId: string },
    data: {
      phone?: string | null;
      workAreas?: WorkArea[];
      shiftId?: string | null;
      jobTitle?: string | null;
      status?: 'ACTIVE' | 'INACTIVE';
      byUserId: string;
    },
  ): Promise<ProfileRow> {
    const { byUserId, ...fields } = data;
    return withPrismaErrors(() =>
      tx.wmsStaffProfile.upsert({
        where: { warehouseId_userId: key },
        create: {
          ...key,
          phone: fields.phone ?? null,
          workAreas: fields.workAreas ?? [],
          shiftId: fields.shiftId ?? null,
          jobTitle: fields.jobTitle ?? null,
          status: fields.status ?? 'ACTIVE',
          createdByUserId: byUserId,
          updatedByUserId: byUserId,
        },
        update: { ...fields, updatedByUserId: byUserId },
        select: PROFILE,
      }),
    );
  }

  documents(warehouseId: string, userIds?: readonly string[]): Promise<DocRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsStaffDocument.findMany({
        where: { warehouseId, ...(userIds === undefined ? {} : { userId: { in: [...userIds] } }) },
        select: DOC,
        orderBy: { docType: 'asc' },
      }),
    );
  }

  /** One current file per type: a re-upload replaces it (the old key is returned for cleanup). */
  async putDocument(
    tx: Tx,
    data: {
      warehouseId: string;
      userId: string;
      docType: StaffDocType;
      mediaKey: string;
      mime: string;
      sizeBytes: number;
      uploadedByUserId: string;
    },
  ): Promise<string | null> {
    const { warehouseId, userId, docType } = data;
    const before = await withPrismaErrors(() =>
      tx.wmsStaffDocument.findUnique({
        where: { warehouseId_userId_docType: { warehouseId, userId, docType } },
        select: { mediaKey: true },
      }),
    );
    await withPrismaErrors(() =>
      tx.wmsStaffDocument.upsert({
        where: { warehouseId_userId_docType: { warehouseId, userId, docType } },
        create: data,
        update: {
          mediaKey: data.mediaKey,
          mime: data.mime,
          sizeBytes: data.sizeBytes,
          uploadedByUserId: data.uploadedByUserId,
          uploadedAt: new Date(),
        },
      }),
    );
    return before?.mediaKey ?? null;
  }

  // ── D-78 (D12) free-form team tasks ──

  private teamTaskInner(f: TeamTaskFilter): Prisma.Sql {
    return Prisma.sql`SELECT t."id"::text AS "taskId", t."taskNo", 'GENERAL'::text AS type, t."title", t."refNo",
        t."assigneeId"::text AS "assigneeId", t."priority", t."status", t."dueAt", t."completedAt" AS "doneAt",
        t."createdAt", t."version", ('team/tasks/' || t."id") AS "deepLink"
      FROM "warehouse_team_tasks" t
      WHERE t."warehouseId" = ${f.warehouseId}::uuid AND t."status" = ANY(${rawOf(TEAM_STATUS, f.statuses)}::text[])`;
  }
  teamTasks(f: TeamTaskFilter, take: number): Promise<TeamTaskRow[]> {
    return this.db.$queryRaw<TeamTaskRow[]>(teamTaskSql(this.teamTaskInner(f), f, take));
  }
  teamTaskCounts(f: TeamTaskFilter & { doneSince: Date }, soon: Date): Promise<TeamTaskCount[]> {
    return this.db.$queryRaw<TeamTaskCount[]>(teamTaskCountSql(this.teamTaskInner(f), f.doneSince, soon));
  }
  teamTask(id: string, tx?: Tx): Promise<TeamTaskRecord | null> {
    return withPrismaErrors(() => (tx ?? this.db).wmsTeamTask.findUnique({ where: { id } }));
  }
  teamTaskByKey(createKey: string): Promise<TeamTaskRecord | null> {
    return withPrismaErrors(() => this.db.wmsTeamTask.findUnique({ where: { createKey } }));
  }
  insertTeamTask(tx: Tx, data: Prisma.WmsTeamTaskUncheckedCreateInput): Promise<TeamTaskRecord> {
    return withPrismaErrors(() => tx.wmsTeamTask.create({ data }));
  }
  /** Versioned update: false when the version moved (another person changed it first). */
  async updateTeamTask(tx: Tx, id: string, version: number, data: Prisma.WmsTeamTaskUncheckedUpdateInput): Promise<boolean> {
    const r = await withPrismaErrors(() =>
      tx.wmsTeamTask.updateMany({ where: { id, version }, data: { ...data, version: { increment: 1 } } }),
    );
    return r.count === 1;
  }
}
