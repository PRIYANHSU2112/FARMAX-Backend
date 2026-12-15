// Pure rules of the booking engine and the vendor lead desk (D-53 step 3 + D-79 P9). No I/O.

/** IST is UTC+05:30 all year (no DST). */
const IST_MS = 330 * 60_000;
const DAY_MS = 86_400_000;

/** UTC instant of IST midnight of `YYYY-MM-DD`. */
export const istDayStart = (date: string): Date => new Date(Date.parse(`${date}T00:00:00.000Z`) - IST_MS);
/** IST calendar day of an instant. */
export const istDateOf = (at: Date): string => new Date(at.getTime() + IST_MS).toISOString().slice(0, 10);
/** 0 = Sunday … 6 = Saturday of an IST day. */
export const istWeekday = (date: string): number => new Date(`${date}T00:00:00.000Z`).getUTCDay();
export const atIst = (date: string, minute: number): Date => new Date(istDayStart(date).getTime() + minute * 60_000);
export const plusDays = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);
/** `HH:mm` of an IST minute-of-day, and back. */
export const hhmm = (minute: number): string => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
export const minuteOf = (t: string): number => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
/** IST minute-of-day of an instant. */
export const istMinute = (at: Date): number => Math.floor(((at.getTime() + IST_MS) % DAY_MS) / 60_000);

const overlaps = (aStart: number, aEnd: number, bStart: number, bEnd: number): boolean => aStart < bEnd && bStart < aEnd;

export interface ExpertDay {
  id: string;
  /** Channels the expert offers (a rule with no channels means all of these). */
  channels: readonly string[];
  maxPerDay: number;
  rules: readonly { weekday: number; startMinute: number; endMinute: number; channels: readonly string[]; validFrom: string | null; validTo: string | null }[];
  breaks: readonly { weekday: number | null; startMinute: number; endMinute: number }[];
  timeOffs: readonly { startAt: Date; endAt: Date }[];
  /** Blocked ranges of the expert's live bookings (unexpired holds included). */
  busy: readonly { start: Date; end: Date }[];
  /** Live + completed bookings already on that IST day (daily cap). */
  bookedThatDay: number;
}

export interface SlotQuery {
  date: string;
  channel: string;
  slotMinutes: number;
  buffer: { before: number; after: number };
  /** now + minimum notice: no slot starts before it. */
  notBefore: Date;
  /** A holiday for the farm's territory (or everywhere) on that date. */
  holiday: boolean;
}

/**
 * Free slot starts of ONE expert on one IST day. A slot is free when it lies inside a weekly rule for
 * the channel, misses every break, and its BLOCKED range (slot ± channel buffers) misses time-off and
 * every live booking's blocked range: the same intervals the exclusion constraint compares.
 */
export function expertSlots(e: ExpertDay, q: SlotQuery): { startAt: Date; endAt: Date }[] {
  if (q.holiday || e.bookedThatDay >= e.maxPerDay || !e.channels.includes(q.channel)) return [];
  const weekday = istWeekday(q.date);
  const out: { startAt: Date; endAt: Date }[] = [];
  const seen = new Set<number>();
  for (const r of e.rules) {
    if (r.weekday !== weekday) continue;
    if ((r.channels.length > 0 && !r.channels.includes(q.channel)) || (r.validFrom !== null && q.date < r.validFrom) || (r.validTo !== null && q.date > r.validTo)) continue;
    for (let m = r.startMinute; m + q.slotMinutes <= r.endMinute; m += q.slotMinutes) {
      if (seen.has(m)) continue;
      if (e.breaks.some((b) => (b.weekday === null || b.weekday === weekday) && overlaps(m, m + q.slotMinutes, b.startMinute, b.endMinute))) continue;
      const startAt = atIst(q.date, m);
      if (startAt < q.notBefore) continue;
      const endAt = new Date(startAt.getTime() + q.slotMinutes * 60_000);
      const bs = startAt.getTime() - q.buffer.before * 60_000;
      const be = endAt.getTime() + q.buffer.after * 60_000;
      if (e.timeOffs.some((t) => overlaps(bs, be, t.startAt.getTime(), t.endAt.getTime()))) continue;
      if (e.busy.some((b) => overlaps(bs, be, b.start.getTime(), b.end.getTime()))) continue;
      seen.add(m);
      out.push({ startAt, endAt });
    }
  }
  return out.sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
}

/** Pooled grid: a slot is open when ≥ 1 eligible expert is free; `expertIds` = who is free then. */
export function poolSlots(experts: readonly ExpertDay[], q: SlotQuery): { startAt: Date; endAt: Date; expertIds: string[] }[] {
  const byStart = new Map<number, { startAt: Date; endAt: Date; expertIds: string[] }>();
  for (const e of experts)
    for (const s of expertSlots(e, q)) {
      const hit = byStart.get(s.startAt.getTime());
      if (hit === undefined) byStart.set(s.startAt.getTime(), { ...s, expertIds: [e.id] });
      else hit.expertIds.push(e.id);
    }
  return [...byStart.values()].sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
}

// ── lead score (D-53 settings `leadScoring`) ──

export interface LeadScoring {
  sqlMin: number;
  mqlMin: number;
  valueBands: [number, number][];
  routingConsentPoints: number;
  intentPoints: number;
  maxIntentPoints: number;
}

export type LeadTier = 'SQL' | 'MQL' | 'ENQUIRY';

/**
 * Score 0–100 with its breakdown. Order value bands (unknown value = 0 points), buying timeframe
 * weight, questions asked (capped), routing consent. Without routing consent the lead is never
 * routed on its score: tier ENQUIRY.
 */
export function leadScore(
  input: { valueRupees: number | null; timeframeWeight: number; intentWeights: readonly number[]; routingConsent: boolean },
  cfg: LeadScoring,
): { score: number; tier: LeadTier; parts: { label: string; points: number }[] } {
  const band = input.valueRupees === null ? undefined : [...cfg.valueBands].sort((a, b) => b[0] - a[0]).find(([min]) => input.valueRupees !== null && input.valueRupees >= min);
  const value = band?.[1] ?? 0;
  const intents = Math.min(cfg.maxIntentPoints, input.intentWeights.reduce((sum, w) => sum + (w > 0 ? w : cfg.intentPoints), 0));
  const consent = input.routingConsent ? cfg.routingConsentPoints : 0;
  const parts = [
    { label: input.valueRupees === null ? 'Order value (not known yet)' : 'Order value', points: value },
    { label: 'Buying timeframe', points: Math.max(0, input.timeframeWeight) },
    { label: 'Questions asked', points: intents },
    { label: 'Routing consent', points: consent },
  ];
  const score = Math.min(100, parts.reduce((sum, p) => sum + p.points, 0));
  const tier: LeadTier = !input.routingConsent ? 'ENQUIRY' : score >= cfg.sqlMin ? 'SQL' : score >= cfg.mqlMin ? 'MQL' : 'ENQUIRY';
  return { score, tier, parts };
}

// ── vendor lead view ──

export const DISPOSITIONS = ['CONVERTED', 'FOLLOW_UP_BOOKED', 'NEEDS_SAMPLE', 'NEEDS_VET', 'PRICE_OBJECTION', 'NOT_REACHABLE', 'NOT_A_FIT'] as const;
export type Disposition = (typeof DISPOSITIONS)[number];

export const LEAD_STATUSES = ['NEW', 'ACKNOWLEDGED', 'CALL_DONE', 'ESCALATED', 'CONVERTED', 'CLOSED'] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];

/** Booking statuses that are leads (a HELD / EXPIRED / RELEASED row never reaches a vendor). */
export const LEAD_BOOKING_STATUSES = ['CONFIRMED', 'ACKNOWLEDGED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'RESCHEDULED', 'NO_SHOW', 'MISSED', 'CLOSED'] as const;
/** Statuses a rep can still work (acknowledge, call, reassign, order). */
export const OPEN_LEAD = ['CONFIRMED', 'ACKNOWLEDGED', 'IN_PROGRESS'] as const;

/** One portal status per booking (CRD §18 lead desk model). */
export function leadStatusOf(b: { status: string; disposition: string | null; slaBreachedAt: Date | null; disputeAcceptedAt: Date | null }): LeadStatus {
  if (b.disputeAcceptedAt !== null) return 'CLOSED';
  if (b.disposition === 'CONVERTED') return 'CONVERTED';
  switch (b.status) {
    case 'CONFIRMED':
      return b.slaBreachedAt === null ? 'NEW' : 'ESCALATED';
    case 'ACKNOWLEDGED':
    case 'IN_PROGRESS':
      return 'ACKNOWLEDGED';
    case 'COMPLETED':
      return 'CALL_DONE';
    default:
      return 'CLOSED';
  }
}

/**
 * After a disposition: NOT_REACHABLE keeps the lead open for another try until `maxAttempts`, then
 * NO_SHOW; every other code closes the call (COMPLETED).
 */
export function afterDisposition(disposition: Disposition, attemptCount: number, maxAttempts: number): 'ACKNOWLEDGED' | 'NO_SHOW' | 'COMPLETED' {
  if (disposition !== 'NOT_REACHABLE') return 'COMPLETED';
  return attemptCount >= maxAttempts ? 'NO_SHOW' : 'ACKNOWLEDGED';
}

/** Farm size band shown to vendors (never the exact flock size or the farm's name). */
export function farmBand(birds: number | null | undefined): string {
  if (birds === null || birds === undefined || birds <= 0) return 'Not stated';
  if (birds < 5_000) return 'Under 5,000 birds';
  if (birds < 20_000) return '5,000 – 20,000 birds';
  if (birds < 50_000) return '20,000 – 50,000 birds';
  return '50,000+ birds';
}

/** `wa.me` deep link (#189): digits only, India by default, a short prefilled greeting. */
export function waLink(phone: string, text: string): string {
  const digits = phone.replace(/\D/g, '');
  const intl = digits.length === 10 ? `91${digits}` : digits;
  return `https://wa.me/${intl}?text=${encodeURIComponent(text)}`;
}

/** CSV cell: quoted when needed; a leading = + - @ is neutralised (spreadsheet formula injection). */
export function csvCell(v: string | number | null): string {
  if (v === null) return '';
  let s = String(v);
  if (/^[=+\-@]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

/** Keyset cursor of the lead queue (score desc, slot asc, id asc). */
export const encodeLeadCursor = (c: { s: number; t: string; i: string }): string => Buffer.from(JSON.stringify(c)).toString('base64url');
export function decodeLeadCursor(raw: string | undefined): { s: number; t: string; i: string } | null {
  if (raw === undefined) return null;
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { s?: unknown; t?: unknown; i?: unknown };
    if (typeof c.s === 'number' && typeof c.t === 'string' && typeof c.i === 'string' && !Number.isNaN(Date.parse(c.t)) && /^[0-9a-f-]{36}$/i.test(c.i)) return { s: c.s, t: c.t, i: c.i };
  } catch {
    /* fall through */
  }
  return null;
}
