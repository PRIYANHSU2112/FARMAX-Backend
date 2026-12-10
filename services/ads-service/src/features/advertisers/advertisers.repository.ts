import type { Paginated } from '@farmx/common/types';
import { cursorArgs, toPage, type Tx } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { AdvertiserListQuery, BillingAddress, Licence } from './advertisers.types.js';

export type { Prisma } from '@farmx/database/client';

/** Columns an admin write may set (dates already converted to `date` column values). */
export interface AdvertiserChanges {
  name?: string;
  legalName?: string;
  gstin?: string | null;
  stateCode?: string;
  billingAddress?: BillingAddress;
  licences?: Licence[];
  licenceValidUntil?: Date | null;
  brandIds?: string[];
  launchPartnerUntil?: Date | null;
  kycVerifiedAt?: Date | null;
  kycVerifiedBy?: string | null;
  status?: 'ACTIVE' | 'SUSPENDED' | 'CLOSED';
  statusReason?: string | null;
  closedAt?: Date;
}

type NewAdvertiser = AdvertiserChanges &
  Required<Pick<AdvertiserChanges, 'name' | 'legalName' | 'stateCode' | 'billingAddress'>> & {
    createdBy: string;
  };

const withJson = <T extends AdvertiserChanges>(data: T) => ({
  ...data,
  billingAddress: data.billingAddress as unknown as Prisma.InputJsonObject | undefined,
  licences: data.licences as unknown as Prisma.InputJsonArray | undefined,
});

const ADVERTISER = {
  id: true,
  name: true,
  legalName: true,
  gstin: true,
  stateCode: true,
  billingAddress: true,
  licences: true,
  licenceValidUntil: true,
  kycVerifiedAt: true,
  kycVerifiedBy: true,
  brandIds: true,
  launchPartnerUntil: true,
  status: true,
  statusReason: true,
  closedAt: true,
  createdBy: true,
  version: true,
  createdAt: true,
  updatedAt: true,
} as const;

export type AdvertiserRow = Prisma.AdAdvertiserGetPayload<{ select: typeof ADVERTISER }>;

/** Only place that touches `ad_advertisers`. */
export class AdvertisersRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  async list(query: AdvertiserListQuery): Promise<Paginated<AdvertiserRow>> {
    const rows = await this.db.adAdvertiser.findMany({
      where: {
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(query.q === undefined
          ? {}
          : {
              OR: [
                { name: { contains: query.q, mode: 'insensitive' } },
                { legalName: { contains: query.q, mode: 'insensitive' } },
              ],
            }),
      },
      orderBy: { id: 'desc' },
      select: ADVERTISER,
      ...cursorArgs(query),
    });
    return toPage(rows, query.limit);
  }

  find(id: string, tx: Tx | Cradle['db'] = this.db): Promise<AdvertiserRow | null> {
    return tx.adAdvertiser.findUnique({ where: { id }, select: ADVERTISER });
  }

  /** FOR SHARE: bookings and top-ups hold it, so closing (an UPDATE) waits for them. */
  async lockShared(tx: Tx, id: string): Promise<AdvertiserRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "ad_advertisers" WHERE "id" = ${id}::uuid FOR SHARE`;
    return this.find(id, tx);
  }

  create(tx: Tx, data: NewAdvertiser): Promise<AdvertiserRow> {
    return tx.adAdvertiser.create({
      data: {
        ...withJson(data),
        billingAddress: data.billingAddress as unknown as Prisma.InputJsonObject,
      },
      select: ADVERTISER,
    });
  }

  /** Optimistic update of a not-CLOSED advertiser; false = the version moved on. */
  async update(
    tx: Tx,
    id: string,
    expectedVersion: number,
    data: AdvertiserChanges,
  ): Promise<boolean> {
    const { count } = await tx.adAdvertiser.updateMany({
      where: { id, version: expectedVersion, status: { not: 'CLOSED' } },
      data: { ...withJson(data), version: { increment: 1 } },
    });
    return count === 1;
  }

  /** Licences of ACTIVE advertisers expiring on one of `days` (YYYY-MM-DD), any licence. */
  licencesDue(days: readonly string[]) {
    return this.db.$queryRaw<{ advertiserId: string; type: string; expiresOn: string }[]>`
      SELECT a."id" AS "advertiserId", l->>'type' AS "type", l->>'expiresOn' AS "expiresOn"
      FROM "ad_advertisers" a, jsonb_array_elements(a."licences") l
      WHERE a."status" = 'ACTIVE' AND l->>'expiresOn' = ANY(${[...days]}::text[])`;
  }

  names(ids: readonly string[]): Promise<{ id: string; name: string }[]> {
    return this.db.adAdvertiser.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true, name: true },
    });
  }

  async brandKit(id: string): Promise<Prisma.JsonValue | null> {
    const row = await this.db.adAdvertiser.findUnique({
      where: { id },
      select: { brandKit: true },
    });
    return row?.brandKit ?? null;
  }

  async setBrandKit(tx: Tx, id: string, kit: Prisma.InputJsonObject): Promise<void> {
    await tx.adAdvertiser.update({
      where: { id },
      data: { brandKit: kit, version: { increment: 1 } },
    });
  }
}
