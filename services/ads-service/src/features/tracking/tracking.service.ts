import type { Tx } from '@farmx/database';
import {
  ADS_EVENTS,
  type CallBookingCreatedV1,
  type EventEnvelope,
  type OrderConfirmedV1,
  type OrderStockReleaseV1,
  type UserDeletedV1,
} from '@farmx/infra/events';
import { adsKeys } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';

import { istDay } from '../../adapters/clock.js';
import { emitAdsEvent, type EventHandlerMap } from '../../adapters/events.js';
import { toPaise } from '../../adapters/money.js';
import { FREQUENCY_TTL_SECONDS } from '../serving/index.js';
import type { AdEventType, IngestRow, ReportKey, ReportScope } from './tracking.repository.js';

type Deps = Pick<
  Cradle,
  | 'trackingRepository'
  | 'serveTokens'
  | 'placementsService'
  | 'orderClient'
  | 'jobsRuntime'
  | 'runInTransaction'
  | 'redis'
  | 'logger'
>;

export interface AdEventInput {
  eventId: string;
  serveToken: string;
  type: AdEventType;
  /** When it happened on the phone (ISO). */
  at: string;
}

export interface IngestResult {
  accepted: number;
  duplicates: number;
  rejected: { eventId: string; reason: 'BAD_TOKEN' | 'NOT_YOURS' | 'TOO_OLD' | 'IN_FUTURE' }[];
}

const DAY_MS = 86_400_000;
/** The app may replay queued events this late (offline). */
const REPLAY_MS = 7 * DAY_MS;
const CLOCK_SKEW_MS = 5 * 60_000;
const EVENT_DEDUPE_SECONDS = 8 * 86_400;
/** Last tap within 7 days before the order (BL-23); a sales-call lead within 30 days wins. */
const CLICK_WINDOW_MS = 7 * DAY_MS;
const LEAD_WINDOW_MS = 30 * DAY_MS;
const EVENTS_KEEP_MS = 30 * DAY_MS;
const REACH_KEEP_DAYS = 180;
const CLOSED_ORDER = new Set(['CANCELLED', 'REJECTED', 'FAILED']);

/**
 * Tracking (D-73): app ad events → per-farm day rows (frequency-capped) and farm-free delivery
 * cells; order lines attributed to the last ad tap (7 days) unless a sales-call lead (30 days)
 * came first, reversed on cancellation; DPDP forget and retention.
 */
export class TrackingService {
  constructor(private readonly deps: Deps) {}

  async ingest(userId: string, events: readonly AdEventInput[]): Promise<IngestResult> {
    const now = Date.now();
    const rejected: IngestResult['rejected'] = [];
    const rows: IngestRow[] = [];
    const seen = new Set<string>();
    for (const e of events) {
      if (seen.has(e.eventId)) continue;
      seen.add(e.eventId);
      const claims = this.deps.serveTokens.verify(e.serveToken, now);
      const at = new Date(e.at);
      if (claims === null) rejected.push({ eventId: e.eventId, reason: 'BAD_TOKEN' });
      else if (claims.u !== userId) rejected.push({ eventId: e.eventId, reason: 'NOT_YOURS' });
      else if (at.getTime() > now + CLOCK_SKEW_MS)
        rejected.push({ eventId: e.eventId, reason: 'IN_FUTURE' });
      else if (at.getTime() < now - REPLAY_MS || at.getTime() < claims.iat * 1000 - CLOCK_SKEW_MS)
        rejected.push({ eventId: e.eventId, reason: 'TOO_OLD' });
      else
        rows.push({
          id: e.eventId,
          bookingId: claims.b,
          farmId: claims.f,
          userId,
          productId: claims.pr,
          variantId: claims.va,
          type: e.type,
          at,
          day: claims.d,
          mandalKey: claims.m,
          productionType: claims.t,
        });
    }
    const fresh = await this.firstSeen(rows);
    const card = await this.deps.placementsService.cardInForce();
    const accepted = await this.deps.trackingRepository.ingest(
      fresh,
      card?.config.frequencyCap ?? 3,
    );
    await this.countViews(fresh.filter((r) => r.type === 'IMPRESSION'));
    return { accepted, duplicates: events.length - rejected.length - accepted, rejected };
  }

  /** Redis SET NX per event id (8 days); Redis down → all go on (the DB key dedupes). */
  private async firstSeen(rows: IngestRow[]): Promise<IngestRow[]> {
    if (rows.length === 0) return rows;
    try {
      const pipe = this.deps.redis.pipeline();
      for (const r of rows) pipe.set(adsKeys.event(r.id), '1', 'EX', EVENT_DEDUPE_SECONDS, 'NX');
      const res = (await pipe.exec()) ?? [];
      return rows.filter((_, i) => res[i]?.[1] === 'OK' || res[i]?.[0] != null);
    } catch (err) {
      this.deps.logger.warn({ err }, 'ads event dedupe unavailable');
      return rows;
    }
  }

  /** Serve-time frequency counters (the DB cap is the guarantee). */
  private async countViews(rows: IngestRow[]): Promise<void> {
    if (rows.length === 0) return;
    const pipe = this.deps.redis.pipeline();
    for (const r of rows) {
      const key = adsKeys.frequency(r.day, r.bookingId, r.farmId);
      pipe.incr(key).expire(key, FREQUENCY_TTL_SECONDS);
    }
    await pipe.exec().catch(() => undefined);
  }

  // ── Results (bookings settle / day close) ──

  rollup(...args: Parameters<Deps['trackingRepository']['rollup']>) {
    return this.deps.trackingRepository.rollup(...args);
  }

  totals(...args: Parameters<Deps['trackingRepository']['totals']>) {
    return this.deps.trackingRepository.totals(...args);
  }

  // ── Reports (vendor performance, admin results / insights) ──

  /** Views, taps and farms; days past the farm-row window (180 days) come from the cells. */
  delivery(scope: ReportScope, by: ReportKey, farms = true) {
    const cutoff = istDay(new Date(Date.now() - REACH_KEEP_DAYS * DAY_MS));
    return this.deps.trackingRepository.delivery(scope, by, cutoff, farms);
  }

  outcomes(scope: ReportScope, by: ReportKey) {
    return this.deps.trackingRepository.outcomes(scope, by);
  }

  adOrders(from: Date, to: Date) {
    return this.deps.trackingRepository.adOrders(from, to);
  }

  // ── Attribution (BL-23, FR-LEAD-07) ──

  /** A confirmed order's lines → AD (last tap ≤ 7 days) or LEAD (call ≤ 30 days). Idempotent. */
  async attributeOrder(orderId: string): Promise<void> {
    const repo = this.deps.trackingRepository;
    const order = await this.deps.orderClient.order(orderId);
    if (CLOSED_ORDER.has(order.status)) return;
    const orderedAt = new Date(order.createdAt);
    const clickFrom = new Date(orderedAt.getTime() - CLICK_WINDOW_MS);
    const leadFrom = new Date(orderedAt.getTime() - LEAD_WINDOW_MS);
    const rows: Parameters<Deps['trackingRepository']['attribute']>[1] = [];
    for (const line of order.lines) {
      const click = await repo.lastClick(
        order.userId,
        { variantId: line.variantId },
        clickFrom,
        orderedAt,
      );
      const productId = click?.productId ?? (await repo.productOf(line.variantId));
      const lead = await repo.lastLead(order.userId, productId, leadFrom, orderedAt);
      if (lead === null && click === null) continue;
      rows.push({
        orderId: order.id,
        orderNo: order.orderNo,
        variantId: line.variantId,
        userId: order.userId,
        kind: lead === null ? ('AD' as const) : ('LEAD' as const),
        bookingId: lead === null ? (click?.bookingId ?? null) : lead.bookingId,
        leadId: lead?.id ?? null,
        quantity: line.qty,
        amountPaise: toPaise(line.lineTotal),
        clickedAt: lead === null ? (click?.at ?? null) : null,
        mandalKey: (lead ?? click)?.mandalKey ?? null,
        productionType: (lead ?? click)?.productionType ?? null,
        orderedAt,
      });
    }
    if (rows.length === 0) return;
    await this.deps.runInTransaction(async (tx) => {
      await repo.lockOrder(tx, order.id);
      // A repeat run adds nothing: its snapshot already went out with the first.
      if ((await repo.attribute(tx, rows)) > 0) await this.publishAttribution(tx, order.id, order.id);
    });
  }

  /** D-76 #2: order-service splits GMV by channel from this snapshot (newest wins there). */
  private async publishAttribution(tx: Tx, orderId: string, correlationId: string): Promise<void> {
    const lines = await this.deps.trackingRepository.snapshot(tx, orderId);
    if (lines.length === 0) return;
    await emitAdsEvent(tx, ADS_EVENTS.attributionChanged, { orderId, lines }, correlationId);
  }

  /** Launch backfill: every attributed order's snapshot once (pages of 200, one transaction each). */
  async republishAttributions(): Promise<number> {
    const repo = this.deps.trackingRepository;
    let after: string | null = null;
    let total = 0;
    for (;;) {
      const ids = await repo.attributedOrders(after, 200);
      if (ids.length === 0) return total;
      await this.deps.runInTransaction(async (tx) => {
        for (const id of ids) {
          await repo.lockOrder(tx, id);
          await this.publishAttribution(tx, id, id);
        }
      });
      total += ids.length;
      after = ids[ids.length - 1] ?? null;
    }
  }

  /** Daily (02:30 IST): raw events after 30 days, farm rows after 180 (cells kept). */
  async retention(): Promise<void> {
    const repo = this.deps.trackingRepository;
    const events = await repo.purgeEvents(new Date(Date.now() - EVENTS_KEEP_MS));
    const cutoff = istDay(new Date(Date.now() - REACH_KEEP_DAYS * DAY_MS));
    const reach = await repo.purgeReach(cutoff);
    this.deps.logger.info({ events, reach, cutoff }, 'ads retention done');
  }

  eventHandlers(): EventHandlerMap {
    const repo = this.deps.trackingRepository;
    const reverse = async (event: EventEnvelope, tx: Parameters<typeof repo.reverse>[0]) => {
      const d = event.data as OrderStockReleaseV1;
      await repo.lockOrder(tx, d.orderId);
      await repo.reverse(tx, d.orderId, d.scope === 'FULL' ? null : d.lines);
      await this.publishAttribution(tx, d.orderId, event.correlationId);
    };
    return {
      // The order is read over HTTP, so never inside the inbox transaction: a job does it.
      'order.confirmed.v1': async (event) => {
        const d = event.data as OrderConfirmedV1;
        await this.deps.jobsRuntime.schedule(
          { name: 'attribute-order', data: { orderId: d.orderId } },
          new Date(),
          d.orderId,
        );
      },
      'order.cancelled.v1': reverse,
      'order.rejected.v1': reverse,
      'call.booking_created.v1': async (event, tx) => {
        const d = event.data as CallBookingCreatedV1;
        const at = new Date(d.createdAt);
        const click = await repo.lastClick(
          d.userId,
          d.productId === null ? null : { productId: d.productId },
          new Date(at.getTime() - CLICK_WINDOW_MS),
          at,
        );
        await repo.addLead(tx, {
          id: d.bookingId,
          userId: d.userId,
          productId: d.productId,
          bookingId: click?.bookingId ?? null,
          mandalKey: click?.mandalKey ?? null,
          productionType: click?.productionType ?? null,
          createdAt: at,
        });
      },
      'user.deleted.v1': async (event, tx) => {
        const d = event.data as UserDeletedV1;
        await repo.forgetUser(tx, d.userId);
        await this.deps.redis.del(adsKeys.targeting(d.userId)).catch(() => 0);
      },
    };
  }
}
