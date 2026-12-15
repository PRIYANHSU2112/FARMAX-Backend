import { AppError, ErrorCode, NotFoundError, ValidationError } from '@farmx/common/errors';
import { addBusinessMinutes } from '@farmx/common/time';
import type { AuthUser } from '@farmx/common/types';
import type { Cradle } from '@fastify/awilix';

import { emitCallEvent } from '../../adapters/events.js';
import { uuidv7 } from '../../adapters/uuid.js';
import { type ExpertView, toCard } from '../experts/index.js';
import type { CallSettings, Channel } from '../options/index.js';
import type { LeadRowDb } from './bookings.repository.js';
import { type ExpertDay, farmBand, hhmm, istDateOf, istDayStart, istMinute, leadScore, plusDays, poolSlots } from './bookings.rules.js';

type Deps = Pick<
  Cradle,
  | 'bookingsRepository'
  | 'expertsRepository'
  | 'optionsService'
  | 'productClient'
  | 'catalogClient'
  | 'farmClient'
  | 'orderClient'
  | 'runInTransaction'
  | 'gens'
  | 'jobsRuntime'
  | 'logger'
>;

export interface SlotQueryInput {
  productId: string;
  farmId: string;
  channel: Channel;
  language: string;
  date: string;
}

export interface HoldInput {
  productId: string;
  variantId?: string;
  farmId: string;
  channel: Channel;
  language: string;
  startAt: string;
  preferredExpertId?: string;
}

export interface ConfirmInput {
  holdId: string;
  intents: string[];
  question?: string | null;
  quantity: number;
  quantityUnit?: string | null;
  timeframe?: string | null;
  consents: { routing: boolean; shareWithBrand: boolean; recording: boolean };
}

const conflict = (reason: string, message: string, extra?: object) =>
  new AppError(ErrorCode.CONFLICT, message, 409, { details: { reason, ...extra } });

const DAY_MS = 86_400_000;

/** Working calendar of the 2-working-hour acknowledgement SLA (settings `businessHours`, IST). */
export const slaCalendar = (s: CallSettings, holidays: readonly string[] = []) => ({
  timezone: 'Asia/Kolkata',
  weekly: s.businessHours.days.map((weekday) => ({ weekday, startMinute: s.businessHours.startMinute, endMinute: s.businessHours.endMinute })),
  holidays: new Set(holidays),
});

/**
 * D-53 step 3 (the lead producer of D-79 P9): pooled slot grid, slot hold, confirm. No network call
 * inside a transaction: Phase A reads product / farm / pool / price, Phase B is a short DB-only
 * transaction with row locks; the exclusion constraint makes a double booking impossible.
 */
export class BookingsService {
  constructor(private readonly deps: Deps) {}

  /** Phase A: settings, product, the caller's ACTIVE farm, the eligible pool. */
  private async context(user: AuthUser, q: { productId: string; farmId: string; channel: Channel; language: string }) {
    const { optionsService, productClient, farmClient, catalogClient, expertsRepository } = this.deps;
    const [snap, product, farm] = await Promise.all([optionsService.snapshot(), productClient.card(q.productId), farmClient.ownedActive(q.farmId, user.id)]);
    const issues = [
      ...(snap.options.CHANNEL.some((o) => o.code === q.channel) ? [] : [{ path: 'channel', message: 'is not offered' }]),
      ...(snap.options.LANGUAGE.some((o) => o.code === q.language) ? [] : [{ path: 'language', message: 'is not offered' }]),
    ];
    const territoryCode = farm.location?.territoryCode ?? null;
    if (q.channel === 'FARM_VISIT' && territoryCode === null) issues.push({ path: 'farmId', message: 'farm visits need a farm with a territory (set the farm location first)' });
    if (issues.length > 0) throw new ValidationError(issues);
    const categoryPath = await catalogClient.pathIds(product.categoryId);
    const pool = await expertsRepository.pool({ brandId: product.brand.id, categoryPath, productionTypes: farm.productionTypes, channel: q.channel, language: q.language, territoryCode });
    return { settings: snap.settings, options: snap.options, product, farm, territoryCode, pool };
  }

  private horizon(settings: CallSettings, date: string) {
    const today = istDateOf(new Date());
    if (date < today || date > plusDays(today, settings.horizonDays))
      throw new ValidationError([{ path: 'date', message: `must be between ${today} and ${plusDays(today, settings.horizonDays)}` }]);
  }

  /** The pooled grid of one IST day (same eligibility and intervals as the hold). */
  private async grid(ctx: Awaited<ReturnType<BookingsService['context']>>, date: string, channel: Channel) {
    const ids = ctx.pool.map((e) => e.id);
    const dayStart = istDayStart(date);
    const dayEnd = new Date(dayStart.getTime() + DAY_MS);
    const wide = { from: new Date(dayStart.getTime() - 6 * 3_600_000), to: new Date(dayEnd.getTime() + 6 * 3_600_000) };
    const [holidays, schedules, busy, counts] = await Promise.all([
      this.deps.expertsRepository.holidays(date, date),
      this.deps.expertsRepository.schedules(ids, wide.from, wide.to),
      this.deps.bookingsRepository.busy(ids, wide.from, wide.to),
      this.deps.bookingsRepository.dayCounts(ids, dayStart, dayEnd),
    ]);
    const experts: ExpertDay[] = ctx.pool.map((e) => {
      const s = schedules.get(e.id);
      return {
        id: e.id,
        channels: e.channels,
        maxPerDay: e.maxPerDay,
        rules: s?.rules ?? [],
        breaks: s?.breaks ?? [],
        timeOffs: s?.timeOffs ?? [],
        busy: busy.filter((b) => b.expertId === e.id).map((b) => ({ start: b.blockedStartAt, end: b.blockedEndAt })),
        bookedThatDay: counts.get(e.id) ?? 0,
      };
    });
    const holiday = holidays.some((h) => h.territoryCode === null || h.territoryCode === ctx.territoryCode);
    return {
      dayStart,
      dayEnd,
      slots: poolSlots(experts, {
        date,
        channel,
        slotMinutes: ctx.settings.slotMinutes[channel],
        buffer: ctx.settings.bufferMinutes[channel],
        notBefore: new Date(Date.now() + ctx.settings.minNoticeMinutes * 60_000),
        holiday,
      }),
      counts,
    };
  }

  /** GET /calls/availability/slots: open slots of one day with how many reps are free. */
  async slots(user: AuthUser, q: SlotQueryInput) {
    const ctx = await this.context(user, q);
    this.horizon(ctx.settings, q.date);
    const { slots } = await this.grid(ctx, q.date, q.channel);
    return {
      date: q.date,
      channel: q.channel,
      slotMinutes: ctx.settings.slotMinutes[q.channel],
      slots: slots.map((s) => ({ startAt: s.startAt, endAt: s.endAt, time: hhmm(istMinute(s.startAt)), remaining: s.expertIds.length })),
    };
  }

  /** POST /calls/holds: holds the slot with the best free rep for `holdTtlSeconds`. */
  async hold(user: AuthUser, body: HoldInput) {
    const ctx = await this.context(user, body);
    const startAt = new Date(body.startAt);
    const date = istDateOf(startAt);
    this.horizon(ctx.settings, date);
    const { slots, counts, dayStart, dayEnd } = await this.grid(ctx, date, body.channel);
    const slot = slots.find((s) => s.startAt.getTime() === startAt.getTime());
    const alternatives = () =>
      slots
        .filter((s) => s.startAt.getTime() !== startAt.getTime())
        .sort((a, b) => Math.abs(a.startAt.getTime() - startAt.getTime()) - Math.abs(b.startAt.getTime() - startAt.getTime()))
        .slice(0, 3)
        .map((s) => ({ startAt: s.startAt, endAt: s.endAt }));
    if (slot === undefined) throw conflict('SLOT_UNAVAILABLE', 'This slot is no longer free; pick another', { alternatives: alternatives() });

    // Candidate order: preferred (if free), fewest bookings that day, then the pool order (priority, round-robin).
    const rank = new Map(ctx.pool.map((e, i) => [e.id, i]));
    const ordered = [...slot.expertIds].sort((a, b) => {
      if (a === body.preferredExpertId) return -1;
      if (b === body.preferredExpertId) return 1;
      return (counts.get(a) ?? 0) - (counts.get(b) ?? 0) || (rank.get(a) ?? 0) - (rank.get(b) ?? 0);
    });
    const buffer = ctx.settings.bufferMinutes[body.channel];
    const endAt = new Date(startAt.getTime() + ctx.settings.slotMinutes[body.channel] * 60_000);
    const blockedStart = new Date(startAt.getTime() - buffer.before * 60_000);
    const blockedEnd = new Date(endAt.getTime() + buffer.after * 60_000);
    const holdId = uuidv7();
    const expiresAt = new Date(Date.now() + ctx.settings.holdTtlSeconds * 1_000);
    const { bookingsRepository, expertsRepository } = this.deps;

    const attempt = () => this.deps.runInTransaction(async (tx) => {
      const freed = [
        ...(await bookingsRepository.expireStale(tx, user.id, ordered, blockedStart, blockedEnd)),
        ...(await bookingsRepository.releaseHolds(tx, user.id)),
      ];
      let skipped = false;
      for (const expertId of ordered) {
        const locked = await expertsRepository.lockFree(tx, expertId);
        skipped ||= locked.skipped;
        const e = locked.expert;
        if (e?.isActive !== true || !e.isBookable || !e.onDuty) continue;
        const booked = (await bookingsRepository.dayCounts([expertId], dayStart, dayEnd, tx)).get(expertId) ?? 0;
        if (booked >= e.maxPerDay) continue;
        if (await expertsRepository.timeOffOverlaps(tx, expertId, blockedStart, blockedEnd)) continue;
        const inserted = await bookingsRepository.insertHold(tx, {
          id: holdId,
          customerUserId: user.id,
          farmId: body.farmId,
          productId: body.productId,
          variantId: body.variantId ?? null,
          brandId: ctx.product.brand.id,
          categoryId: ctx.product.categoryId,
          expertId,
          channel: body.channel,
          language: body.language,
          territoryCode: ctx.territoryCode,
          startAt,
          endAt,
          bufferBefore: buffer.before,
          bufferAfter: buffer.after,
          holdExpiresAt: expiresAt,
        });
        if (!inserted) continue;
        await expertsRepository.touchAssigned(tx, expertId);
        return { expert: e, freed, skipped };
      }
      return { expert: null, freed, skipped };
    });
    // Lost only to concurrent holds on the same reps: try again (twice) before saying the slot is gone.
    let result = await attempt();
    for (let retry = 0; retry < 2 && result.expert === null && result.skipped; retry += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50 + Math.floor(Math.random() * 100)));
      result = await attempt();
    }
    await this.deps.gens.bumpDays(new Set([date, ...result.freed.map(istDateOf)])).catch(() => undefined);
    if (result.expert === null) throw conflict('SLOT_UNAVAILABLE', 'This slot was just taken; pick another', { alternatives: alternatives() });
    return { holdId, expiresAt, startAt, endAt, channel: body.channel, expert: toCard(result.expert) };
  }

  /** DELETE /calls/holds/:id (back / release). */
  async release(user: AuthUser, holdId: string) {
    const freed = await this.deps.runInTransaction((tx) => this.deps.bookingsRepository.releaseHolds(tx, user.id, holdId));
    if (freed.length === 0) throw new NotFoundError('Hold');
    await this.deps.gens.bumpDays(new Set(freed.map(istDateOf))).catch(() => undefined);
    return { released: true };
  }

  /**
   * POST /calls/bookings: confirms the hold. Lead score + tier (frozen), the three consents, the
   * acknowledgement deadline (2 working hours), outbox `call.booking_created.v1` and, for a vendor
   * rep, a "new lead" notice to that rep only. Confirming twice returns the booking.
   */
  async confirm(user: AuthUser, body: ConfirmInput) {
    const { bookingsRepository, expertsRepository, optionsService, farmClient, productClient, orderClient } = this.deps;
    const row = await bookingsRepository.own(user.id, body.holdId);
    if (row === null) throw new NotFoundError('Hold');
    if (row.status !== 'HELD') {
      if (row.code !== null) return this.view(row);
      throw conflict('HOLD_EXPIRED', 'This hold has expired; pick a slot again');
    }
    // Phase A
    const [snap, farm, product, expert] = await Promise.all([
      optionsService.snapshot(),
      farmClient.ownedActive(row.farmId, user.id),
      productClient.card(row.productId),
      expertsRepository.findById(row.expertId),
    ]);
    const intents = new Map(snap.options.INTENT.map((o) => [o.code, Number(o.meta?.scoreWeight ?? 0)]));
    const timeframes = new Map(snap.options.TIMEFRAME.map((o) => [o.code, Number(o.meta?.scoreWeight ?? 0)]));
    const issues = [
      ...body.intents.filter((c) => !intents.has(c)).map((c) => ({ path: 'intents', message: `unknown intent ${c}` })),
      ...(body.timeframe == null || timeframes.has(body.timeframe) ? [] : [{ path: 'timeframe', message: 'is not offered' }]),
    ];
    if (issues.length > 0) throw new ValidationError(issues);
    let unitPrice: string | null = null;
    let valueRupees: number | null = null;
    if (row.variantId !== null) {
      try {
        const q = await orderClient.quote(user.id, row.farmId, row.variantId, body.quantity);
        unitPrice = q.lines[0]?.unitPrice ?? null;
        valueRupees = Number(q.invoice.finalPayable);
      } catch (err) {
        this.deps.logger.warn({ err }, 'lead value quote unavailable; scored without it');
      }
    }
    const s = snap.settings;
    const scored = leadScore(
      {
        valueRupees,
        timeframeWeight: body.timeframe == null ? 0 : (timeframes.get(body.timeframe) ?? 0),
        intentWeights: body.intents.map((c) => intents.get(c) ?? 0),
        routingConsent: body.consents.routing,
      },
      s.leadScoring,
    );
    const holidays = (await expertsRepository.holidays(istDateOf(new Date()), plusDays(istDateOf(new Date()), 14))).filter((h) => h.territoryCode === null).map((h) => h.date);
    const now = new Date();
    const ackDueAt = addBusinessMinutes(now, s.ackSlaWorkingMinutes, slaCalendar(s, holidays));
    const vendorId = expert?.vendorId ?? null;

    // Phase B
    const confirmed = await this.deps.runInTransaction(async (tx) => {
      const locked = await bookingsRepository.lockOwn(tx, body.holdId, user.id);
      if (locked === null) throw new NotFoundError('Hold');
      if (locked.status !== 'HELD') {
        if (locked.code !== null) return { row: locked, fresh: false };
        throw conflict('HOLD_EXPIRED', 'This hold has expired; pick a slot again');
      }
      if (locked.holdExpiresAt === null || locked.holdExpiresAt <= now) throw conflict('HOLD_EXPIRED', 'This hold has expired; pick a slot again');
      const code = await bookingsRepository.nextCode(tx);
      const updated = await bookingsRepository.update(tx, locked.id, {
        status: 'CONFIRMED',
        code,
        intents: body.intents,
        question: body.question ?? null,
        quantity: body.quantity,
        quantityUnit: body.quantityUnit ?? null,
        timeframe: body.timeframe ?? null,
        unitPrice,
        quotedAt: unitPrice === null ? null : now,
        productSnapshot: { name: product.name, brand: product.brand.name, brandId: product.brand.id, categoryId: product.categoryId, imageUrl: product.imageUrl, rx: product.isPrescriptionRequired },
        // No names or contact: vendors see a size band and the territory only.
        farmSnapshot: { farmCode: farm.farmCode, category: farm.category, productionTypes: farm.productionTypes, totalBirdCapacity: farm.totalBirdCapacity, territoryCode: farm.location?.territoryCode ?? null, district: farm.location?.districtName ?? null },
        leadScore: scored.score,
        leadTier: scored.tier,
        leadScoreParts: scored.parts,
        holdExpiresAt: null,
        ackDueAt,
        reminderAt: new Date(locked.startAt.getTime() - s.reminderOffsetMinutes * 60_000),
        vendorId,
      });
      await bookingsRepository.addConsents(tx, locked.id, s.consentPolicyVersion, user.id, [
        { type: 'ROUTING', granted: body.consents.routing },
        { type: 'SHARE_WITH_BRAND', granted: body.consents.shareWithBrand },
        { type: 'RECORDING', granted: body.consents.recording },
      ]);
      await bookingsRepository.addEvent(tx, { bookingId: locked.id, fromStatus: 'HELD', toStatus: 'CONFIRMED', actorType: 'CUSTOMER', actorId: user.id });
      await emitCallEvent(tx, 'call.booking_created.v1', { bookingId: locked.id, userId: user.id, productId: locked.productId, createdAt: now.toISOString() }, locked.id);
      if (vendorId !== null && expert !== null)
        await emitCallEvent(
          tx,
          'vendor.notice.v1',
          {
            vendorId,
            kind: 'lead',
            permission: 'vendor_leads.view',
            ref: locked.id,
            key: `lead:${locked.id}:new`,
            vars: {
              title: `New lead ${code}: ${product.name}`.slice(0, 160),
              body: `${farmBand(farm.totalBirdCapacity)} · ${body.quantity} ${body.quantityUnit ?? 'units'} · call at ${hhmm(istMinute(locked.startAt))} on ${istDateOf(locked.startAt)}. Acknowledge within 2 working hours.`,
              link: `/leads?lead=${locked.id}`,
              high: scored.tier === 'SQL' ? 1 : 0,
            },
            userIds: [expert.userId],
          },
          locked.id,
        );
      return { row: updated, fresh: true };
    });
    if (confirmed.fresh) {
      await this.deps.jobsRuntime.schedule({ name: 'lead-sla', data: { bookingId: confirmed.row.id } }, ackDueAt, confirmed.row.id);
      await this.deps.gens.bumpDays([istDateOf(confirmed.row.startAt)]).catch(() => undefined);
    }
    return this.view(confirmed.row, expert);
  }

  async mine(user: AuthUser, page: { cursor?: string; limit: number }) {
    const rows = await this.deps.bookingsRepository.mine(user.id, page);
    const more = rows.length > page.limit;
    const items = more ? rows.slice(0, page.limit) : rows;
    const experts = new Map((await this.deps.expertsRepository.findManyByIds([...new Set(items.map((r) => r.expertId))])).map((e) => [e.id, e]));
    return { items: items.map((r) => this.view(r, experts.get(r.expertId) ?? null)), nextCursor: more ? (items.at(-1)?.id ?? null) : null };
  }

  async one(user: AuthUser, id: string) {
    const row = await this.deps.bookingsRepository.own(user.id, id);
    if (row === null) throw new NotFoundError('Booking');
    const [expert, events] = await Promise.all([this.deps.expertsRepository.findById(row.expertId), this.deps.bookingsRepository.events(row.id)]);
    return { ...this.view(row, expert), journey: events.map((e) => ({ at: e.createdAt, status: e.toStatus, kind: e.kind, by: e.actorType })) };
  }

  /** Customer view of a booking (the expert card, never their user id or vendor). */
  private view(r: LeadRowDb, expert?: ExpertView | null) {
    const product = (r.productSnapshot ?? null) as { name?: string } | null;
    return {
      bookingId: r.id,
      code: r.code,
      status: r.status,
      channel: r.channel,
      language: r.language,
      startAt: r.startAt,
      endAt: r.endAt,
      product: { id: r.productId, name: product?.name ?? null },
      quantity: r.quantity,
      quantityUnit: r.quantityUnit,
      ackDueAt: r.ackDueAt,
      acknowledgedAt: r.acknowledgedAt,
      expert: expert === undefined || expert === null ? null : toCard(expert),
    };
  }
}
