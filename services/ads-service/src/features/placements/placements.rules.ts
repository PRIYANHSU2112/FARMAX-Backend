import type { FillTag, RateCardConfig, Season } from './placements.types.js';

/**
 * Fare engine (guide rule 7, Consolidated Requirements §16). Pure. After the reach step every
 * multiplier is integer hundredths (the rate card allows 2 decimals), so the product is exact:
 *   Bᵣ   = roundHalfUp(base × (reach / 100)^0.8)                      whole rupees
 *   fare = roundHalfUp(clamp(Bᵣ × S × F × L × M, min × Bᵣ, max × Bᵣ))  whole rupees
 */
const REACH_EXPONENT = 0.8;
/** Divisor of a product of four hundredths (S × F × L × M). */
const D4 = 100 ** 4;

/** Whole rupees, half up. */
const roundHalfUp = (value: number): number => Math.floor(value + 0.5);
/** a / b rounded half up, for non-negative integers. */
const divHalfUp = (a: number, b: number): number => Math.floor((2 * a + b) / (2 * b));
/** Multiplier → integer hundredths. */
const hundredths = (multiplier: number): number => Math.round(multiplier * 100);

/** Reach-adjusted base: the base fare is for 100 farms (₹600 × 2.408 → ₹1,445 for 300 farms). */
export const reachBase = (baseFareRupees: number, reachFarms: number): number =>
  roundHalfUp(baseFareRupees * (reachFarms / 100) ** REACH_EXPONENT);

/** Season of one IST day (`YYYY-MM-DD`): the first calendar range holding it, else NORMAL. */
export const seasonOf = (card: RateCardConfig, day: string): Season =>
  card.seasonCalendar.find((range) => range.from <= day && day <= range.to)?.season ?? 'NORMAL';

/**
 * Seat tag counted AFTER taking the seat: (taken + 1) / total, over every mandal of the audience
 * ("8 of 15 sold" → 9/15 = 60 % → Standard). Integer comparison, no float drift.
 */
export const fillBucketOf = (card: RateCardConfig, seatsTaken: number, seatsTotal: number) => {
  const filled = (seatsTaken + 1) * 100;
  const last = card.fillBuckets[card.fillBuckets.length - 1];
  if (last === undefined) throw new Error('rate card has no fill buckets');
  return card.fillBuckets.find((bucket) => filled <= bucket.upToPercent * seatsTotal) ?? last;
};

/** Lead-time multiplier in hundredths: ≥ 21 days 95, under 7 days 110, otherwise 100. */
const leadHundredths = (card: RateCardConfig, leadDays: number): number => {
  if (leadDays >= card.leadTime.earlyDays) return hundredths(card.leadTime.earlyMultiplier);
  if (leadDays < card.leadTime.lateDays) return hundredths(card.leadTime.lateMultiplier);
  return 100;
};

export interface DayFareInput {
  baseFareRupees: number;
  reachFarms: number;
  /** IST day `YYYY-MM-DD`. */
  day: string;
  /** Whole IST calendar days from today to `day`. */
  leadDays: number;
  /** Held + sold seats on that day over the audience mandals, and their total capacity. */
  seatsTaken: number;
  seatsTotal: number;
  /** The day starts within `lastMinute.hours` and a seat is still free. */
  lastMinute: boolean;
}

export interface DayFare {
  day: string;
  reachBase: number;
  season: Season;
  seasonMultiplier: number;
  fillTag: FillTag;
  fillMultiplier: number;
  leadDays: number;
  leadMultiplier: number;
  lastMinute: boolean;
  lastMinuteMultiplier: number;
  floor: number;
  ceiling: number;
  /** Whole rupees, before GST. */
  fare: number;
  /** The band cut the raw product (fare = floor or ceiling). */
  clamped: boolean;
}

export function dayFare(card: RateCardConfig, input: DayFareInput): DayFare {
  const base = reachBase(input.baseFareRupees, input.reachFarms);
  const season = seasonOf(card, input.day);
  const bucket = fillBucketOf(card, input.seatsTaken, input.seatsTotal);
  const s = hundredths(card.seasons[season]);
  const f = hundredths(bucket.multiplier);
  // The last-minute fare REPLACES the lead-time premium: the guide's 1,264 day is a Flex seat
  // tomorrow = 1,445 × 1.25 × 0.70 (with × 1.10 it would be 1,391).
  const l = input.lastMinute ? 100 : leadHundredths(card, input.leadDays);
  const m = input.lastMinute ? hundredths(card.lastMinute.multiplier) : 100;
  const raw = base * s * f * l * m;
  const min = base * hundredths(card.clamp.min) * 100 ** 3;
  const max = base * hundredths(card.clamp.max) * 100 ** 3;
  const kept = Math.min(Math.max(raw, min), max);
  return {
    day: input.day,
    reachBase: base,
    season,
    seasonMultiplier: s / 100,
    fillTag: bucket.tag,
    fillMultiplier: f / 100,
    leadDays: input.leadDays,
    leadMultiplier: l / 100,
    lastMinute: input.lastMinute,
    lastMinuteMultiplier: m / 100,
    floor: divHalfUp(min, D4),
    ceiling: divHalfUp(max, D4),
    fare: divHalfUp(kept, D4),
    clamped: kept !== raw,
  };
}

/** SAC 998365 (sale of advertising space or time), GST 18 %. */
export const ADS_SAC = '998365';

export interface TaxSplit {
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  total: number;
}

/**
 * GST on a taxable value in whole rupees: buyer in the seller's state → CGST + SGST 9 % each,
 * else IGST 18 %. Each part is whole rupees, half up (₹15,568 + 1,401 + 1,401 = ₹18,370).
 */
export function taxFor(taxableRupees: number, buyerState: string, sellerState: string): TaxSplit {
  if (buyerState === sellerState) {
    const half = divHalfUp(taxableRupees * 9, 100);
    return {
      taxable: taxableRupees,
      cgst: half,
      sgst: half,
      igst: 0,
      total: taxableRupees + 2 * half,
    };
  }
  const igst = divHalfUp(taxableRupees * 18, 100);
  return { taxable: taxableRupees, cgst: 0, sgst: 0, igst, total: taxableRupees + igst };
}
