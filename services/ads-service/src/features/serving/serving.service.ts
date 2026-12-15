import { ConflictError, NotFoundError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type {
  AvailabilityChangedV1,
  EventEnvelope,
  FarmFactsV1,
  PriceChangedV1,
  ProductStatusChangedV1,
  QualityBatchRecalledV1,
  VariantDeactivatedV1,
} from '@farmx/infra/events';
import { adsKeys } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';

import type { BrandProduct, FarmTargeting } from '../../adapters/catalog-clients.js';
import { fromDateColumn, istDay, toDateColumn } from '../../adapters/clock.js';
import { type EventHandlerMap, emitAdsEvent } from '../../adapters/events.js';
import { licenceUntilFor } from '../advertisers/index.js';
import type { Actor } from '../audit/index.js';
import type { BookingRow } from '../bookings/index.js';
import type { Rendition } from '../creatives/index.js';
import type { PricedCode } from '../placements/index.js';
import type { ProductStateRow } from './serving.repository.js';
import { type PackState, causesOf, farmFor, inStockAt, shuffled } from './serving.rules.js';

type Deps = Pick<
  Cradle,
  | 'servingRepository'
  | 'bookingsService'
  | 'bookingsLifecycle'
  | 'creativesService'
  | 'placementsService'
  | 'advertisersService'
  | 'audiencesService'
  | 'auditService'
  | 'farmClient'
  | 'productClient'
  | 'serveTokens'
  | 'redis'
  | 'runInTransaction'
  | 'logger'
>;

/** One LIVE booking in the serving index of a placement (cached ~60 s, transitions drop it). */
interface IndexItem {
  bookingId: string;
  objective: string;
  productId: string | null;
  variantId: string | null;
  brandId: string | null;
  categoryId: string | null;
  seatMandals: string[];
  ageBands: string[];
  productionTypes: string[];
  includeB2c: boolean;
  destination: string | null;
  format: 'IMAGE' | 'VIDEO';
  media: Rendition;
}

interface ServeIndex {
  day: string;
  active: boolean;
  capacity: number;
  frequencyCap: number;
  items: IndexItem[];
}

export interface ServeQuery {
  placement: PricedCode;
  categoryId?: string;
  limit?: number;
}

export interface ServedAd {
  bookingId: string;
  placementCode: string;
  serveToken: string;
  sponsoredLabel: 'Sponsored';
  format: 'IMAGE' | 'VIDEO';
  media: {
    url: string;
    width: number;
    height: number;
    durationSeconds: number | null;
    poster: { url: string; width: number; height: number } | null;
  };
  chip: {
    productId: string;
    name: string;
    brandName: string;
    imageUrl: string | null;
    variant: { id: string; name: string; mrp: string; sellingPrice: string | null } | null;
  } | null;
  destination: {
    type: string | null;
    productId: string | null;
    variantId: string | null;
    brandId: string | null;
    categoryId: string | null;
  };
}

const INDEX_TTL_SECONDS = 60;
const TARGETING_TTL_SECONDS = 15 * 60;
const CHIP_TTL_SECONDS = 5 * 60;
/** Frequency counters outlive the IST day they count. */
export const FREQUENCY_TTL_SECONDS = 2 * 86_400;
const MAX_ADS = 10;
const SERVING = new Set(['SCHEDULED', 'LIVE', 'PAUSED']);

const packOf = (s: ProductStateRow | undefined): PackState | null => s ?? null;

/**
 * Serving (D-73): the farmer app's ads (`/v1/ads/serve`), the ads read model of packs (stock per
 * depot, sale state, recall) and the eight serving conditions that pause / resume a booking.
 * Targeting, chips and the index are Redis caches; Redis down → read through (no frequency cap
 * at serve time; event ingestion still caps in Postgres).
 */
export class ServingService {
  constructor(private readonly deps: Deps) {}

  // ── Serve ──

  async serve(userId: string, q: ServeQuery): Promise<ServedAd[]> {
    const [index, targeting] = await Promise.all([this.index(q.placement), this.targeting(userId)]);
    if (!index.active || !targeting.personalizedOffers || targeting.farms.length === 0) return [];
    const matched = index.items.flatMap((item) => {
      const farm = farmFor(item, targeting.ageBand, targeting.farms, q.categoryId);
      return farm === null ? [] : [{ item, farm }];
    });
    if (matched.length === 0) return [];
    const variantIds = [...new Set(matched.flatMap((m) => m.item.variantId ?? []))];
    const [chips, states] = await Promise.all([
      this.chips(matched.map((m) => m.item)),
      this.deps.servingRepository.states(variantIds),
    ]);
    const stateOf = new Map(states.map((s) => [s.variantId, s]));
    const eligible = matched.filter(({ item, farm }) => {
      if (item.productId === null) return true;
      const product = chips.get(item.productId);
      if (product === undefined) return false;
      if (farm.b2c && product.isPrescriptionRequired) return false;
      if (item.variantId === null) return true;
      const variant = product.variants.find((v) => v.id === item.variantId);
      const state = packOf(stateOf.get(item.variantId));
      if (variant === undefined || !variant.isActive || (farm.b2c && !variant.isB2cEligible))
        return false;
      if (state?.active === false || state?.recalled === true) return false;
      return inStockAt(
        state,
        [farm.primaryNodeId, farm.backupNodeId],
        variant.availability.inStock,
      );
    });
    const capped = await this.underCap(index, eligible);
    const limit = Math.min(q.limit ?? index.capacity, MAX_ADS);
    const iat = Math.floor(Date.now() / 1000);
    return shuffled(capped)
      .slice(0, limit)
      .map(({ item, farm }) => {
        const product = item.productId === null ? undefined : chips.get(item.productId);
        const variant = product?.variants.find((v) => v.id === item.variantId);
        return {
          bookingId: item.bookingId,
          placementCode: q.placement,
          serveToken: this.deps.serveTokens.sign({
            b: item.bookingId,
            f: farm.farmId,
            u: userId,
            p: q.placement,
            d: index.day,
            m: farm.mandalKey ?? '',
            t: farm.productionTypes[0] ?? 'UNKNOWN',
            pr: item.productId,
            va: item.variantId,
            iat,
          }),
          sponsoredLabel: 'Sponsored' as const,
          format: item.format,
          media: {
            url: item.media.url,
            width: item.media.width,
            height: item.media.height,
            durationSeconds: item.media.durationSeconds ?? null,
            poster:
              item.media.poster === undefined
                ? null
                : {
                    url: item.media.poster.url,
                    width: item.media.poster.width,
                    height: item.media.poster.height,
                  },
          },
          chip:
            product === undefined
              ? null
              : {
                  productId: product.id,
                  name: product.name,
                  brandName: product.brand.name,
                  imageUrl: product.imageUrl,
                  variant:
                    variant === undefined
                      ? null
                      : {
                          id: variant.id,
                          name: variant.name,
                          mrp: variant.mrp,
                          sellingPrice: variant.sellingPrice,
                        },
                },
          destination: {
            type: item.destination,
            productId: item.productId,
            variantId: item.variantId,
            brandId: item.brandId,
            categoryId: item.categoryId,
          },
        };
      });
  }

  /** Drops ads this farm already saw `frequencyCap` times today (Redis down → no cap here). */
  private async underCap<T extends { item: IndexItem; farm: { farmId: string } }>(
    index: ServeIndex,
    rows: T[],
  ): Promise<T[]> {
    if (rows.length === 0) return rows;
    try {
      const seen = await this.deps.redis.mget(
        rows.map((r) => adsKeys.frequency(index.day, r.item.bookingId, r.farm.farmId)),
      );
      return rows.filter((_, i) => Number(seen[i] ?? 0) < index.frequencyCap);
    } catch (err) {
      this.deps.logger.warn({ err }, 'ads frequency cap unavailable');
      return rows;
    }
  }

  private async cached<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
    try {
      const hit = await this.deps.redis.get(key);
      if (hit !== null) return JSON.parse(hit) as T;
    } catch (err) {
      this.deps.logger.warn({ err }, 'ads serving cache unavailable');
    }
    const value = await load();
    await this.deps.redis.set(key, JSON.stringify(value), 'EX', ttl).catch(() => undefined);
    return value;
  }

  private targeting(userId: string): Promise<FarmTargeting> {
    return this.cached(adsKeys.targeting(userId), TARGETING_TTL_SECONDS, () =>
      this.deps.farmClient.targeting(userId),
    );
  }

  /** LIVE bookings of a placement today with their image for that placement size. */
  private async index(code: PricedCode): Promise<ServeIndex> {
    const day = istDay();
    const cached = await this.cached(adsKeys.serveIndex(code), INDEX_TTL_SECONDS, () =>
      this.buildIndex(code, day),
    );
    return cached.day === day ? cached : this.buildIndex(code, day);
  }

  private async buildIndex(code: PricedCode, day: string): Promise<ServeIndex> {
    const [card, placements, rows] = await Promise.all([
      this.deps.placementsService.cardInForce(),
      this.deps.placementsService.listPlacements(),
      this.deps.bookingsService.liveOn(code, day),
    ]);
    const placement = placements.find((p) => p.code === code);
    const active =
      card !== null && placement?.status === 'ACTIVE' && !card.config.blackoutDays.includes(day);
    const media = new Map(
      (await this.deps.creativesService.media(rows.flatMap((r) => r.creativeId ?? []))).map((c) => [
        c.id,
        c,
      ]),
    );
    const items = rows.flatMap((r): IndexItem[] => {
      const creative = r.creativeId === null ? undefined : media.get(r.creativeId);
      const rendition = creative?.renditions[code];
      if (creative === undefined || rendition === undefined) return [];
      return [
        {
          bookingId: r.id,
          objective: r.objective,
          productId: r.productId,
          variantId: r.variantId,
          brandId: r.brandId,
          categoryId: r.categoryId,
          seatMandals: r.seatMandals,
          ageBands: r.ageBands,
          productionTypes: r.productionTypes,
          includeB2c: r.includeB2c,
          destination: r.destination,
          format: creative.format,
          media: rendition,
        },
      ];
    });
    return {
      day,
      active,
      capacity: card?.config.placements[code].capacity ?? 1,
      frequencyCap: card?.config.frequencyCap ?? 3,
      items,
    };
  }

  /** Product cards for the live chip (name, packs, today's price), cached 5 min per product. */
  private async chips(items: readonly IndexItem[]): Promise<Map<string, BrandProduct>> {
    const out = new Map<string, BrandProduct>();
    const ids = [...new Set(items.flatMap((i) => i.productId ?? []))];
    if (ids.length === 0) return out;
    try {
      const hits = await this.deps.redis.mget(ids.map((id) => adsKeys.chips(id)));
      hits.forEach((raw, i) => {
        if (raw !== null) out.set(ids[i] ?? '', JSON.parse(raw) as BrandProduct);
      });
    } catch (err) {
      this.deps.logger.warn({ err }, 'ads chip cache unavailable');
    }
    const missing = ids.filter((id) => !out.has(id));
    if (missing.length === 0) return out;
    const brandIds = [
      ...new Set(
        items.flatMap((i) =>
          i.productId !== null && missing.includes(i.productId) ? (i.brandId ?? []) : [],
        ),
      ),
    ];
    if (brandIds.length === 0) return out;
    const page = await this.deps.productClient.brandProducts(
      brandIds,
      { limit: Math.min(100, missing.length) },
      missing,
    );
    const pipe = this.deps.redis.pipeline();
    for (const p of page.items) {
      out.set(p.id, p);
      pipe.set(adsKeys.chips(p.id), JSON.stringify(p), 'EX', CHIP_TTL_SECONDS);
    }
    await pipe.exec().catch(() => undefined);
    return out;
  }

  // ── Serving conditions (rule 21) ──

  /**
   * Re-checks bookings inside the caller's transaction (an inbox event, a staff action, day-open)
   * and pauses / resumes them. `audience` / `serveNodeIds` come from day-open; otherwise the last
   * stored values are used. Returns the placements whose serving index changed.
   */
  async recheck(
    tx: Tx,
    ids: readonly string[],
    o: {
      actorId: string | null;
      correlationId: string;
      note?: string;
      admin?: boolean;
      fresh?: Map<string, { audienceFarms: number | null; serveNodeIds: string[] | null }>;
    },
  ): Promise<Set<string>> {
    const changed = new Set<string>();
    if (ids.length === 0) return changed;
    const [card, placements] = await Promise.all([
      this.deps.placementsService.cardInForce(),
      this.deps.placementsService.listPlacements(),
    ]);
    const today = istDay();
    for (const id of ids) {
      const b = await this.deps.bookingsService.lock(tx, id);
      if (b === null || !SERVING.has(b.status)) continue;
      const after = await this.evaluate(tx, b, { card, placements, today, ...o });
      if (after.status !== b.status || after.pauseCauses.join() !== b.pauseCauses.join())
        changed.add(b.placementCode ?? '');
    }
    return changed;
  }

  private async evaluate(
    tx: Tx,
    b: BookingRow,
    o: {
      card: Awaited<ReturnType<Deps['placementsService']['cardInForce']>>;
      placements: Awaited<ReturnType<Deps['placementsService']['listPlacements']>>;
      today: string;
      actorId: string | null;
      correlationId: string;
      note?: string;
      admin?: boolean;
      fresh?: Map<string, { audienceFarms: number | null; serveNodeIds: string[] | null }>;
    },
  ): Promise<BookingRow> {
    const fresh = o.fresh?.get(b.id);
    const stored = b.conditions as { audienceFarms?: number | null };
    const audienceFarms = fresh?.audienceFarms ?? stored.audienceFarms ?? null;
    const serveNodeIds = fresh?.serveNodeIds ?? b.serveNodeIds;
    const [states, advertiser, creatives] = await Promise.all([
      b.variantId === null ? [] : this.deps.servingRepository.states([b.variantId], tx),
      this.deps.advertisersService.get(b.advertiserId),
      this.deps.creativesService.media(b.creativeId === null ? [] : [b.creativeId], tx),
    ]);
    const creative = creatives[0];
    const code = b.placementCode as PricedCode | null;
    const placement = o.placements.find((p) => p.code === code);
    const { causes, conditions } = causesOf({
      current: b.pauseCauses,
      ...(o.admin === undefined ? {} : { admin: o.admin }),
      hasPack: b.variantId !== null,
      state: packOf(states[0]),
      serveNodeIds,
      // D-79: the licence that covers this booking's category (linked vendors).
      licenceValidUntil: licenceUntilFor(advertiser, b.categoryId),
      today: o.today,
      creativeOk:
        creative?.status === 'READY' &&
        creative.version === b.creativeVersion &&
        code !== null &&
        creative.renditions[code] !== undefined,
      placementOk:
        placement?.status === 'ACTIVE' && o.card?.config.blackoutDays.includes(o.today) !== true,
      audienceFarms,
      minAudienceFarms: o.card?.config.minAudienceFarms ?? 25,
    });
    return this.deps.bookingsLifecycle.setCauses(tx, b, causes, {
      data: {
        conditions: conditions as never,
        ...(fresh?.serveNodeIds == null ? {} : { serveNodeIds: fresh.serveNodeIds }),
      },
      actorId: o.actorId,
      correlationId: o.correlationId,
      ...(o.note === undefined ? {} : { note: o.note }),
    });
  }

  /** Drops the serving index of changed placements (after commit; the TTL is the net). */
  async dropIndex(codes: Iterable<string>): Promise<void> {
    const keys = [...codes].filter((c) => c !== '').map((c) => adsKeys.serveIndex(c));
    if (keys.length > 0) await this.deps.redis.del(...keys).catch(() => undefined);
  }

  /**
   * Day-open (00:05 IST): depots serving each booking's mandals, a fresh audience count, the
   * eight conditions, and SCHEDULED → LIVE from the first day when nothing stops it.
   */
  async dayOpen(day: string = istDay()): Promise<void> {
    await this.licenceReminders(day).catch((err: unknown) => {
      this.deps.logger.error({ err, day }, 'ad licence reminders failed');
    });
    const nodes = new Map<string, string[]>();
    for (const id of await this.deps.bookingsService.runningOn(day))
      try {
        const b = await this.deps.bookingsService.find(id);
        if (b === null) continue;
        const fresh = await this.freshFacts(b, nodes);
        const codes = await this.deps.runInTransaction(async (tx) => {
          const changed = await this.recheck(tx, [id], {
            actorId: null,
            correlationId: `day-open:${id}:${day}`,
            fresh: new Map([[id, fresh]]),
          });
          const row = await this.deps.bookingsService.lock(tx, id);
          if (
            row?.status === 'SCHEDULED' &&
            row.pauseCauses.length === 0 &&
            row.startDate !== null &&
            fromDateColumn(row.startDate) <= day
          ) {
            await this.deps.bookingsService.transition(tx, row, 'LIVE', {
              action: 'WENT_LIVE',
              actorId: null,
              correlationId: `day-open:${id}:${day}`,
              data: { liveAt: row.liveAt ?? new Date() },
            });
            changed.add(row.placementCode ?? '');
          }
          return changed;
        });
        await this.dropIndex(codes);
      } catch (err) {
        this.deps.logger.error({ err, bookingId: id, day }, 'ad day open failed');
      }
  }

  /**
   * Licence reminders to the vendor 90, 60 and 30 days ahead, and the day after expiry (the
   * LICENCE pause cause then stops its ads). A double run is deduped by the notification key.
   */
  private async licenceReminders(day: string): Promise<void> {
    const ahead = (n: number) =>
      fromDateColumn(new Date(toDateColumn(day).getTime() + n * 86_400_000));
    const marks = new Map([90, 60, 30, -1].map((n) => [ahead(n), n]));
    const due = await this.deps.advertisersService.licencesDue([...marks.keys()]);
    if (due.length === 0) return;
    await this.deps.runInTransaction(async (tx) => {
      for (const l of due) {
        const daysLeft = marks.get(l.expiresOn) ?? 0;
        await emitAdsEvent(
          tx,
          'ads.licence_expiring.v1',
          { advertiserId: l.advertiserId, licenceType: l.type, expiresOn: l.expiresOn, daysLeft },
          `licence:${l.advertiserId}:${l.type}:${l.expiresOn}:${String(daysLeft)}`,
        );
      }
    });
  }

  /** Audience recount + depots of the mandals; a failed call keeps the stored values. */
  private async freshFacts(
    b: BookingRow,
    nodes: Map<string, string[]>,
  ): Promise<{ audienceFarms: number | null; serveNodeIds: string[] | null }> {
    let audienceFarms: number | null = null;
    let serveNodeIds: string[] | null = null;
    try {
      audienceFarms = (
        await this.deps.audiencesService.count({
          territoryCodes: b.territoryCodes,
          mandalKeys: b.mandalKeys,
          pinCodes: b.pinCodes,
          ageBands: b.ageBands,
          productionTypes: b.productionTypes,
          includeB2c: b.includeB2c,
        })
      ).reachable;
    } catch (err) {
      this.deps.logger.warn({ err, bookingId: b.id }, 'ad audience recount failed');
    }
    try {
      const missing = b.seatMandals.filter((m) => !nodes.has(m));
      if (missing.length > 0)
        for (const r of await this.deps.farmClient.mandalNodes(missing))
          nodes.set(r.mandalKey, r.nodeIds);
      serveNodeIds = [...new Set(b.seatMandals.flatMap((m) => nodes.get(m) ?? []))].sort();
    } catch (err) {
      this.deps.logger.warn({ err, bookingId: b.id }, 'ad depot lookup failed');
    }
    return { audienceFarms, serveNodeIds };
  }

  // ── Staff pause / resume ──

  async pause(actor: Actor & { userId: string }, id: string, reason: string): Promise<BookingRow> {
    return this.staffStep(actor, id, reason, true);
  }

  async resume(actor: Actor & { userId: string }, id: string, reason: string): Promise<BookingRow> {
    return this.staffStep(actor, id, reason, false);
  }

  private async staffStep(
    actor: Actor & { userId: string },
    id: string,
    reason: string,
    pause: boolean,
  ): Promise<BookingRow> {
    const { row, codes } = await this.deps.runInTransaction(async (tx) => {
      const b = await this.deps.bookingsService.lock(tx, id);
      if (b === null) throw new NotFoundError('Booking');
      if (!SERVING.has(b.status))
        throw new ConflictError('This ad is not scheduled or running', {
          details: { reason: 'NOT_SERVING', status: b.status },
        });
      const admin = b.pauseCauses.includes('ADMIN');
      if (pause && admin)
        throw new ConflictError('Already paused by staff', {
          details: { reason: 'ALREADY_PAUSED' },
        });
      if (!pause && !admin)
        throw new ConflictError('Not paused by staff', {
          details: { reason: 'NOT_PAUSED_BY_STAFF' },
        });
      // Staff resuming a recalled pack confirm the recall is handled for ads.
      if (!pause && b.variantId !== null && b.pauseCauses.includes('RECALL'))
        await this.deps.servingRepository.setRecalled(tx, b.variantId, false);
      const changed = await this.recheck(tx, [id], {
        actorId: actor.userId,
        correlationId: actor.requestId ?? id,
        note: reason,
        admin: pause,
      });
      const after = await this.deps.bookingsService.lock(tx, id);
      await this.deps.auditService.record(tx, actor, {
        action: pause ? 'booking.paused' : 'booking.resumed',
        targetType: 'booking',
        targetId: id,
        before: { status: b.status, pauseCauses: b.pauseCauses },
        after: { status: after?.status, pauseCauses: after?.pauseCauses },
        reason,
      });
      return { row: after ?? b, codes: changed };
    });
    await this.dropIndex(codes);
    return row;
  }

  // ── Pack read model (inbox events) ──

  eventHandlers(): EventHandlerMap {
    const repo = this.deps.servingRepository;
    const recheckVariants = async (tx: Tx, variantIds: string[], event: EventEnvelope) => {
      const ids = await this.deps.bookingsService.servingOfVariant(variantIds);
      const codes = await this.recheck(tx, ids, {
        actorId: null,
        correlationId: event.correlationId,
      });
      await this.dropIndex(codes);
    };
    return {
      'inventory.availability_changed.v1': async (event, tx) => {
        const d = event.data as AvailabilityChangedV1;
        const nodeIds = (d.byNode ?? []).filter((n) => n.inStock).map((n) => n.nodeId);
        if (await repo.setStock(tx, d.variantId, nodeIds, d.inStock, d.sequence))
          await recheckVariants(tx, [d.variantId], event);
      },
      'product.published.v1': async (event, tx) => {
        const d = event.data as ProductStatusChangedV1;
        await repo.setActive(tx, d.variantIds, d.productId, true);
        await recheckVariants(tx, d.variantIds, event);
      },
      'product.suspended.v1': async (event, tx) => {
        const d = event.data as ProductStatusChangedV1;
        await repo.setActive(tx, d.variantIds, d.productId, false);
        await recheckVariants(tx, d.variantIds, event);
      },
      'product.variant_deactivated.v1': async (event, tx) => {
        const d = event.data as VariantDeactivatedV1;
        await repo.setActive(tx, [d.variantId], d.productId, false);
        await recheckVariants(tx, [d.variantId], event);
      },
      'quality.batch_recalled.v1': async (event, tx) => {
        const d = event.data as QualityBatchRecalledV1;
        await repo.setRecalled(tx, d.variantId, true);
        await recheckVariants(tx, [d.variantId], event);
      },
      'pricing.price_changed.v1': async (event, tx) => {
        const d = event.data as PriceChangedV1;
        const productId = (await repo.states([d.variantId], tx))[0]?.productId;
        if (productId != null) await this.deps.redis.del(adsKeys.chips(productId)).catch(() => 0);
      },
      'farm.facts_changed.v1': async (event) => {
        const d = event.data as FarmFactsV1;
        await this.deps.redis.del(adsKeys.targeting(d.ownerUserId)).catch(() => 0);
      },
    };
  }
}
