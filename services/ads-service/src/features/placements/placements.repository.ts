import { cursorArgs, toPage, type Tx } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Paginated } from '@farmx/common/types';
import type { Cradle } from '@fastify/awilix';

import type {
  PlacementCode,
  RateCardConfig,
  RateCardListQuery,
  RateCardStatus,
} from './placements.types.js';

export interface PlacementChanges {
  name?: string;
  description?: string;
  status?: 'ACTIVE' | 'PAUSED';
  statusReason?: string | null;
  updatedBy: string;
}

export interface RateCardChanges {
  effectiveFrom?: Date;
  config?: RateCardConfig;
  note?: string;
  updatedBy?: string;
  status?: RateCardStatus;
  decidedBy?: string;
  decidedAt?: Date;
  decisionReason?: string | null;
}

const json = (config: RateCardConfig | undefined) =>
  config as unknown as Prisma.InputJsonObject | undefined;

const PLACEMENT = {
  code: true,
  name: true,
  description: true,
  scope: true,
  surfaces: true,
  formats: true,
  status: true,
  statusReason: true,
  sortOrder: true,
  version: true,
  updatedBy: true,
  updatedAt: true,
} as const;

const RATE_CARD = {
  id: true,
  revision: true,
  status: true,
  effectiveFrom: true,
  config: true,
  note: true,
  proposedBy: true,
  updatedBy: true,
  decidedBy: true,
  decidedAt: true,
  decisionReason: true,
  version: true,
  createdAt: true,
  updatedAt: true,
} as const;

export type PlacementRow = Prisma.AdPlacementGetPayload<{ select: typeof PLACEMENT }>;
export type RateCardRow = Omit<
  Prisma.AdRateCardGetPayload<{ select: typeof RATE_CARD }>,
  'config'
> & {
  config: RateCardConfig;
};

/** `config` is stored only after `rateCardConfigSchema` accepted it. */
const asCard = (row: Prisma.AdRateCardGetPayload<{ select: typeof RATE_CARD }>): RateCardRow =>
  row as unknown as RateCardRow;

/** Only place that touches `ad_placements` and `ad_rate_cards`. */
export class PlacementsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  listPlacements(): Promise<PlacementRow[]> {
    return this.db.adPlacement.findMany({ orderBy: { sortOrder: 'asc' }, select: PLACEMENT });
  }

  findPlacement(tx: Tx, code: PlacementCode): Promise<PlacementRow | null> {
    return tx.adPlacement.findUnique({ where: { code }, select: PLACEMENT });
  }

  /** Optimistic update: 0 rows = the version moved on (or the row is LATER). */
  async updatePlacement(
    tx: Tx,
    code: PlacementCode,
    expectedVersion: number,
    data: PlacementChanges,
  ): Promise<boolean> {
    const { count } = await tx.adPlacement.updateMany({
      where: { code, version: expectedVersion, status: { not: 'LATER' } },
      data: { ...data, version: { increment: 1 } },
    });
    return count === 1;
  }

  /** The card that prices `day`: latest APPROVED with effectiveFrom ≤ day (ties: newest revision). */
  async cardInForce(day: Date, tx: Tx | Cradle['db'] = this.db): Promise<RateCardRow | null> {
    const row = await tx.adRateCard.findFirst({
      where: { status: 'APPROVED', effectiveFrom: { lte: day } },
      orderBy: [{ effectiveFrom: 'desc' }, { revision: 'desc' }],
      select: RATE_CARD,
    });
    return row === null ? null : asCard(row);
  }

  async listCards(query: RateCardListQuery): Promise<Paginated<RateCardRow>> {
    const rows = await this.db.adRateCard.findMany({
      where: query.status === undefined ? {} : { status: query.status },
      orderBy: { id: 'desc' },
      select: RATE_CARD,
      ...cursorArgs(query),
    });
    return toPage(rows.map(asCard), query.limit);
  }

  async findCard(id: string, tx: Tx | Cradle['db'] = this.db): Promise<RateCardRow | null> {
    const row = await tx.adRateCard.findUnique({ where: { id }, select: RATE_CARD });
    return row === null ? null : asCard(row);
  }

  /** Next revision number; the advisory lock serialises concurrent proposals (rare). */
  async nextRevision(tx: Tx): Promise<number> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('ad_rate_cards.revision'))`;
    const { _max } = await tx.adRateCard.aggregate({ _max: { revision: true } });
    return (_max.revision ?? 0) + 1;
  }

  async createCard(
    tx: Tx,
    data: Required<Pick<RateCardChanges, 'effectiveFrom' | 'config' | 'note' | 'updatedBy'>> & {
      revision: number;
      proposedBy: string;
    },
  ): Promise<RateCardRow> {
    return asCard(
      await tx.adRateCard.create({
        data: { ...data, config: json(data.config) ?? {} },
        select: RATE_CARD,
      }),
    );
  }

  /** Changes a PENDING_APPROVAL card at the expected version; false = it moved on. */
  async updatePendingCard(
    tx: Tx,
    id: string,
    expectedVersion: number,
    data: RateCardChanges,
  ): Promise<boolean> {
    const { count } = await tx.adRateCard.updateMany({
      where: { id, version: expectedVersion, status: 'PENDING_APPROVAL' },
      data: { ...data, config: json(data.config), version: { increment: 1 } },
    });
    return count === 1;
  }
}
