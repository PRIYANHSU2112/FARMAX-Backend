import {
  AppError,
  ConflictError,
  ErrorCode,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { emitCallEvent } from '../../adapters/events.js';
import { textPdf } from '../../adapters/pdf.js';
import { uuidv7 } from '../../adapters/uuid.js';
import type { VendorCaller } from '../../middleware/guards.js';
import type { Actor } from '../audit/index.js';
import type { ExpertView } from '../experts/index.js';
import type { Channel } from '../options/index.js';
import type { LeadFilter, LeadRowDb } from './bookings.repository.js';
import {
  DISPOSITIONS,
  type Disposition,
  OPEN_LEAD,
  afterDisposition,
  atIst,
  csvCell,
  decodeLeadCursor,
  encodeLeadCursor,
  farmBand,
  hhmm,
  istDateOf,
  istDayStart,
  istMinute,
  istWeekday,
  leadStatusOf,
  minuteOf,
  plusDays,
  waLink,
} from './bookings.rules.js';

type Deps = Pick<
  Cradle,
  | 'bookingsRepository'
  | 'expertsRepository'
  | 'optionsService'
  | 'authDirectory'
  | 'vendorSupplyClient'
  | 'vendorDirectory'
  | 'productClient'
  | 'orderClient'
  | 'addressClient'
  | 'runInTransaction'
  | 'auditService'
  | 'gens'
  | 'logger'
>;

/** Portal call types ⇄ booking channels. */
const CALL_TYPE: Record<string, string> = {
  PHONE: 'VOICE',
  VIDEO: 'VIDEO',
  FARM_VISIT: 'FARM_VISIT',
};
const CHANNEL_OF: Record<string, Channel> = {
  VOICE: 'PHONE',
  VIDEO: 'VIDEO',
  FARM_VISIT: 'FARM_VISIT',
};

const DISPOSITION_LABEL: Record<Disposition, string> = {
  CONVERTED: 'Converted',
  FOLLOW_UP_BOOKED: 'Follow-up booked',
  NEEDS_SAMPLE: 'Needs a sample',
  NEEDS_VET: 'Needs a vet',
  PRICE_OBJECTION: 'Price objection',
  NOT_REACHABLE: 'Not reachable',
  NOT_A_FIT: 'Not a fit',
};

const EVENT_TITLE: Record<string, string> = {
  HELD: 'Slot held',
  CONFIRMED: 'Booked by the farmer',
  ACKNOWLEDGED: 'Acknowledged',
  IN_PROGRESS: 'Call started',
  COMPLETED: 'Call closed',
  NO_SHOW: 'Farmer not reachable (attempts used up)',
  CLOSED: 'Closed',
  CANCELLED: 'Cancelled',
  REASSIGNED: 'Assigned to another rep',
  REROUTED_LEAVE: 'Rerouted to the back-up rep (leave)',
  NEEDS_ATTENTION: 'Needs FarmX attention (no rep free)',
  CALL_STARTED: 'Call started (number shown to the rep)',
  WHATSAPP: 'WhatsApp opened',
  DISPOSITION: 'Disposition logged',
  ASSISTED_ORDER: 'Assisted order prepared',
  ORDER_OTP: 'Order code sent to the farmer',
  CONVERTED: 'Order placed by the farmer',
  SLA_BREACHED: 'Missed the 2-working-hour SLA',
  DISPUTE_RAISED: 'Dispute raised',
  DISPUTE_ACCEPTED: 'Dispute accepted by FarmX',
  DISPUTE_REJECTED: 'Dispute rejected by FarmX',
};
const BY: Record<string, string | null> = {
  CUSTOMER: 'Farmer',
  EXPERT: 'Vendor',
  ADMIN: 'FarmX',
  SYSTEM: null,
};

const conflict = (reason: string, message: string, extra?: object) =>
  new AppError(ErrorCode.CONFLICT, message, 409, { details: { reason, ...extra } });
const actorOf = (vc: { userId: string; ip: string; requestId: string }): Actor => ({
  userId: vc.userId,
  ip: vc.ip,
  requestId: vc.requestId,
});
const money = (v: unknown): string =>
  v === null || v === undefined ? '0.00' : Number(v).toFixed(2);
const MAX_OTP_SENDS = 5;
/** An OTP-confirmed order is placed within this window, else the farmer confirms again. */
const CONFIRM_WINDOW_MS = 15 * 60_000;

interface Staff {
  userId: string;
  ip: string;
  requestId: string;
}

/**
 * D-79 P9 vendor lead desk (call-service): leads = confirmed bookings of the vendor's reps.
 * Manual fallbacks (no telephony / WhatsApp provider): the farmer's number is shown to the ASSIGNED
 * rep only after acknowledgement and with share consent (every reveal audited); WhatsApp is a
 * logged `wa.me` link; assisted orders are confirmed by the farmer's own OTP. FarmX staff decide
 * disputes by hand.
 */
export class LeadsService {
  constructor(private readonly deps: Deps) {}

  // ── who may act ──

  /** The caller's own rep profile at THIS vendor (field app / own leads); null when none. */
  private async myRep(vc: VendorCaller): Promise<ExpertView | null> {
    const me = await this.deps.expertsRepository.byUser(vc.userId);
    return me !== null && me.vendorId === vc.vendorId ? me : null;
  }

  /** Field executives (no manage key) see only their own leads. */
  private async scopeOf(vc: VendorCaller): Promise<string | undefined> {
    if (vc.has('vendor_leads.manage') || !vc.has('vendor_leads.field')) return undefined;
    return (await this.myRep(vc))?.id ?? '00000000-0000-0000-0000-000000000000';
  }

  /** Lead writes: a vendor lead manager, or the field rep the lead is assigned to. */
  private async mustWork(vc: VendorCaller, expertId: string): Promise<void> {
    if (vc.has('vendor_leads.manage')) return;
    if (vc.has('vendor_leads.field') && (await this.myRep(vc))?.id === expertId) return;
    throw new ForbiddenError('Only the assigned rep or a vendor lead manager can do this');
  }

  private async mustRep(vc: VendorCaller): Promise<ExpertView> {
    const me = await this.myRep(vc);
    if (me === null)
      throw new ForbiddenError('No active rep profile for you at this vendor', {
        details: { reason: 'NO_REP_PROFILE' },
      });
    return me;
  }

  private async vendorRep(vendorId: string, repId: string): Promise<ExpertView> {
    const rep = await this.deps.expertsRepository.findById(repId);
    if (rep?.vendorId !== vendorId) throw new NotFoundError('Rep');
    return rep;
  }

  // ── #117 – #119 reps ──

  /** #117 week grid per rep: 30-minute cells BOOKED / VISIT / BLOCKED / OPEN inside the weekly windows. */
  async week(vc: VendorCaller, q: { weekStart: string; repId?: string }) {
    const own = await this.scopeOf(vc);
    const all = await this.deps.expertsRepository.vendorReps(vc.vendorId);
    const reps = all.filter(
      (r) => (q.repId === undefined || r.id === q.repId) && (own === undefined || r.id === own),
    );
    const from = istDayStart(q.weekStart);
    const to = new Date(from.getTime() + 7 * 86_400_000);
    const ids = reps.map((r) => r.id);
    const [schedules, bookings, holidays] = await Promise.all([
      this.deps.expertsRepository.schedules(ids, from, to),
      this.deps.bookingsRepository.weekBookings(ids, from, to),
      this.deps.expertsRepository.holidays(q.weekStart, plusDays(q.weekStart, 6)),
    ]);
    const names = new Map(all.map((r) => [r.id, r.displayName]));
    const STEP = 30;
    return {
      weekStart: q.weekStart,
      reps: reps.map((r) => {
        const s = schedules.get(r.id) ?? { rules: [], breaks: [], timeOffs: [] };
        const mine = bookings.filter((b) => b.expertId === r.id);
        const slots: {
          slotId: string;
          date: string;
          start: string;
          end: string;
          state: 'BOOKED' | 'OPEN' | 'VISIT' | 'BLOCKED';
          label: string | null;
        }[] = [];
        for (let d = 0; d < 7; d += 1) {
          const date = plusDays(q.weekStart, d);
          const weekday = istWeekday(date);
          const holiday = holidays.find((h) => h.date === date && h.territoryCode === null);
          for (const rule of s.rules.filter(
            (x) =>
              x.weekday === weekday &&
              (x.validFrom === null || date >= x.validFrom) &&
              (x.validTo === null || date <= x.validTo),
          ))
            for (let m = rule.startMinute; m + STEP <= rule.endMinute; m += STEP) {
              const start = atIst(date, m).getTime();
              const end = start + STEP * 60_000;
              const booking = mine.find(
                (b) => b.startAt.getTime() < end && b.endAt.getTime() > start,
              );
              const off = s.timeOffs.find(
                (t) => t.startAt.getTime() < end && t.endAt.getTime() > start,
              );
              const pause = s.breaks.find(
                (b) =>
                  (b.weekday === null || b.weekday === weekday) &&
                  b.startMinute < m + STEP &&
                  b.endMinute > m,
              );
              const cell = booking
                ? {
                    state:
                      booking.channel === 'FARM_VISIT' ? ('VISIT' as const) : ('BOOKED' as const),
                    label: booking.code,
                  }
                : holiday !== undefined
                  ? { state: 'BLOCKED' as const, label: holiday.name }
                  : off !== undefined
                    ? { state: 'BLOCKED' as const, label: off.reason ?? 'Leave' }
                    : pause !== undefined
                      ? { state: 'BLOCKED' as const, label: 'Break' }
                      : { state: 'OPEN' as const, label: null };
              slots.push({
                slotId: `${r.id}:${date}:${hhmm(m)}`,
                date,
                start: hhmm(m),
                end: hhmm(m + STEP),
                ...cell,
              });
            }
        }
        return {
          repId: r.id,
          name: r.displayName,
          active: r.isActive && r.isBookable,
          onDuty: r.onDuty,
          dailyCap: r.maxPerDay,
          callTypes: r.channels.map((c) => CALL_TYPE[c] ?? c),
          pinCodes: r.pinCodes,
          backupRepId: r.backupExpertId,
          backupRep: r.backupExpertId === null ? null : (names.get(r.backupExpertId) ?? null),
          windows: s.rules.map((x) => ({
            weekday: x.weekday,
            start: hhmm(x.startMinute),
            end: hhmm(x.endMinute),
          })),
          slots,
        };
      }),
    };
  }

  /** #118 weekly windows, call types, pin codes, daily cap (and back-up rep) of one rep. Audited. */
  async setAvailability(
    vc: VendorCaller,
    repId: string,
    body: {
      windows: { weekday: number; start: string; end: string }[];
      callTypes: string[];
      pinCodes: string[];
      dailyCap: number;
      backupRepId?: string | null;
      reason?: string;
    },
  ) {
    const rep = await this.vendorRep(vc.vendorId, repId);
    const rules = body.windows.map((w) => ({
      weekday: w.weekday,
      startMinute: minuteOf(w.start),
      endMinute: minuteOf(w.end),
    }));
    const issues: { path: string; message: string }[] = [];
    rules.forEach((r, i) => {
      if (r.endMinute <= r.startMinute)
        issues.push({ path: `windows.${String(i)}.end`, message: 'must be after start' });
      if (
        rules.some(
          (o, j) =>
            j < i &&
            o.weekday === r.weekday &&
            o.startMinute < r.endMinute &&
            r.startMinute < o.endMinute,
        )
      )
        issues.push({
          path: `windows.${String(i)}`,
          message: 'overlaps another window of that day',
        });
    });
    const channels = [
      ...new Set(
        body.callTypes.map((t) => CHANNEL_OF[t]).filter((c): c is Channel => c !== undefined),
      ),
    ];
    if (channels.includes('FARM_VISIT') && rep.territoryCodes.length === 0)
      issues.push({
        path: 'callTypes',
        message: 'farm visits need the territories the rep covers (FarmX sets them)',
      });
    if (body.backupRepId !== undefined && body.backupRepId !== null) {
      const backup = await this.deps.expertsRepository.findById(body.backupRepId);
      if (backup?.vendorId !== vc.vendorId || backup.id === rep.id || !backup.isActive)
        issues.push({ path: 'backupRepId', message: 'must be another active rep of yours' });
    }
    if (issues.length > 0) throw new ValidationError(issues);
    const saved = await this.deps.runInTransaction(async (tx) => {
      if ((await this.deps.expertsRepository.lock(tx, rep.id)) === null)
        throw new NotFoundError('Rep');
      const after = await this.deps.expertsRepository.setVendorAvailability(tx, rep.id, {
        rules,
        channels,
        pinCodes: [...new Set(body.pinCodes)],
        maxPerDay: body.dailyCap,
        ...(body.backupRepId === undefined ? {} : { backupExpertId: body.backupRepId }),
      });
      await this.deps.auditService.record(tx, actorOf(vc), {
        action: 'rep.availability_set',
        targetType: 'expert',
        targetId: rep.id,
        before: {
          channels: rep.channels,
          maxPerDay: rep.maxPerDay,
          pinCodes: rep.pinCodes,
          backupExpertId: rep.backupExpertId,
        },
        after: {
          windows: rules,
          channels,
          maxPerDay: body.dailyCap,
          pinCodes: after.pinCodes,
          backupExpertId: after.backupExpertId,
          vendorId: vc.vendorId,
        },
        reason: body.reason ?? null,
      });
      return after;
    });
    await this.deps.gens.bumpPool().catch(() => undefined);
    return {
      repId: saved.id,
      windows: body.windows,
      callTypes: saved.channels.map((c) => CALL_TYPE[c] ?? c),
      pinCodes: saved.pinCodes,
      dailyCap: saved.maxPerDay,
      backupRepId: saved.backupExpertId,
    };
  }

  /**
   * #119 leave: blocks the dates (time-off) and moves the rep's open bookings in that window to the
   * mapped back-up rep, one by one, only where the back-up is free (same constraint intervals, daily
   * cap, channel, language, territory). A booking nobody can take is flagged for FarmX
   * (needsAttention) and never left silently orphaned.
   */
  async leave(
    vc: VendorCaller,
    repId: string,
    body: { from: string; to: string; reason?: string },
  ) {
    const today = istDateOf(new Date());
    const issues = [
      ...(body.from < today ? [{ path: 'from', message: 'cannot start in the past' }] : []),
      ...(body.to < body.from ? [{ path: 'to', message: 'must be on or after from' }] : []),
      ...(body.to > plusDays(body.from, 89)
        ? [{ path: 'to', message: 'leave spans at most 90 days' }]
        : []),
    ];
    if (issues.length > 0) throw new ValidationError(issues);
    const rep = await this.vendorRep(vc.vendorId, repId);
    const startAt = istDayStart(body.from);
    const endAt = istDayStart(plusDays(body.to, 1));
    const notices: { userId: string; bookingId: string; code: string | null }[] = [];
    const result = await this.deps.runInTransaction(async (tx) => {
      // Both rows in id order: two opposite leaves (A → B, B → A) never deadlock.
      const ids = [rep.id, ...(rep.backupExpertId === null ? [] : [rep.backupExpertId])].sort();
      const locked = new Map<string, ExpertView | null>();
      for (const id of ids) locked.set(id, await this.deps.expertsRepository.lock(tx, id));
      const backup = rep.backupExpertId === null ? null : (locked.get(rep.backupExpertId) ?? null);
      const usable = backup?.vendorId === vc.vendorId && backup.isActive && backup.isBookable;
      const timeOff = await this.deps.expertsRepository.createTimeOff(tx, rep.id, {
        startAt,
        endAt,
        reason: body.reason ?? 'Leave',
        createdByUserId: vc.userId,
      });
      const upcoming = await this.deps.bookingsRepository.upcomingOf(tx, rep.id, startAt, endAt);
      const perDay = new Map<string, number>();
      let rerouted = 0;
      let flagged = 0;
      for (const b of upcoming) {
        const day = istDateOf(b.startAt);
        let moved = false;
        if (usable) {
          if (!perDay.has(day))
            perDay.set(
              day,
              (
                await this.deps.bookingsRepository.dayCounts(
                  [backup.id],
                  istDayStart(day),
                  istDayStart(plusDays(day, 1)),
                  tx,
                )
              ).get(backup.id) ?? 0,
            );
          const fits =
            backup.channels.includes(b.channel) &&
            backup.languages.includes(b.language) &&
            (b.channel !== 'FARM_VISIT' ||
              (b.territoryCode !== null && backup.territoryCodes.includes(b.territoryCode))) &&
            (perDay.get(day) ?? 0) < backup.maxPerDay &&
            !(await this.deps.expertsRepository.timeOffOverlaps(
              tx,
              backup.id,
              b.blockedStartAt,
              b.blockedEndAt,
            )) &&
            !(await this.deps.bookingsRepository.expertBusy(
              tx,
              backup.id,
              b.blockedStartAt,
              b.blockedEndAt,
              b.id,
            ));
          if (fits) {
            const row = await this.deps.bookingsRepository.update(tx, b.id, {
              expertId: backup.id,
            });
            await this.deps.bookingsRepository.addEvent(tx, {
              bookingId: b.id,
              toStatus: b.status,
              kind: 'REROUTED_LEAVE',
              actorType: 'EXPERT',
              actorId: vc.userId,
            });
            perDay.set(day, (perDay.get(day) ?? 0) + 1);
            notices.push({ userId: backup.userId, bookingId: b.id, code: row.code });
            rerouted += 1;
            moved = true;
          }
        }
        if (!moved) {
          await this.deps.bookingsRepository.update(tx, b.id, { needsAttention: true });
          await this.deps.bookingsRepository.addEvent(tx, {
            bookingId: b.id,
            toStatus: b.status,
            kind: 'NEEDS_ATTENTION',
            actorType: 'EXPERT',
            actorId: vc.userId,
            note: 'Rep on leave; no back-up free',
          });
          flagged += 1;
        }
      }
      for (const n of notices)
        await emitCallEvent(
          tx,
          'vendor.notice.v1',
          {
            vendorId: vc.vendorId,
            kind: 'lead',
            permission: 'vendor_leads.view',
            ref: n.bookingId,
            key: `lead:${n.bookingId}:leave:${timeOff.id}`,
            vars: {
              title: `Lead ${n.code ?? ''} moved to you`,
              body: `${rep.displayName} is on leave ${body.from} – ${body.to}.`,
              link: `/leads?lead=${n.bookingId}`,
            },
            userIds: [n.userId],
          },
          n.bookingId,
        );
      await this.deps.auditService.record(tx, actorOf(vc), {
        action: 'rep.leave',
        targetType: 'expert',
        targetId: rep.id,
        after: {
          from: body.from,
          to: body.to,
          timeOffId: timeOff.id,
          rerouted,
          needsAttention: flagged,
          backupExpertId: usable ? backup.id : null,
        },
        reason: body.reason ?? null,
      });
      return {
        timeOffId: timeOff.id,
        rerouted,
        needsAttention: flagged,
        backupRep: usable ? backup.displayName : null,
      };
    });
    await this.deps.gens.bumpPool().catch(() => undefined);
    return { repId: rep.id, from: body.from, to: body.to, ...result };
  }

  // ── #184 / #185 leads ──

  private async names(rows: readonly { expertId: string }[]) {
    return new Map(
      (
        await this.deps.expertsRepository.findManyByIds([...new Set(rows.map((r) => r.expertId))])
      ).map((e) => [e.id, e]),
    );
  }

  private row(r: LeadRowDb, reps: Map<string, ExpertView>) {
    const product = (r.productSnapshot ?? {}) as { name?: string };
    const farm = (r.farmSnapshot ?? {}) as { totalBirdCapacity?: number | null };
    return {
      leadId: r.id,
      leadNo: r.code ?? '',
      score: r.leadScore ?? 0,
      tier: r.leadTier,
      farmBand: farmBand(farm.totalBirdCapacity),
      productId: r.productId,
      product: product.name ?? '',
      territory: r.territoryCode ?? '',
      channel: CALL_TYPE[r.channel] ?? r.channel,
      slot: r.startAt,
      repId: r.expertId,
      rep: reps.get(r.expertId)?.displayName ?? null,
      status: leadStatusOf(r),
      slaDueAt: r.status === 'CONFIRMED' ? r.ackDueAt : null,
      needsAttention: r.needsAttention,
    };
  }

  /** #184 queue: score, then slot; field executives see their own leads only. */
  async leads(
    vc: VendorCaller,
    q: {
      status?: string;
      repId?: string;
      productId?: string;
      territory?: string;
      q?: string;
      cursor?: string;
      limit: number;
    },
  ) {
    const own = await this.scopeOf(vc);
    const f: LeadFilter = {
      vendorId: vc.vendorId,
      ...(own === undefined
        ? q.repId === undefined
          ? {}
          : { expertId: q.repId }
        : { expertId: own }),
      ...(q.status === undefined ? {} : { status: q.status }),
      ...(q.productId === undefined ? {} : { productId: q.productId }),
      ...(q.territory === undefined ? {} : { territory: q.territory }),
      ...(q.q === undefined ? {} : { q: q.q }),
    };
    const rows = await this.deps.bookingsRepository.leadPage(
      f,
      decodeLeadCursor(q.cursor),
      q.limit,
    );
    const more = rows.length > q.limit;
    const items = more ? rows.slice(0, q.limit) : rows;
    const reps = await this.names(items);
    const last = items.at(-1);
    return {
      items: items.map((r) => this.row(r, reps)),
      nextCursor:
        more && last !== undefined
          ? encodeLeadCursor({ s: last.leadScore ?? 0, t: last.startAt.toISOString(), i: last.id })
          : null,
    };
  }

  /** D-79 P10 vendor home (#36, internal): leads waiting for acknowledge, most urgent first (vendor-wide, no names). */
  async vendorSummary(vendorId: string) {
    const [openLeads, rows] = await Promise.all([
      this.deps.bookingsRepository.openLeadCount(vendorId),
      this.deps.bookingsRepository.leadsBySla(vendorId, 5),
    ]);
    return {
      openLeads,
      leads: rows.map((r) => ({
        leadId: r.id,
        farm: farmBand(
          ((r.farmSnapshot ?? {}) as { totalBirdCapacity?: number | null }).totalBirdCapacity,
        ),
        score: String(r.leadScore ?? 0),
        territory: r.territoryCode ?? '',
        slaDueAt: r.ackDueAt,
      })),
    };
  }

  /** D-79 P10 vendor search (#15, internal): own leads by number prefix or product name (≤ 5). */
  async vendorSearch(vendorId: string, q: string) {
    const rows = await this.deps.bookingsRepository.leadPage({ vendorId, q }, null, 5);
    return rows.slice(0, 5).map((r) => ({
      kind: 'LEAD',
      id: r.id,
      title: r.code ?? 'Lead',
      subtitle: ((r.productSnapshot ?? {}) as { name?: string }).name ?? null,
    }));
  }

  /** #185 lead card: band, product + locked tier prices, enquiry, score parts, consent, timeline, escalation, call. */
  async lead(vc: VendorCaller, id: string) {
    const r = await this.deps.bookingsRepository.lead(id, vc.vendorId);
    const own = await this.scopeOf(vc);
    if (r === null || (own !== undefined && r.expertId !== own)) throw new NotFoundError('Lead');
    return this.detail(r, vc.vendorId);
  }

  private async detail(r: LeadRowDb, vendorId: string | null) {
    const [reps, events, consents, attempt, snap, item] = await Promise.all([
      this.names([r]),
      this.deps.bookingsRepository.events(r.id),
      this.deps.bookingsRepository.consents(r.id),
      this.deps.bookingsRepository.lastAttempt(r.id),
      this.deps.optionsService.snapshot(),
      vendorId === null ? Promise.resolve(null) : this.item(vendorId, r.productId, r.variantId),
    ]);
    const intents = new Map(snap.options.INTENT.map((o) => [o.code, o.label]));
    const timeframe = snap.options.TIMEFRAME.find((o) => o.code === r.timeframe)?.label ?? null;
    const enquiry = [
      `${String(r.quantity)} ${r.quantityUnit ?? 'units'}${timeframe === null ? '' : ` · ${timeframe}`}`,
      ...r.intents.map((c) => intents.get(c) ?? c),
      ...(r.question === null ? [] : [`“${r.question}”`]),
    ].join(' · ');
    const shared = consents.SHARE_WITH_BRAND === true;
    return {
      ...this.row(r, reps),
      enquiry,
      quantity: r.quantity,
      language: r.language,
      scoreParts: Array.isArray(r.leadScoreParts)
        ? (r.leadScoreParts as { label: string; points: number }[])
        : [],
      consent: { calls: shared, recording: consents.RECORDING === true, whatsapp: shared },
      timeline: events.map((e) => ({
        at: e.createdAt,
        title: EVENT_TITLE[e.kind ?? e.toStatus] ?? e.kind ?? e.toStatus,
        by: BY[e.actorType] ?? null,
        ...(e.kind === 'DISPOSITION' && e.note !== null ? { note: e.note } : {}),
      })),
      escalation:
        r.ackDueAt === null
          ? []
          : [
              {
                level: 'Rep acknowledges within 2 working hours',
                at: r.ackDueAt,
                done: r.acknowledgedAt !== null,
              },
              {
                level: 'Vendor lead manager + FarmX Sales Lead Desk alerted',
                at: r.slaBreachedAt ?? r.ackDueAt,
                done: r.slaBreachedAt !== null,
              },
            ],
      call:
        attempt === null
          ? null
          : {
              callId: attempt.id,
              state:
                attempt.endedAt === null
                  ? 'DIALING'
                  : attempt.result === 'NO_ANSWER'
                    ? 'FAILED'
                    : 'ENDED',
              startedAt: attempt.startedAt,
              endedAt: attempt.endedAt,
              dispositionLogged: attempt.endedAt !== null,
            },
      disposition: r.disposition,
      variantId: item?.variantId ?? r.variantId,
      pack: item?.pack ?? '',
      priceTiers: (item?.priceTiers ?? []).map((t) => ({
        minQty: t.minQty,
        price: money(t.price),
      })),
      orderId: r.attributedOrderId,
    };
  }

  /** The vendor's pack for the lead (the farmer's pick, else the first one it supplies); null = unavailable. */
  private async item(vendorId: string, productId: string, variantId: string | null) {
    try {
      const v = variantId ?? (await this.deps.vendorSupplyClient.packOf(vendorId, productId));
      return v === null ? null : await this.deps.vendorSupplyClient.item(vendorId, v);
    } catch (err) {
      this.deps.logger.warn({ err }, 'vendor pack unavailable for a lead card');
      return null;
    }
  }

  // ── #186 – #191 work a lead ──

  private async locked(tx: Tx, vc: VendorCaller, id: string): Promise<LeadRowDb> {
    const r = await this.deps.bookingsRepository.lockLead(tx, id, vc.vendorId);
    if (r === null) throw new NotFoundError('Lead');
    await this.mustWork(vc, r.expertId);
    return r;
  }

  /** #186 stops the SLA clock. Repeating it is a no-op. */
  async acknowledge(vc: VendorCaller, id: string) {
    const r = await this.deps.runInTransaction(async (tx) => {
      const lead = await this.locked(tx, vc, id);
      if (lead.status !== 'CONFIRMED') {
        if (lead.acknowledgedAt !== null) return lead;
        throw conflict('NOT_OPEN', 'This lead is no longer open');
      }
      const now = new Date();
      const after = await this.deps.bookingsRepository.update(tx, lead.id, {
        status: 'ACKNOWLEDGED',
        acknowledgedAt: now,
      });
      await this.deps.bookingsRepository.addEvent(tx, {
        bookingId: lead.id,
        fromStatus: 'CONFIRMED',
        toStatus: 'ACKNOWLEDGED',
        actorType: 'EXPERT',
        actorId: vc.userId,
      });
      await this.deps.auditService.record(tx, actorOf(vc), {
        action: 'lead.acknowledged',
        targetType: 'booking',
        targetId: lead.id,
        after: { vendorId: vc.vendorId, inSla: lead.ackDueAt === null || now <= lead.ackDueAt },
      });
      return after;
    });
    return { leadId: r.id, status: leadStatusOf(r), acknowledgedAt: r.acknowledgedAt };
  }

  /**
   * Moves an open lead to another rep (vendor: its own reps; FarmX desk: any rep, the lead follows
   * that rep's vendor). Under the target rep's row lock: daily cap, time-off and the booking interval.
   */
  private async reassign(
    tx: Tx,
    lead: LeadRowDb,
    target: ExpertView,
    actor: Actor,
    actorType: 'EXPERT' | 'ADMIN',
    reason: string | null,
  ) {
    if (!(OPEN_LEAD as readonly string[]).includes(lead.status) || lead.status === 'IN_PROGRESS')
      throw conflict('NOT_OPEN', 'Only a lead not yet in a call can be reassigned');
    if (target.id === lead.expertId) return { lead, moved: false };
    const t = await this.deps.expertsRepository.lock(tx, target.id);
    if (t?.isActive !== true || !t.isBookable)
      throw conflict('REP_UNAVAILABLE', 'That rep is not taking calls');
    if (!t.channels.includes(lead.channel) || !t.languages.includes(lead.language))
      throw conflict('REP_UNAVAILABLE', 'That rep does not take this call type or language');
    const range = await this.deps.bookingsRepository.blockedRange(tx, lead.id);
    const day = istDateOf(lead.startAt);
    const booked =
      (
        await this.deps.bookingsRepository.dayCounts(
          [t.id],
          istDayStart(day),
          istDayStart(plusDays(day, 1)),
          tx,
        )
      ).get(t.id) ?? 0;
    if (booked >= t.maxPerDay) throw conflict('REP_FULL', 'That rep has reached the daily cap');
    if (
      await this.deps.expertsRepository.timeOffOverlaps(
        tx,
        t.id,
        range.blockedStartAt,
        range.blockedEndAt,
      )
    )
      throw conflict('REP_UNAVAILABLE', 'That rep is on leave then');
    if (
      await this.deps.bookingsRepository.expertBusy(
        tx,
        t.id,
        range.blockedStartAt,
        range.blockedEndAt,
        lead.id,
      )
    )
      throw conflict('REP_BUSY', 'That rep already has a call then');
    const after = await this.deps.bookingsRepository.update(tx, lead.id, {
      expertId: t.id,
      vendorId: t.vendorId,
      needsAttention: false,
    });
    await this.deps.bookingsRepository.addEvent(tx, {
      bookingId: lead.id,
      toStatus: lead.status,
      kind: 'REASSIGNED',
      actorType,
      actorId: actor.userId,
      note: `to ${t.displayName}`,
    });
    await this.deps.auditService.record(tx, actor, {
      action: 'lead.reassigned',
      targetType: 'booking',
      targetId: lead.id,
      before: { expertId: lead.expertId, vendorId: lead.vendorId },
      after: { expertId: t.id, vendorId: t.vendorId },
      reason,
    });
    if (t.vendorId !== null)
      await emitCallEvent(
        tx,
        'vendor.notice.v1',
        {
          vendorId: t.vendorId,
          kind: 'lead',
          permission: 'vendor_leads.view',
          ref: lead.id,
          key: `lead:${lead.id}:assigned:${t.id}:${String(after.version)}`,
          vars: {
            title: `Lead ${lead.code ?? ''} assigned to you`,
            body: `Call at ${hhmm(istMinute(lead.startAt))} on ${istDateOf(lead.startAt)}.`,
            link: `/leads?lead=${lead.id}`,
          },
          userIds: [t.userId],
        },
        lead.id,
      );
    return { lead: after, moved: true };
  }

  /** #187 assign / reassign to one of the vendor's reps (lead managers only). */
  async assign(vc: VendorCaller, id: string, body: { repId: string }) {
    if (!vc.has('vendor_leads.manage'))
      throw new ForbiddenError('Only a vendor lead manager can assign leads');
    const target = await this.vendorRep(vc.vendorId, body.repId);
    const r = await this.deps.runInTransaction(async (tx) => {
      const lead = await this.locked(tx, vc, id);
      return this.reassign(tx, lead, target, actorOf(vc), 'EXPERT', null);
    });
    if (r.moved) await this.deps.gens.bumpDays([istDateOf(r.lead.startAt)]).catch(() => undefined);
    return {
      leadId: r.lead.id,
      repId: r.lead.expertId,
      rep: target.displayName,
      status: leadStatusOf(r.lead),
    };
  }

  /** Phase A of #188 / #189: assigned rep only, acknowledged, share consent → the farmer's contact. */
  private async contactFor(vc: VendorCaller, id: string) {
    const r = await this.deps.bookingsRepository.lead(id, vc.vendorId);
    if (r === null) throw new NotFoundError('Lead');
    const me = await this.myRep(vc);
    if (me?.id !== r.expertId)
      throw new ForbiddenError('Only the rep assigned to this lead can contact the farmer', {
        details: { reason: 'NOT_ASSIGNED_REP' },
      });
    if (r.status === 'CONFIRMED') throw conflict('ACK_FIRST', 'Acknowledge the lead first');
    if (!(OPEN_LEAD as readonly string[]).includes(r.status))
      throw conflict('NOT_OPEN', 'This lead is closed');
    if ((await this.deps.bookingsRepository.consents(r.id)).SHARE_WITH_BRAND !== true)
      throw conflict(
        'NO_CONSENT',
        'The farmer did not agree to share their number with your company',
      );
    const contact = await this.deps.authDirectory.contact(r.customerUserId);
    if (contact?.phone == null)
      throw conflict('NO_PHONE', 'The farmer has no mobile number on file');
    return { r, me, phone: contact.phone, name: contact.fullName };
  }

  /**
   * #188 manual call (no bridge yet): opens an attempt and shows the number to the assigned rep.
   * Every reveal is audited (never the number itself).
   */
  async startCall(vc: VendorCaller, id: string) {
    const { phone, name } = await this.contactFor(vc, id);
    const attempt = await this.deps.runInTransaction(async (tx) => {
      const lead = await this.locked(tx, vc, id);
      if (!(OPEN_LEAD as readonly string[]).includes(lead.status) || lead.status === 'CONFIRMED')
        throw conflict('NOT_OPEN', 'This lead is not open for calls');
      const a = await this.deps.bookingsRepository.openAttempt(tx, lead.id, vc.userId);
      await this.deps.bookingsRepository.update(tx, lead.id, {
        status: 'IN_PROGRESS',
        ...(a.created ? { attemptCount: { increment: 1 } } : {}),
      });
      if (lead.status !== 'IN_PROGRESS')
        await this.deps.bookingsRepository.addEvent(tx, {
          bookingId: lead.id,
          fromStatus: lead.status,
          toStatus: 'IN_PROGRESS',
          kind: 'CALL_STARTED',
          actorType: 'EXPERT',
          actorId: vc.userId,
        });
      await this.deps.auditService.record(tx, actorOf(vc), {
        action: 'lead.phone_revealed',
        targetType: 'booking',
        targetId: lead.id,
        after: { vendorId: vc.vendorId, attemptNo: a.attemptNo, channel: 'MANUAL_CALL' },
      });
      return a;
    });
    return {
      callId: attempt.id,
      state: 'DIALING',
      startedAt: attempt.startedAt,
      endedAt: null,
      dispositionLogged: false,
      phone,
      farmerName: name,
    };
  }

  /** #189 WhatsApp: a logged `wa.me` link for the assigned rep (field app). */
  async whatsapp(vc: VendorCaller, id: string) {
    const { r, me, phone } = await this.contactFor(vc, id);
    await this.deps.runInTransaction(async (tx) => {
      await this.deps.bookingsRepository.addEvent(tx, {
        bookingId: r.id,
        toStatus: r.status,
        kind: 'WHATSAPP',
        actorType: 'EXPERT',
        actorId: vc.userId,
      });
      await this.deps.auditService.record(tx, actorOf(vc), {
        action: 'lead.whatsapp_opened',
        targetType: 'booking',
        targetId: r.id,
        after: { vendorId: vc.vendorId },
      });
    });
    const product = ((r.productSnapshot ?? {}) as { name?: string }).name ?? 'your enquiry';
    return {
      link: waLink(
        phone,
        `Hello, this is ${me.displayName}. You asked FarmX about ${product} (${r.code ?? ''}).`,
      ),
    };
  }

  /** #191 one of the seven dispositions (+ notes) closes the call; NOT_REACHABLE keeps the lead open until attempts run out. */
  async disposition(
    vc: VendorCaller,
    id: string,
    body: { callId?: string; disposition: Disposition; notes: string },
  ) {
    const settings = await this.deps.optionsService.settings();
    const r = await this.deps.runInTransaction(async (tx) => {
      const lead = await this.locked(tx, vc, id);
      if (!(OPEN_LEAD as readonly string[]).includes(lead.status))
        throw conflict('NOT_OPEN', 'This lead is closed');
      if (lead.status === 'CONFIRMED') throw conflict('ACK_FIRST', 'Acknowledge the lead first');
      if (lead.attemptCount === 0) throw conflict('CALL_FIRST', 'Start the call first');
      const open = await this.deps.bookingsRepository.openAttemptOf(tx, lead.id);
      if (body.callId !== undefined && open !== null && open.id !== body.callId)
        throw conflict('STALE_CALL', 'That call is no longer the open one');
      if (open !== null)
        await this.deps.bookingsRepository.closeAttempt(
          tx,
          open.id,
          body.disposition === 'NOT_REACHABLE' ? 'NO_ANSWER' : 'CONNECTED',
          body.disposition === 'NOT_REACHABLE' ? 'CUSTOMER' : null,
        );
      const next = afterDisposition(
        body.disposition,
        lead.attemptCount,
        settings.attempts.maxAttempts,
      );
      const after = await this.deps.bookingsRepository.update(tx, lead.id, {
        status: next,
        disposition: body.disposition,
        outcomeNote: body.notes,
        ...(next === 'ACKNOWLEDGED' ? {} : { finalAt: new Date() }),
      });
      await this.deps.bookingsRepository.addEvent(tx, {
        bookingId: lead.id,
        fromStatus: lead.status,
        toStatus: next,
        kind: 'DISPOSITION',
        actorType: 'EXPERT',
        actorId: vc.userId,
        note: DISPOSITION_LABEL[body.disposition],
      });
      await this.deps.auditService.record(tx, actorOf(vc), {
        action: 'lead.disposition',
        targetType: 'booking',
        targetId: lead.id,
        after: { vendorId: vc.vendorId, disposition: body.disposition, status: next },
      });
      return after;
    });
    return { leadId: r.id, status: leadStatusOf(r), disposition: r.disposition };
  }

  // ── #192 – #194 assisted orders ──

  private assistedView(a: {
    id: string;
    quantity: number;
    unitPrice: unknown;
    total: unknown;
    rxRequired: boolean;
    status: string;
    pack: string | null;
    productName: string;
    orderId: string | null;
    orderNo: string | null;
    otpSentAt: Date | null;
  }) {
    return {
      assistedOrderId: a.id,
      status: a.status,
      product: a.productName,
      pack: a.pack,
      quantity: a.quantity,
      unitPrice: money(a.unitPrice),
      total: money(a.total),
      rxCovered: !a.rxRequired,
      rxNote: a.rxRequired
        ? 'Prescription medicine: the farmer orders it in the FarmX app with a valid prescription.'
        : null,
      // shortcut: the serving depot and promise are set by order-service at checkout, not quoted here.
      node: 'Nearest FarmX depot to the farm (set when the order is placed)',
      deliveryWindow: 'Shown on the order after payment',
      otpSentAt: a.otpSentAt,
      orderId: a.orderId,
      orderNo: a.orderNo,
    };
  }

  /** #192 builds (or rebuilds) the lead's assisted order at the farmer's own price for the quantity. */
  async buildAssisted(
    vc: VendorCaller,
    leadId: string,
    body: { quantity: number; variantId?: string },
  ) {
    const r = await this.deps.bookingsRepository.lead(leadId, vc.vendorId);
    if (r === null) throw new NotFoundError('Lead');
    await this.mustWork(vc, r.expertId);
    if (r.status === 'CONFIRMED') throw conflict('ACK_FIRST', 'Acknowledge the lead first');
    if (!(OPEN_LEAD as readonly string[]).includes(r.status))
      throw conflict('NOT_OPEN', 'This lead is closed');
    // Phase A: the vendor's pack, the product rules, the farmer's address and price.
    const item = await this.item(vc.vendorId, r.productId, body.variantId ?? r.variantId);
    if (item?.productId !== r.productId)
      throw conflict('NOT_SUPPLIED', 'You do not supply a pack of this product on FarmX');
    // D-80: the delivery fee depends on the address, so the price is quoted to the one the order uses.
    const [card, address] = await Promise.all([
      this.deps.productClient.card(r.productId),
      this.deps.addressClient.defaultOf(r.customerUserId),
    ]);
    if (address === null)
      throw conflict(
        'NO_ADDRESS',
        'The farmer has no delivery address yet; ask them to add one in the app',
      );
    const quote = await this.deps.orderClient.quote(
      r.customerUserId,
      r.farmId,
      item.variantId,
      body.quantity,
      address.addressId,
    );
    const unitPrice = quote.lines[0]?.unitPrice ?? '0.00';
    const total = quote.invoice.finalPayable;
    const a = await this.deps.runInTransaction(async (tx) => {
      const lead = await this.locked(tx, vc, leadId);
      if (!(OPEN_LEAD as readonly string[]).includes(lead.status))
        throw conflict('NOT_OPEN', 'This lead is closed');
      const rep = await this.deps.expertsRepository.byUser(vc.userId);
      const data = {
        expertId: rep?.vendorId === vc.vendorId ? rep.id : lead.expertId,
        createdByUserId: vc.userId,
        variantId: item.variantId,
        productName: item.name.slice(0, 200),
        pack: item.pack.slice(0, 80),
        quantity: body.quantity,
        unitPrice,
        total,
        rxRequired: card.isPrescriptionRequired,
        addressId: address.addressId,
        status: 'DRAFT' as const,
        confirmedAt: null,
      };
      const open = await this.deps.bookingsRepository.openAssisted(tx, lead.id);
      const saved =
        open === null
          ? await this.deps.bookingsRepository.createAssisted(tx, {
              id: uuidv7(),
              bookingId: lead.id,
              vendorId: vc.vendorId,
              customerUserId: lead.customerUserId,
              farmId: lead.farmId,
              productId: lead.productId,
              ...data,
            })
          : await this.deps.bookingsRepository.updateAssisted(tx, open.id, data);
      await this.deps.bookingsRepository.addEvent(tx, {
        bookingId: lead.id,
        toStatus: lead.status,
        kind: 'ASSISTED_ORDER',
        actorType: 'EXPERT',
        actorId: vc.userId,
        note: `${String(body.quantity)} × ${item.pack}`,
      });
      await this.deps.auditService.record(tx, actorOf(vc), {
        action: 'assisted_order.built',
        targetType: 'assisted_order',
        targetId: saved.id,
        after: {
          bookingId: lead.id,
          vendorId: vc.vendorId,
          variantId: item.variantId,
          quantity: body.quantity,
          unitPrice,
          total,
        },
      });
      return saved;
    });
    return this.assistedView(a);
  }

  private async assisted(vc: VendorCaller, id: string) {
    const a = await this.deps.bookingsRepository.assistedOf(vc.vendorId, id);
    if (a === null) throw new NotFoundError('Assisted order');
    const lead = await this.deps.bookingsRepository.lead(a.bookingId, vc.vendorId);
    if (lead === null) throw new NotFoundError('Assisted order');
    await this.mustWork(vc, lead.expertId);
    return { a, lead };
  }

  /** #193 OTP to the farmer's own mobile with rep, product, quantity and amount (≤ 5 sends). */
  async sendOtp(vc: VendorCaller, id: string) {
    const { a, lead } = await this.assisted(vc, id);
    if (a.status !== 'DRAFT' && a.status !== 'OTP_SENT')
      throw conflict('NOT_OPEN', 'This order is no longer open');
    if (a.rxRequired)
      throw conflict(
        'RX_REQUIRED',
        'Prescription medicine: the farmer orders it in the app with a valid prescription',
      );
    if (a.otpSends >= MAX_OTP_SENDS)
      throw conflict('OTP_LIMIT', 'Too many codes sent for this order; build it again');
    const rep =
      (await this.deps.expertsRepository.findById(lead.expertId))?.displayName ?? 'your FarmX rep';
    const sent = await this.deps.authDirectory.sendOrderOtp(a.customerUserId, {
      rep: rep.slice(0, 60),
      product: `${a.productName} ${a.pack ?? ''}`.trim().slice(0, 80),
      qty: a.quantity,
      amount: money(a.total),
    });
    const after = await this.deps.runInTransaction(async (tx) => {
      const locked = await this.deps.bookingsRepository.lockAssisted(tx, a.id, vc.vendorId);
      if (locked === null) throw new NotFoundError('Assisted order');
      if (locked.status !== 'DRAFT' && locked.status !== 'OTP_SENT')
        throw conflict('NOT_OPEN', 'This order is no longer open');
      const saved = await this.deps.bookingsRepository.updateAssisted(tx, a.id, {
        status: 'OTP_SENT',
        otpSends: { increment: 1 },
        otpSentAt: new Date(),
        confirmedAt: null,
      });
      await this.deps.bookingsRepository.addEvent(tx, {
        bookingId: lead.id,
        toStatus: lead.status,
        kind: 'ORDER_OTP',
        actorType: 'EXPERT',
        actorId: vc.userId,
      });
      return saved;
    });
    return {
      ...this.assistedView(after),
      sentTo: sent.sentTo,
      resendInSeconds: sent.resendInSeconds ?? null,
    };
  }

  /**
   * #194 the farmer's OTP → the order (order-service, prepaid; the farmer gets the UPI payment link
   * from order notifications) → lead CONVERTED. `confirmedAt` records the verified OTP, so a retry
   * after a crash re-places the SAME order (idempotent key `ao:<id>`) without a second code.
   */
  async confirmAssisted(vc: VendorCaller, id: string, body: { otp: string }) {
    const { a, lead } = await this.assisted(vc, id);
    if (a.status === 'CONFIRMED') return this.assistedView(a);
    if (a.status !== 'OTP_SENT') throw conflict('OTP_FIRST', 'Send the farmer the code first');
    if (a.rxRequired)
      throw conflict(
        'RX_REQUIRED',
        'Prescription medicine: the farmer orders it in the app with a valid prescription',
      );
    const verifiedRecently =
      a.confirmedAt !== null && a.confirmedAt.getTime() > Date.now() - CONFIRM_WINDOW_MS;
    if (!verifiedRecently) {
      const result = await this.deps.authDirectory.verifyOrderOtp(a.customerUserId, body.otp);
      if (result !== 'ok')
        throw new ValidationError([
          {
            path: 'otp',
            message:
              result === 'expired'
                ? 'the code has expired; send a new one'
                : 'the code is not right',
          },
        ]);
      await this.deps.runInTransaction(async (tx) => {
        await this.deps.bookingsRepository.updateAssisted(tx, a.id, { confirmedAt: new Date() });
      });
    }
    const order = await this.deps.orderClient.place({
      userId: a.customerUserId,
      farmId: a.farmId,
      addressId: a.addressId,
      key: `ao:${a.id}`,
      lines: [{ variantId: a.variantId, qty: a.quantity }],
      expectedTotal: money(a.total),
    });
    const saved = await this.deps.runInTransaction(async (tx) => {
      const locked = await this.deps.bookingsRepository.lockAssisted(tx, a.id, vc.vendorId);
      if (locked === null) throw new NotFoundError('Assisted order');
      if (locked.status === 'CONFIRMED') return locked;
      const done = await this.deps.bookingsRepository.updateAssisted(tx, a.id, {
        status: 'CONFIRMED',
        orderId: order.order.id,
        orderNo: order.order.orderNo,
      });
      const l = await this.deps.bookingsRepository.lockLead(tx, lead.id, vc.vendorId);
      if (l !== null) {
        const open = await this.deps.bookingsRepository.openAttemptOf(tx, l.id);
        if (open !== null)
          await this.deps.bookingsRepository.closeAttempt(tx, open.id, 'CONNECTED', null);
        await this.deps.bookingsRepository.update(tx, l.id, {
          disposition: 'CONVERTED',
          attributedOrderId: order.order.id,
          attributedAt: new Date(),
          ...((OPEN_LEAD as readonly string[]).includes(l.status)
            ? { status: 'COMPLETED', finalAt: new Date() }
            : {}),
        });
        await this.deps.bookingsRepository.addEvent(tx, {
          bookingId: l.id,
          fromStatus: l.status,
          toStatus: (OPEN_LEAD as readonly string[]).includes(l.status) ? 'COMPLETED' : l.status,
          kind: 'CONVERTED',
          actorType: 'CUSTOMER',
          actorId: a.customerUserId,
          note: order.order.orderNo,
        });
      }
      await this.deps.auditService.record(tx, actorOf(vc), {
        action: 'assisted_order.confirmed',
        targetType: 'assisted_order',
        targetId: a.id,
        after: {
          bookingId: lead.id,
          vendorId: vc.vendorId,
          orderId: order.order.id,
          orderNo: order.order.orderNo,
        },
      });
      return done;
    });
    return {
      ...this.assistedView(saved),
      paymentDueAt: order.order.paymentDueAt,
      message: 'Order placed. The farmer pays with the UPI link FarmX sends them.',
    };
  }

  // ── #195 – #199 funnel, export, digest, disputes ──

  /** #195 one month: stages, per-rep SLA, disposition mix and call types. */
  async funnel(
    vc: VendorCaller,
    q: { month: string; repId?: string; territory?: string; productId?: string },
  ) {
    const own = await this.scopeOf(vc);
    const from = istDayStart(`${q.month}-01`);
    const [y = 0, m = 1] = q.month.split('-').map(Number);
    const to = istDayStart(
      `${m === 12 ? String(y + 1) : String(y)}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01`,
    );
    const expertId = own ?? q.repId;
    const f = await this.deps.bookingsRepository.funnel(vc.vendorId, from, to, {
      ...(expertId === undefined ? {} : { expertId }),
      ...(q.productId === undefined ? {} : { productId: q.productId }),
      ...(q.territory === undefined ? {} : { territory: q.territory }),
    });
    const rows = f.rows.filter((x) => x.disputeAcceptedAt === null);
    const reps = await this.names(f.byRep);
    const pct = (a: number, b: number) => (b === 0 ? 0 : Math.round((a / b) * 1000) / 10);
    const dispositioned = f.byDisposition.reduce((s, d) => s + d._count._all, 0);
    return {
      month: q.month,
      stages: [
        { label: 'Leads', value: rows.length },
        { label: 'Acknowledged', value: rows.filter((x) => x.acknowledgedAt !== null).length },
        { label: 'Called', value: rows.filter((x) => x.attemptCount > 0).length },
        { label: 'Converted', value: rows.filter((x) => x.disposition === 'CONVERTED').length },
      ],
      reps: f.byRep.map((g) => {
        const mine = rows.filter((x) => x.expertId === g.expertId);
        const inSla = mine.filter(
          (x) => x.acknowledgedAt !== null && x.ackDueAt !== null && x.acknowledgedAt <= x.ackDueAt,
        ).length;
        return {
          repId: g.expertId,
          rep: reps.get(g.expertId)?.displayName ?? '',
          leads: mine.length,
          ackInSla: inSla,
          converted: mine.filter((x) => x.disposition === 'CONVERTED').length,
          slaRate: pct(inSla, mine.length),
        };
      }),
      dispositions: f.byDisposition
        .filter(
          (d) =>
            d.disposition !== null && (DISPOSITIONS as readonly string[]).includes(d.disposition),
        )
        .map((d) => ({
          disposition: d.disposition as Disposition,
          share: pct(d._count._all, dispositioned),
        })),
      callTypes: f.byChannel.map((c) => ({
        type: CALL_TYPE[c.channel] ?? c.channel,
        count: c._count._all,
      })),
    };
  }

  /** #196 the day's list (slots on that IST day), CSV or a printable PDF; ≤ 1,000 rows. */
  async exportDay(vc: VendorCaller, q: { date: string; format: 'CSV' | 'PDF' }) {
    const own = await this.scopeOf(vc);
    const rows = (
      await this.deps.bookingsRepository.leadsByDate(
        {
          vendorId: vc.vendorId,
          startFrom: istDayStart(q.date),
          startTo: istDayStart(plusDays(q.date, 1)),
          ...(own === undefined ? {} : { expertId: own }),
        },
        1_000,
      )
    ).sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
    const reps = await this.names(rows);
    const view = rows.map((r) => this.row(r, reps));
    const head = [
      'Lead',
      'Score',
      'Tier',
      'Product',
      'Farm',
      'Territory',
      'Slot (IST)',
      'Type',
      'Rep',
      'Status',
      'SLA due (IST)',
    ];
    const cells = view.map((v) => [
      v.leadNo,
      v.score,
      v.tier ?? '',
      v.product,
      v.farmBand,
      v.territory,
      hhmm(istMinute(v.slot)),
      v.channel,
      v.rep ?? '',
      v.status,
      v.slaDueAt === null ? '' : `${istDateOf(v.slaDueAt)} ${hhmm(istMinute(v.slaDueAt))}`,
    ]);
    if (q.format === 'CSV') {
      const csv = [head, ...cells]
        .map((line) => line.map((c) => csvCell(c)).join(','))
        .join('\r\n');
      return {
        fileName: `farmx-leads-${q.date}.csv`,
        contentType: 'text/csv; charset=utf-8',
        body: Buffer.from(`\uFEFF${csv}\r\n`, 'utf8'),
      };
    }
    const lines = [head.join(' | '), ...cells.map((c) => c.map(String).join(' | '))];
    return {
      fileName: `farmx-leads-${q.date}.pdf`,
      contentType: 'application/pdf',
      body: textPdf(`FarmX leads for ${q.date} (${String(view.length)})`, lines),
    };
  }

  /** #197 daily digest on / off for the signed-in user at this vendor. */
  async setDigest(vc: VendorCaller, body: { enabled: boolean }) {
    const r = await this.deps.bookingsRepository.setDigest(vc.userId, vc.vendorId, body.enabled);
    return { enabled: r.enabled, updatedAt: r.updatedAt };
  }

  async digestState(vc: VendorCaller) {
    return {
      enabled:
        (await this.deps.bookingsRepository.digestOf(vc.userId, vc.vendorId))?.enabled ?? false,
    };
  }

  private disputeView(d: {
    id: string;
    leadNo: string;
    reasonCode: string;
    note: string | null;
    status: string;
    createdAt: Date;
    decidedAt: Date | null;
    decisionNote: string | null;
    bookingId: string;
    vendorId: string;
  }) {
    return {
      disputeId: d.id,
      leadId: d.bookingId,
      leadNo: d.leadNo,
      reason: d.reasonCode,
      note: d.note,
      status: d.status,
      raisedAt: d.createdAt,
      decidedAt: d.decidedAt,
      decisionNote: d.decisionNote,
    };
  }

  /** #198 raise a dispute to the FarmX Sales Lead Desk (one open per lead). */
  async dispute(vc: VendorCaller, leadId: string, body: { reasonCode: string; note?: string }) {
    if (!vc.has('vendor_leads.manage'))
      throw new ForbiddenError('Only a vendor lead manager can dispute leads');
    const d = await this.deps.runInTransaction(async (tx) => {
      const lead = await this.locked(tx, vc, leadId);
      if (lead.disputeAcceptedAt !== null)
        throw conflict('ALREADY_ACCEPTED', 'FarmX already accepted a dispute on this lead');
      const row = await this.deps.bookingsRepository.createDispute(tx, {
        id: uuidv7(),
        bookingId: lead.id,
        vendorId: vc.vendorId,
        leadNo: lead.code ?? '',
        reasonCode: body.reasonCode,
        note: body.note ?? null,
        status: 'OPEN',
        raisedByUserId: vc.userId,
      });
      await this.deps.bookingsRepository.addEvent(tx, {
        bookingId: lead.id,
        toStatus: lead.status,
        kind: 'DISPUTE_RAISED',
        actorType: 'EXPERT',
        actorId: vc.userId,
        note: body.reasonCode,
      });
      await this.deps.auditService.record(tx, actorOf(vc), {
        action: 'lead.dispute_raised',
        targetType: 'dispute',
        targetId: row.id,
        after: { bookingId: lead.id, vendorId: vc.vendorId, reasonCode: body.reasonCode },
      });
      return row;
    });
    return this.disputeView(d);
  }

  /** #199 the vendor's disputes, newest first. */
  async disputes(vc: VendorCaller, q: { status?: string; cursor?: string; limit: number }) {
    const rows = await this.deps.bookingsRepository.disputes(
      { vendorId: vc.vendorId, ...(q.status === undefined ? {} : { status: q.status as 'OPEN' }) },
      q,
    );
    const more = rows.length > q.limit;
    const items = more ? rows.slice(0, q.limit) : rows;
    return {
      items: items.map((d) => this.disputeView(d)),
      nextCursor: more ? (items.at(-1)?.id ?? null) : null,
    };
  }

  // ── #200 – #204 field app (the rep's own work) ──

  /** #200 offline cache: my open leads, my next 14 days of calls, tier prices of those products. */
  async sync(vc: VendorCaller) {
    const me = await this.mustRep(vc);
    const now = new Date();
    const [open, upcoming] = await Promise.all([
      this.deps.bookingsRepository.leadPage({ vendorId: vc.vendorId, expertId: me.id }, null, 200),
      this.deps.bookingsRepository.weekBookings(
        [me.id],
        new Date(now.getTime() - 86_400_000),
        new Date(now.getTime() + 14 * 86_400_000),
      ),
    ]);
    const reps = new Map([[me.id, me]]);
    const leads = open
      .slice(0, 200)
      .filter((r) => (OPEN_LEAD as readonly string[]).includes(r.status))
      .map((r) => this.row(r, reps));
    const products = [...new Map(open.map((r) => [r.productId, r])).values()].slice(0, 20);
    const tiers = await Promise.all(
      products.map(async (r) => {
        const item = await this.item(vc.vendorId, r.productId, r.variantId);
        return {
          productId: r.productId,
          variantId: item?.variantId ?? null,
          pack: item?.pack ?? null,
          priceTiers: (item?.priceTiers ?? []).map((t) => ({
            minQty: t.minQty,
            price: money(t.price),
          })),
        };
      }),
    );
    return {
      serverTime: now,
      onDuty: me.onDuty,
      leads,
      slots: upcoming.map((b) => ({
        bookingId: b.id,
        leadNo: b.code,
        startAt: b.startAt,
        endAt: b.endAt,
        type: CALL_TYPE[b.channel] ?? b.channel,
      })),
      tiers,
    };
  }

  /** #201 available / unavailable: off = no new bookings for me (booked calls stay). Audited. */
  async setOnDuty(vc: VendorCaller, body: { available: boolean }) {
    const me = await this.mustRep(vc);
    const after = await this.deps.runInTransaction(async (tx) => {
      if ((await this.deps.expertsRepository.lock(tx, me.id)) === null)
        throw new NotFoundError('Rep');
      const saved = await this.deps.expertsRepository.setOnDuty(tx, me.id, body.available);
      await this.deps.auditService.record(tx, actorOf(vc), {
        action: 'rep.on_duty',
        targetType: 'expert',
        targetId: me.id,
        before: { onDuty: me.onDuty },
        after: { onDuty: body.available },
      });
      return saved;
    });
    await this.deps.gens.bumpPool().catch(() => undefined);
    return { available: after.onDuty };
  }

  /** #202 / #203 my calls (or farm visits) between two IST days (≤ 31 days). */
  async mySlots(vc: VendorCaller, q: { from?: string; to?: string }, visitsOnly: boolean) {
    const me = await this.mustRep(vc);
    const from = q.from ?? istDateOf(new Date());
    const to = q.to ?? plusDays(from, 7);
    if (to < from || to > plusDays(from, 31))
      throw new ValidationError([{ path: 'to', message: 'must be within 31 days after from' }]);
    const rows = await this.deps.bookingsRepository.leadsByDate(
      {
        vendorId: vc.vendorId,
        expertId: me.id,
        startFrom: istDayStart(from),
        startTo: istDayStart(plusDays(to, 1)),
      },
      1_000,
    );
    const reps = new Map([[me.id, me]]);
    return rows
      .filter((r) => !visitsOnly || r.channel === 'FARM_VISIT')
      .sort((a, b) => a.startAt.getTime() - b.startAt.getTime())
      .map((r) => ({ ...this.row(r, reps), endAt: r.endAt }));
  }

  /** #204 assisted orders I placed, newest first. */
  async myOrders(vc: VendorCaller, q: { cursor?: string; limit: number }) {
    const me = await this.mustRep(vc);
    const rows = await this.deps.bookingsRepository.assistedByExpert(me.id, q);
    const more = rows.length > q.limit;
    const items = more ? rows.slice(0, q.limit) : rows;
    return {
      items: items.map((a) => ({
        ...this.assistedView(a),
        leadId: a.bookingId,
        createdAt: a.createdAt,
        confirmedAt: a.status === 'CONFIRMED' ? a.confirmedAt : null,
      })),
      nextCursor: more ? (items.at(-1)?.id ?? null) : null,
    };
  }

  // ── jobs ──

  /** Delayed job at ackDueAt: still unacknowledged → slaBreachedAt + escalation to the vendor's lead managers. */
  async slaCheck(bookingId: string): Promise<void> {
    await this.deps.runInTransaction(async (tx) => {
      const lead = await this.deps.bookingsRepository.lockLead(tx, bookingId);
      if (
        lead?.status !== 'CONFIRMED' ||
        lead.slaBreachedAt !== null ||
        lead.ackDueAt === null ||
        lead.ackDueAt > new Date()
      )
        return;
      await this.deps.bookingsRepository.update(tx, lead.id, { slaBreachedAt: new Date() });
      await this.deps.bookingsRepository.addEvent(tx, {
        bookingId: lead.id,
        toStatus: lead.status,
        kind: 'SLA_BREACHED',
        actorType: 'SYSTEM',
      });
      if (lead.vendorId !== null)
        await emitCallEvent(
          tx,
          'vendor.notice.v1',
          {
            vendorId: lead.vendorId,
            kind: 'lead',
            permission: 'vendor_leads.manage',
            ref: lead.id,
            key: `lead:${lead.id}:sla`,
            vars: {
              title: `Lead ${lead.code ?? ''} missed the 2-working-hour SLA`,
              body: 'Acknowledge it now or assign another rep. FarmX Sales Lead Desk can see it on the SLA board.',
              link: `/leads?lead=${lead.id}`,
              high: 1,
            },
          },
          lead.id,
        );
    });
  }

  /** Net under the delayed jobs (a Redis flush loses them): flags every overdue lead. */
  async slaSweep(): Promise<void> {
    for (const r of await this.deps.bookingsRepository.slaOverdue(new Date())) {
      try {
        await this.slaCheck(r.id);
      } catch (err) {
        this.deps.logger.warn({ err, bookingId: r.id }, 'SLA check failed; next sweep retries');
      }
    }
  }

  /** 08:00 IST: today's open / breached leads to the users who turned the digest on (≤ 100 per notice). */
  async digest(): Promise<void> {
    const subs = await this.deps.bookingsRepository.digestSubscribers();
    const byVendor = new Map<string, string[]>();
    for (const s of subs) byVendor.set(s.vendorId, [...(byVendor.get(s.vendorId) ?? []), s.userId]);
    const today = istDateOf(new Date());
    const counts = new Map(
      (
        await this.deps.bookingsRepository.digestCounts(
          [...byVendor.keys()],
          istDayStart(today),
          istDayStart(plusDays(today, 1)),
        )
      ).map((c) => [c.vendorId, c]),
    );
    for (const [vendorId, users] of byVendor) {
      const c = counts.get(vendorId);
      const open = Number(c?.open ?? 0n);
      const breached = Number(c?.breached ?? 0n);
      const slots = Number(c?.today ?? 0n);
      for (let i = 0; i < users.length; i += 100)
        await this.deps.runInTransaction((tx) =>
          emitCallEvent(
            tx,
            'vendor.notice.v1',
            {
              vendorId,
              kind: 'lead_digest',
              permission: 'vendor_leads.view',
              ref: null,
              key: `lead-digest:${vendorId}:${today}:${String(i)}`,
              vars: {
                title: `Leads today: ${String(open)} waiting, ${String(slots)} calls booked`,
                body:
                  breached > 0
                    ? `${String(breached)} lead(s) missed the 2-working-hour SLA.`
                    : 'No lead is past its SLA.',
                link: '/leads',
              },
              userIds: users.slice(i, i + 100),
            },
            `lead-digest:${vendorId}:${today}`,
          ),
        );
    }
  }

  // ── FarmX Sales Lead Desk (staff) ──

  async adminLeads(q: {
    vendorId?: string;
    status?: string;
    slaBreached?: boolean;
    needsAttention?: boolean;
    q?: string;
    cursor?: string;
    limit: number;
  }) {
    const rows = await this.deps.bookingsRepository.leadsByDate(
      {
        ...(q.vendorId === undefined ? {} : { vendorId: q.vendorId }),
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.slaBreached === undefined ? {} : { slaBreached: q.slaBreached }),
        ...(q.needsAttention === undefined ? {} : { needsAttention: q.needsAttention }),
        ...(q.q === undefined ? {} : { q: q.q }),
      },
      q.limit + 1,
      q.cursor,
    );
    const more = rows.length > q.limit;
    const items = more ? rows.slice(0, q.limit) : rows;
    const reps = await this.names(items);
    return {
      items: items.map((r) => ({
        ...this.row(r, reps),
        vendorId: r.vendorId,
        createdAt: r.createdAt,
      })),
      nextCursor: more ? (items.at(-1)?.id ?? null) : null,
    };
  }

  async adminLead(id: string) {
    const r = await this.deps.bookingsRepository.lead(id);
    if (r === null) throw new NotFoundError('Lead');
    return {
      ...(await this.detail(r, r.vendorId)),
      vendorId: r.vendorId,
      outcomeNote: r.outcomeNote,
    };
  }

  /** Desk reassignment to ANY rep (FarmX specialist or a vendor rep); reason + audit. */
  async adminReassign(staff: Staff, id: string, body: { repId: string; reason: string }) {
    const target = await this.deps.expertsRepository.findById(body.repId);
    if (target === null) throw new NotFoundError('Rep');
    const r = await this.deps.runInTransaction(async (tx) => {
      const lead = await this.deps.bookingsRepository.lockLead(tx, id);
      if (lead === null) throw new NotFoundError('Lead');
      return this.reassign(tx, lead, target, staff, 'ADMIN', body.reason);
    });
    if (r.moved) await this.deps.gens.bumpDays([istDateOf(r.lead.startAt)]).catch(() => undefined);
    return {
      leadId: r.lead.id,
      repId: r.lead.expertId,
      rep: target.displayName,
      vendorId: r.lead.vendorId,
      status: leadStatusOf(r.lead),
    };
  }

  async adminDisputes(q: { status?: string; vendorId?: string; cursor?: string; limit: number }) {
    const rows = await this.deps.bookingsRepository.disputes(
      {
        ...(q.status === undefined ? {} : { status: q.status as 'OPEN' }),
        ...(q.vendorId === undefined ? {} : { vendorId: q.vendorId }),
      },
      q,
    );
    const more = rows.length > q.limit;
    const items = more ? rows.slice(0, q.limit) : rows;
    return {
      items: items.map((d) => ({
        ...this.disputeView(d),
        vendorId: d.vendorId,
        raisedByUserId: d.raisedByUserId,
        reviewerUserId: d.reviewerUserId,
        version: d.version,
      })),
      nextCursor: more ? (items.at(-1)?.id ?? null) : null,
    };
  }

  /** OPEN → UNDER_REVIEW (the desk took it). */
  async reviewDispute(staff: Staff, id: string) {
    const d = await this.deps.runInTransaction(async (tx) => {
      const row = await this.deps.bookingsRepository.lockDispute(tx, id);
      if (row === null) throw new NotFoundError('Dispute');
      if (row.status !== 'OPEN')
        throw new ConflictError('Only an open dispute can be taken for review', {
          details: { reason: 'NOT_OPEN' },
        });
      const saved = await this.deps.bookingsRepository.updateDispute(tx, id, {
        status: 'UNDER_REVIEW',
        reviewerUserId: staff.userId,
      });
      await this.deps.auditService.record(tx, staff, {
        action: 'lead.dispute_review',
        targetType: 'dispute',
        targetId: id,
        after: { status: 'UNDER_REVIEW' },
      });
      return saved;
    });
    return this.disputeView(d);
  }

  /**
   * Manual decision (reason required). ACCEPTED closes the lead and leaves it out of the vendor's SLA
   * rates and funnel; either way the vendor's lead managers are told.
   */
  async decideDispute(
    staff: Staff,
    id: string,
    body: { decision: 'ACCEPTED' | 'REJECTED'; reason: string },
  ) {
    const d = await this.deps.runInTransaction(async (tx) => {
      const row = await this.deps.bookingsRepository.lockDispute(tx, id);
      if (row === null) throw new NotFoundError('Dispute');
      if (row.status !== 'OPEN' && row.status !== 'UNDER_REVIEW')
        throw new ConflictError('This dispute is already decided', {
          details: { reason: 'DECIDED' },
        });
      const now = new Date();
      const saved = await this.deps.bookingsRepository.updateDispute(tx, id, {
        status: body.decision,
        decidedByUserId: staff.userId,
        decidedAt: now,
        decisionNote: body.reason,
      });
      const lead = await this.deps.bookingsRepository.lockLead(tx, row.bookingId);
      if (lead !== null) {
        if (body.decision === 'ACCEPTED')
          await this.deps.bookingsRepository.update(tx, lead.id, {
            disputeAcceptedAt: now,
            ...((OPEN_LEAD as readonly string[]).includes(lead.status)
              ? { status: 'CLOSED', finalAt: now }
              : {}),
          });
        await this.deps.bookingsRepository.addEvent(tx, {
          bookingId: lead.id,
          fromStatus: lead.status,
          toStatus:
            body.decision === 'ACCEPTED' && (OPEN_LEAD as readonly string[]).includes(lead.status)
              ? 'CLOSED'
              : lead.status,
          kind: `DISPUTE_${body.decision}`,
          actorType: 'ADMIN',
          actorId: staff.userId,
        });
      }
      await this.deps.auditService.record(tx, staff, {
        action: 'lead.dispute_decided',
        targetType: 'dispute',
        targetId: id,
        before: { status: row.status },
        after: { status: body.decision, bookingId: row.bookingId },
        reason: body.reason,
      });
      await emitCallEvent(
        tx,
        'vendor.notice.v1',
        {
          vendorId: row.vendorId,
          kind: 'lead_dispute',
          permission: 'vendor_leads.manage',
          ref: row.id,
          key: `lead-dispute:${row.id}:${body.decision}`,
          vars: {
            title: `Dispute on lead ${row.leadNo} ${body.decision === 'ACCEPTED' ? 'accepted' : 'rejected'}`,
            body: body.reason,
            link: '/leads/availability',
          },
        },
        row.id,
      );
      return saved;
    });
    return this.disputeView(d);
  }

  /** SLA board: per vendor (last 30 days), open / due in 30 min / breached / acknowledged in SLA. */
  async slaBoard() {
    const now = new Date();
    const rows = await this.deps.bookingsRepository.slaBoard(
      now,
      new Date(now.getTime() - 30 * 86_400_000),
    );
    const top = rows.slice(0, 50);
    const names = await Promise.all(
      top.map((r) => (r.vendorId === null ? Promise.resolve(null) : this.vendorName(r.vendorId))),
    );
    return top.map((r, i) => {
      const acked = Number(r.acked);
      return {
        vendorId: r.vendorId,
        vendor: r.vendorId === null ? 'FarmX specialists' : (names[i] ?? null),
        open: Number(r.open),
        dueSoon: Number(r.dueSoon),
        breached: Number(r.breached),
        acknowledged: acked,
        slaRate: acked === 0 ? 0 : Math.round((Number(r.ackedInSla) / acked) * 1000) / 10,
      };
    });
  }

  private async vendorName(vendorId: string): Promise<string | null> {
    try {
      return await this.deps.vendorDirectory.name(vendorId);
    } catch {
      return null;
    }
  }
}
