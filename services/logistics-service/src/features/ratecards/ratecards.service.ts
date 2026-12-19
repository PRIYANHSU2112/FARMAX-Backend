import { AppError, ErrorCode, NotFoundError } from '@farmx/common/errors';
import type { RunInTransaction } from '@farmx/database';

import { type Caller, actorOf } from '../../middleware/guards.js';
import { conflict, toDate, versionConflict, ymd } from '../../middleware/http.js';
import type { AuditService } from '../audit/index.js';
import type { RateCardRow, RateCardsRepository } from './ratecards.repository.js';
import { type Rates, pickCard } from './ratecards.rules.js';

const OPEN_END = '9999-12-31';

export interface RateCardInput {
  name: string;
  warehouseId: string | null;
  refrigerated: boolean;
  driverType: string | null;
  basePerTripPaise: number;
  perKmPaise: number;
  perStopPaise: number;
  perFailedStopPaise: number;
  perTransferDropPaise: number;
  assetLossPaise: number;
  waitingFreeMin: number;
  waitingPerHourPaise: number;
  effectiveFrom: string;
  effectiveUntil?: string;
}

const view = (c: RateCardRow) => {
  const until = ymd(c.effectiveUntil);
  return {
    rateCardId: c.id,
    name: c.name,
    warehouseId: c.warehouseId,
    refrigerated: c.refrigerated,
    driverType: c.driverType,
    basePerTripPaise: c.basePerTripPaise,
    perKmPaise: c.perKmPaise,
    perStopPaise: c.perStopPaise,
    perFailedStopPaise: c.perFailedStopPaise,
    perTransferDropPaise: c.perTransferDropPaise,
    assetLossPaise: c.assetLossPaise,
    waitingFreeMin: c.waitingFreeMin,
    waitingPerHourPaise: c.waitingPerHourPaise,
    effectiveFrom: ymd(c.effectiveFrom),
    effectiveUntil: until === OPEN_END ? null : until,
    status: c.status,
    version: c.version,
    createdBy: c.createdBy,
    createdAt: c.createdAt.toISOString(),
  };
};

const overlap = (err: unknown): boolean =>
  /23P01|exclusion constraint|logistics_rate_cards_no_overlap/i.test(String(err));

const badRange = () =>
  new AppError(ErrorCode.VALIDATION_ERROR, 'effectiveUntil must be after effectiveFrom', 422, {
    details: { reason: 'INVALID_RANGE' },
  });

/**
 * Driver rate cards (D-67 §4.3), admin only (`logistics.fare_rate_manage`, GLOBAL). Rates never
 * change in place: retire a card (or end it with `effectiveUntil`) and add a new one, so settled
 * statements always match the card they were priced with.
 */
export class RateCardsService {
  constructor(
    private readonly deps: {
      rateCardsRepository: RateCardsRepository;
      auditService: AuditService;
      runInTransaction: RunInTransaction;
    },
  ) {}

  async list(q: {
    warehouseId?: string;
    status?: string;
    on?: string;
    cursor?: string;
    limit: number;
  }) {
    const on = q.on === undefined ? undefined : toDate(q.on);
    const rows = await this.deps.rateCardsRepository.list(
      {
        ...(q.warehouseId === undefined ? {} : { warehouseId: q.warehouseId }),
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(on === undefined ? {} : { effectiveFrom: { lte: on }, effectiveUntil: { gt: on } }),
      },
      q.cursor,
      q.limit + 1,
    );
    const page = rows.slice(0, q.limit);
    return {
      items: page.map(view),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  async detail(id: string) {
    const c = await this.deps.rateCardsRepository.find(id);
    if (c === null) throw new NotFoundError('Rate card');
    return view(c);
  }

  async create(caller: Caller, input: RateCardInput) {
    const until = input.effectiveUntil ?? OPEN_END;
    if (until <= input.effectiveFrom) throw badRange();
    try {
      return view(
        await this.deps.runInTransaction(async (tx) => {
          const c = await this.deps.rateCardsRepository.create(tx, {
            ...input,
            effectiveFrom: toDate(input.effectiveFrom),
            effectiveUntil: toDate(until),
            createdBy: caller.userId,
          });
          await this.deps.auditService.record(tx, actorOf(caller), {
            action: 'rate_card.created',
            targetType: 'rate_card',
            targetId: c.id,
            warehouseId: c.warehouseId,
            after: view(c),
          });
          return c;
        }),
      );
    } catch (err) {
      if (overlap(err))
        throw conflict(
          'RATE_CARD_OVERLAP',
          'Another active card covers these dates for the same scope',
        );
      throw err;
    }
  }

  async update(
    caller: Caller,
    id: string,
    input: { name?: string; effectiveUntil?: string; status?: 'RETIRED'; expectedVersion: number },
  ) {
    const c = await this.deps.rateCardsRepository.find(id);
    if (c === null) throw new NotFoundError('Rate card');
    if (input.effectiveUntil !== undefined && input.effectiveUntil <= (ymd(c.effectiveFrom) ?? ''))
      throw badRange();
    try {
      await this.deps.runInTransaction(async (tx) => {
        const okUpdate = await this.deps.rateCardsRepository.update(tx, id, input.expectedVersion, {
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.effectiveUntil === undefined
            ? {}
            : { effectiveUntil: toDate(input.effectiveUntil) }),
          ...(input.status === undefined ? {} : { status: input.status }),
        });
        if (!okUpdate) throw versionConflict(c.version);
        await this.deps.auditService.record(tx, actorOf(caller), {
          action: 'rate_card.updated',
          targetType: 'rate_card',
          targetId: id,
          warehouseId: c.warehouseId,
          before: view(c),
          after: { name: input.name, effectiveUntil: input.effectiveUntil, status: input.status },
        });
      });
    } catch (err) {
      if (overlap(err))
        throw conflict(
          'RATE_CARD_OVERLAP',
          'Another active card covers these dates for the same scope',
        );
      throw err;
    }
    return this.detail(id);
  }

  /** Statements: the card for one trip (warehouse, vehicle, driver type, departure date). */
  async ratesFor(trip: {
    warehouseId: string | null;
    refrigerated: boolean;
    driverType: string;
    date: Date;
  }): Promise<Rates | null> {
    const card = pickCard(
      await this.deps.rateCardsRepository.inForce(trip.date, trip.warehouseId),
      trip,
    );
    return card === null
      ? null
      : {
          rateCardId: card.id,
          basePerTripPaise: card.basePerTripPaise,
          perKmPaise: card.perKmPaise,
          perStopPaise: card.perStopPaise,
          perFailedStopPaise: card.perFailedStopPaise,
          perTransferDropPaise: card.perTransferDropPaise,
          assetLossPaise: card.assetLossPaise,
          waitingFreeMin: card.waitingFreeMin,
          waitingPerHourPaise: card.waitingPerHourPaise,
        };
  }
}
