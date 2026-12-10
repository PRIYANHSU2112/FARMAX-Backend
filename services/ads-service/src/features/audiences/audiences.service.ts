import { createHash } from 'node:crypto';

import { adsKeys } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';

import type {
  AudienceCount,
  AudienceFilter,
  TerritoryTree,
} from '../../adapters/catalog-clients.js';
import { rupees } from '../../adapters/money.js';
import type { VendorActor } from '../../middleware/guards.js';
import { type RateCardConfig, dayFare } from '../placements/index.js';

const COUNT_TTL_SECONDS = 60;
const TREE_TTL_SECONDS = 600;

type Deps = Pick<
  Cradle,
  'farmClient' | 'redis' | 'logger' | 'placementsService' | 'bookingsService' | 'insightsService'
>;

export interface EstimateInput extends AudienceFilter {
  productId?: string;
  variantId?: string;
}

/** Same filters in any order → the same cache key. */
const keyOf = (f: AudienceFilter): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        [...f.territoryCodes].sort(),
        [...f.mandalKeys].sort(),
        [...f.pinCodes].sort(),
        [...f.ageBands].sort(),
        [...f.productionTypes].sort(),
        f.includeB2c,
      ]),
    )
    .digest('hex')
    .slice(0, 32);

/**
 * The lowest regular fare a placement can have for this reach: lean season, first seat tag,
 * early booking (the guide's "from ₹…"); the band floor still applies.
 */
export const startingFare = (
  card: RateCardConfig,
  baseFareRupees: number,
  reachFarms: number,
): number => {
  const leanest = Math.min(...Object.values(card.seasons));
  return dayFare(
    { ...card, seasonCalendar: [], seasons: { ...card.seasons, NORMAL: leanest } },
    {
      baseFareRupees,
      reachFarms,
      day: '2000-01-01',
      leadDays: card.leadTime.earlyDays,
      seatsTaken: 0,
      seatsTotal: 1_000_000,
      lastMinute: false,
    },
  ).fare;
};

/**
 * Audiences (guide step 2) from farm-service counts: live farms whose owner allows personalised
 * offers. Counts under the privacy floor (25) are never shown as numbers ("fewer than 25").
 * farm-service answers are cached in redis-cache (count 60 s, tree 10 min); Redis down → direct.
 */
export class AudiencesService {
  constructor(private readonly deps: Deps) {}

  private async cached<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
    try {
      const hit = await this.deps.redis.get(key);
      if (hit !== null) return JSON.parse(hit) as T;
    } catch (err) {
      this.deps.logger.warn({ err }, 'audience cache unavailable');
    }
    const value = await load();
    await this.deps.redis.set(key, JSON.stringify(value), 'EX', ttl).catch(() => undefined);
    return value;
  }

  territories(): Promise<TerritoryTree[]> {
    return this.cached(adsKeys.geoTree(), TREE_TTL_SECONDS, () =>
      this.deps.farmClient.territories(),
    );
  }

  count(filter: AudienceFilter): Promise<AudienceCount> {
    return this.cached(adsKeys.audience(keyOf(filter)), COUNT_TTL_SECONDS, () =>
      this.deps.farmClient.audienceCount(filter),
    );
  }

  async estimate(vendor: VendorActor, input: EstimateInput) {
    const filter: AudienceFilter = {
      territoryCodes: input.territoryCodes,
      mandalKeys: input.mandalKeys,
      pinCodes: input.pinCodes,
      ageBands: input.ageBands,
      productionTypes: input.productionTypes,
      includeB2c: input.includeB2c,
    };
    const [count, tree, card, placements] = await Promise.all([
      this.count(filter),
      this.territories(),
      this.deps.placementsService.cardInForce(),
      this.deps.placementsService.listPlacements(),
    ]);
    const floor = card?.config.minAudienceFarms ?? 25;
    const shown = (n: number) => (n < floor ? null : n);
    const names = new Map(
      tree.flatMap((t) => t.mandals.map((m) => [m.mandalKey, m.name] as const)),
    );
    const bookable = count.reachable >= floor;
    this.deps.insightsService.countAudienceStep(!bookable);

    const fares =
      card === null || !bookable
        ? []
        : placements
            .filter((p) => p.status === 'ACTIVE' && p.code !== 'P7_MESSAGING')
            .map((p) => {
              const price = card.config.placements[p.code as keyof RateCardConfig['placements']];
              return {
                placementCode: p.code,
                fare: startingFare(card.config, price.baseFareRupees, count.reachable),
              };
            })
            .sort((a, b) => a.fare - b.fare);
    const cheapest = fares[0];

    const [suggestions, b2cLock] = await Promise.all([
      bookable ? [] : this.widen(filter, floor),
      input.productId === undefined
        ? null
        : this.deps.bookingsService.b2cLockOf(
            vendor.advertiserId,
            input.productId,
            input.variantId,
          ),
    ]);
    return {
      farms: shown(count.reachable),
      minimum: floor,
      fewerThanMinimum: !bookable,
      bookable,
      optedOut: shown(count.optedOut),
      mandals: count.byMandal.map((m) => ({
        mandalKey: m.mandalKey,
        name: names.get(m.mandalKey) ?? m.mandalKey.slice(m.mandalKey.indexOf(':') + 1),
        farms: shown(m.farms),
      })),
      startingFare:
        cheapest === undefined
          ? null
          : { placementCode: cheapest.placementCode, fare: rupees(BigInt(cheapest.fare) * 100n) },
      suggestions,
      b2c: { allowed: b2cLock === null, reason: b2cLock },
    };
  }

  /** Below the floor: what each one-step widening would reach (only counts ≥ floor are shown). */
  private async widen(filter: AudienceFilter, floor: number) {
    const options: { action: string; filter: AudienceFilter }[] = [];
    if (filter.ageBands.length > 0)
      options.push({ action: 'ALL_AGE_BANDS', filter: { ...filter, ageBands: [] } });
    if (filter.productionTypes.length > 0)
      options.push({ action: 'ALL_PRODUCTION_TYPES', filter: { ...filter, productionTypes: [] } });
    const territories = new Set([
      ...filter.territoryCodes,
      ...filter.mandalKeys.map((k) => k.slice(0, k.indexOf(':'))),
    ]);
    if (filter.mandalKeys.length > 0 && territories.size > 0)
      options.push({
        action: 'WHOLE_TERRITORIES',
        filter: { ...filter, territoryCodes: [...territories], mandalKeys: [], pinCodes: [] },
      });
    if (!filter.includeB2c)
      options.push({ action: 'INCLUDE_B2C', filter: { ...filter, includeB2c: true } });
    const counted = await Promise.all(
      options.map(async (o) => ({
        action: o.action,
        farms: (await this.count(o.filter)).reachable,
      })),
    );
    return counted
      .filter((c) => c.farms >= floor)
      .map((c) => ({ action: c.action, farms: c.farms }));
  }

  recent(vendor: VendorActor) {
    return this.deps.bookingsService.recentAudiences(vendor.advertiserId);
  }
}
