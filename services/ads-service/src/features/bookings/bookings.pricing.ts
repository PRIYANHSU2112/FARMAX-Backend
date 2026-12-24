import { type DayFare, type RateCardConfig, dayFare, taxFor } from '../placements/index.js';
import type { DayLoad } from '../seats/index.js';

/**
 * Booking money (pure). Fares and every GST part are whole rupees; the DB keeps paise.
 *   subtotal − launch discount − bonus = taxable;  taxable + GST = total (paid in cash).
 * Launch partner: a % off each day's fare while `launchPartnerUntil` ≥ the day (its own line).
 * Bonus: a pre-GST discount from the wallet's bonus bucket, whole rupees, never more than the
 * amount left after the launch discount, and only after the paid credit is used (D-84).
 */
const IST_OFFSET = '+05:30';
const DAY_MS = 86_400_000;

export interface PricedDay {
  day: string;
  farePaise: bigint;
  discountPaise: bigint;
  breakdown: DayFare;
}

export interface Money {
  subtotalPaise: bigint;
  launchDiscountPaise: bigint;
  bonusUsedPaise: bigint;
  taxablePaise: bigint;
  cgstPaise: bigint;
  sgstPaise: bigint;
  igstPaise: bigint;
  totalPaise: bigint;
}

/** Whole IST days from `now` to the start of `day`. */
export const leadDaysOf = (day: string, now: Date): number => {
  const today = new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
  return Math.round((Date.parse(day) - Date.parse(today)) / DAY_MS);
};

/** The IST midnight that starts `day`. */
export const dayStart = (day: string): Date => new Date(`${day}T00:00:00${IST_OFFSET}`);

export function priceDays(input: {
  card: RateCardConfig;
  baseFareRupees: number;
  reachFarms: number;
  loads: ReadonlyMap<string, DayLoad>;
  days: readonly string[];
  now: Date;
  /** `YYYY-MM-DD` or null. */
  launchPartnerUntil: string | null;
}): PricedDay[] {
  const { card } = input;
  return [...input.days].sort().map((day) => {
    const load = input.loads.get(day) ?? { day, taken: 0, total: 1, full: false };
    const hoursAhead = (dayStart(day).getTime() - input.now.getTime()) / 3_600_000;
    const fare = dayFare(card, {
      baseFareRupees: input.baseFareRupees,
      reachFarms: input.reachFarms,
      day,
      leadDays: leadDaysOf(day, input.now),
      seatsTaken: load.taken,
      seatsTotal: Math.max(load.total, 1),
      lastMinute: hoursAhead <= card.lastMinute.hours,
    });
    const launch =
      input.launchPartnerUntil !== null && day <= input.launchPartnerUntil
        ? Math.min(Math.floor((fare.fare * card.launchPartnerPercent * 2 + 100) / 200), fare.fare)
        : 0;
    return {
      day,
      farePaise: BigInt(fare.fare) * 100n,
      discountPaise: BigInt(launch) * 100n,
      breakdown: fare,
    };
  });
}

type Fares = readonly Pick<PricedDay, 'farePaise' | 'discountPaise'>[];

/** Totals of priced days with this much bonus (capped at what is left to pay). */
export function moneyOf(
  days: Fares,
  bonusAvailablePaise: bigint,
  buyerState: string,
  sellerState: string,
): Money {
  const subtotal = days.reduce((n, d) => n + d.farePaise, 0n);
  const launch = days.reduce((n, d) => n + d.discountPaise, 0n);
  const room = subtotal - launch;
  const bonus = ((bonusAvailablePaise < room ? bonusAvailablePaise : room) / 100n) * 100n;
  const taxable = room - bonus;
  const tax = taxFor(Number(taxable / 100n), buyerState, sellerState);
  return {
    subtotalPaise: subtotal,
    launchDiscountPaise: launch,
    bonusUsedPaise: bonus,
    taxablePaise: taxable,
    cgstPaise: BigInt(tax.cgst) * 100n,
    sgstPaise: BigInt(tax.sgst) * 100n,
    igstPaise: BigInt(tax.igst) * 100n,
    totalPaise: BigInt(tax.total) * 100n,
  };
}

/**
 * What paying takes: from the wallet, the smallest bonus with which the cash is enough (all of it when
 * even that falls short); by card or UPI, a bonus only when no paid credit is left.
 */
export function payingMoney(
  days: Fares,
  wallet: { cashPaise: bigint; bonusPaise: bigint },
  by: 'WALLET' | 'RAZORPAY',
  buyerState: string,
  sellerState: string,
): Money {
  const paidWith = (bonus: bigint) => moneyOf(days, bonus, buyerState, sellerState);
  if (by === 'RAZORPAY') return paidWith(wallet.cashPaise > 0n ? 0n : wallet.bonusPaise);
  const most = paidWith(wallet.bonusPaise);
  if (most.totalPaise > wallet.cashPaise) return most;
  let low = 0n;
  let enough = most.bonusUsedPaise / 100n;
  while (low < enough) {
    const middle = (low + enough) / 2n;
    if (paidWith(middle * 100n).totalPaise <= wallet.cashPaise) enough = middle;
    else low = middle + 1n;
  }
  return paidWith(enough * 100n);
}

/** The GST of a set of money parts. */
export const gstOf = (m: Pick<Money, 'cgstPaise' | 'sgstPaise' | 'igstPaise'>): bigint =>
  m.cgstPaise + m.sgstPaise + m.igstPaise;

/** The invoiced parts of a booking (or what credit notes already took back). */
export interface TaxParts {
  taxablePaise: bigint;
  cgstPaise: bigint;
  sgstPaise: bigint;
  igstPaise: bigint;
}

/**
 * GST of a credit note that was paid at a top-up and so goes back to the wallet as already paid (0 for
 * a booking paid by card: its invoice used none).
 */
export const taxBackOf = (
  parts: TaxParts,
  billed: { advanceTaxPaise: bigint },
  credited: { advanceTaxPaise: bigint },
): bigint => min(gstOf(parts), billed.advanceTaxPaise - credited.advanceTaxPaise);

export interface RefundParts extends TaxParts {
  /** Cash back (= the credit note total, GST included). */
  totalPaise: bigint;
  /** Back to the bonus bucket (never cash). */
  bonusPaise: bigint;
}

/** a × num / den, half up, in whole rupees (paise in, paise out). */
const shareOf = (paise: bigint, num: bigint, den: bigint): bigint =>
  ((paise * num * 2n + den * 100n) / (den * 200n)) * 100n;
const min = (a: bigint, b: bigint) => (a < b ? a : b);

/**
 * The ONE refund calculator (matrix in the D-73 plan). Cumulative: each part is capped by what is
 * still invoiced, and `share: 'REST'` takes exactly the remainder, so many refunds never add up
 * to more (or less) than the invoice. Bonus comes back only on the rows that return it.
 * `exactTotalPaise` (manual credit): the taxable part absorbs rounding so the cash is exact.
 */
export function refundParts(input: {
  billed: TaxParts;
  credited: TaxParts;
  bonusUsedPaise: bigint;
  bonusRefundedPaise: bigint;
  share: { num: bigint; den: bigint } | 'REST';
  withBonus: boolean;
  exactTotalPaise?: bigint;
}): RefundParts {
  const { billed, credited, share } = input;
  const part = (key: keyof TaxParts): bigint => {
    const left = billed[key] - credited[key];
    return share === 'REST' ? left : min(shareOf(billed[key], share.num, share.den), left);
  };
  const parts: TaxParts = {
    taxablePaise: part('taxablePaise'),
    cgstPaise: part('cgstPaise'),
    sgstPaise: part('sgstPaise'),
    igstPaise: part('igstPaise'),
  };
  if (input.exactTotalPaise !== undefined) {
    const tax = parts.cgstPaise + parts.sgstPaise + parts.igstPaise;
    const want = input.exactTotalPaise - tax;
    const left = billed.taxablePaise - credited.taxablePaise;
    parts.taxablePaise = want < 0n ? 0n : min(want, left);
  }
  const bonusLeft = input.bonusUsedPaise - input.bonusRefundedPaise;
  const bonus = !input.withBonus
    ? 0n
    : share === 'REST'
      ? bonusLeft
      : min(shareOf(input.bonusUsedPaise, share.num, share.den), bonusLeft);
  return {
    ...parts,
    totalPaise: parts.taxablePaise + parts.cgstPaise + parts.sgstPaise + parts.igstPaise,
    bonusPaise: bonus,
  };
}
