/** D-79 P7 vendor stock views: pure rules (tested in tests/unit/vendorstock.rules.test.ts). */

export const DAY_MS = 86_400_000;
/** Shelf life left at or under these percentages: RED, AMBER (else GREEN). */
export const RED_PCT = 25;
export const AMBER_PCT = 50;
/** Without a shelf-life length (no mfg date, no SKU shelf life): days left at or under these. */
export const RED_DAYS = 90;
export const AMBER_DAYS = 180;
/** A bin not scanned for this long is "stale" (cycle-count window). */
export const CYCLE_DAYS = 30;
/** Day-150 alert = this many days before the SOR return window (same as the W19.06 job). */
export const DUE_BEFORE_DAYS = 30;
/** A consignment received within this many days carries the "new" flag. */
export const NEW_DAYS = 7;
/** Weekly off-take = sales of the last 4 weeks / 4. */
export const OFFTAKE_WEEKS = 4;
/** Synchronous export cap (rows). */
export const EXPORT_MAX = 5_000;

export type Tier = 'GREEN' | 'AMBER' | 'RED' | 'EXPIRED';

export const istToday = (now = Date.now()): string => new Date(now + 19_800_000).toISOString().slice(0, 10);
export const dayMs = (d: string | Date): number => (typeof d === 'string' ? Date.parse(d.slice(0, 10)) : Date.parse(d.toISOString().slice(0, 10)));
export const plusDays = (d: string | Date, n: number): string => new Date(dayMs(d) + n * DAY_MS).toISOString().slice(0, 10);

/**
 * Traffic light of one batch on `today` (IST date). A batch is valid through its expiry date
 * (EXPIRED from the day after). Shelf-life % uses mfg → expiry, else the SKU's shelf life; with
 * neither, days left decide. Unknown expiry → null tier (opening balances).
 */
export const tierOf = (o: { expiry: string | null; mfg: string | null; shelfLifeMonths: number | null; today: string }) => {
  if (o.expiry === null) return { tier: null, daysLeft: null, leftPct: null };
  const daysLeft = Math.round((dayMs(o.expiry) - dayMs(o.today)) / DAY_MS);
  const total = o.mfg !== null ? (dayMs(o.expiry) - dayMs(o.mfg)) / DAY_MS : o.shelfLifeMonths !== null ? o.shelfLifeMonths * 30.44 : null;
  const leftPct = total === null || total <= 0 ? null : Math.max(0, Math.min(100, Math.round((daysLeft / total) * 100)));
  const tier: Tier =
    daysLeft < 0
      ? 'EXPIRED'
      : leftPct === null
        ? daysLeft <= RED_DAYS
          ? 'RED'
          : daysLeft <= AMBER_DAYS
            ? 'AMBER'
            : 'GREEN'
        : leftPct <= RED_PCT
          ? 'RED'
          : leftPct <= AMBER_PCT
            ? 'AMBER'
            : 'GREEN';
  return { tier, daysLeft, leftPct };
};

/**
 * One consignment line's share of batch-wide totals (one vendor, every warehouse), first in first
 * out by receipt: `before` = units of the same batch received earlier. `removed` = units no longer
 * in stock (sold, returned, written off, transferred out of FarmX) — never less than sold.
 */
export const lineSplit = (o: { received: number; before: number; sold: number; settled: number; removed: number }) => {
  const share = (total: number) => Math.min(Math.max(total - o.before, 0), o.received);
  const sold = share(o.sold);
  const settled = Math.min(share(o.settled), sold);
  const removed = Math.max(share(o.removed), sold);
  return { sold, settled, unsold: o.received - removed, gone: removed - sold };
};

/** The four portal states of one line (units); flagged = expired / RED / past day 150 / held stock. */
export const positionOf = (o: { sold: number; settled: number; unsold: number; flaggedAll: boolean; held: number }) => {
  const flagged = o.flaggedAll ? o.unsold : Math.min(o.unsold, o.held);
  return { settled: o.settled, soldNotSettled: o.sold - o.settled, unsoldInDate: o.unsold - flagged, flagged };
};

/**
 * FEFO projection for the batches of one SKU at one node: demand until each batch's expiry =
 * weekly off-take × weeks left, taken from the earliest batches first; what a batch cannot sell
 * by its expiry is its projected write-off (units). Batches without expiry never write off.
 */
export const projectWriteOff = <K>(batches: readonly { key: K; expiry: string | null; units: number }[], weekly: number, today: string): Map<K, number> => {
  const out = new Map<K, number>();
  const sorted = [...batches].sort((a, b) => (a.expiry ?? '9999').localeCompare(b.expiry ?? '9999'));
  let cum = 0;
  for (const b of sorted) {
    cum += b.units;
    if (b.expiry === null) {
      out.set(b.key, 0);
      continue;
    }
    const weeksLeft = Math.max(0, (dayMs(b.expiry) - dayMs(today)) / DAY_MS / 7);
    out.set(b.key, Math.min(Math.max(Math.round(cum - weekly * weeksLeft), 0), b.units));
  }
  return out;
};

/** Indian financial-year quarter of an IST date: label + last day (Q1 = Apr–Jun). */
export const fyQuarter = (today: string) => {
  const [y, m] = [Number(today.slice(0, 4)), Number(today.slice(5, 7))];
  const fy = m >= 4 ? y : y - 1;
  const q = m >= 4 ? Math.floor((m - 4) / 3) + 1 : 4;
  const endMonth = ((q * 3 + 3 - 1) % 12) + 1; // Q1 → 6, Q2 → 9, Q3 → 12, Q4 → 3
  const endYear = q === 4 ? fy + 1 : fy;
  const end = new Date(Date.UTC(endYear, endMonth, 0)).toISOString().slice(0, 10);
  return { label: `Q${String(q)} FY ${String(fy)}-${String((fy + 1) % 100).padStart(2, '0')}`, end };
};

/**
 * Storage accrued on one SOR lot past its return window + grace (same rule as the daily charge:
 * rate × units per day). Estimate from today's units; the charges themselves are in vendor-service.
 */
export const storageAccrual = (o: { dueOn: string; today: string; graceDays: number; units: number; ratePaisePerUnitDay: number }): number => {
  const days = Math.round((dayMs(o.today) - dayMs(o.dueOn)) / DAY_MS) - o.graceDays;
  return days > 0 && o.ratePaisePerUnitDay > 0 ? days * o.units * o.ratePaisePerUnitDay : 0;
};

export const rupees = (paise: number | bigint): string => (Number(paise) / 100).toFixed(2);
export const money = (units: number, price: string | number | null): string => (units * Number(price ?? 0)).toFixed(2);

export type Responsibility = 'VENDOR' | 'FARMX' | 'CARRIER';

/** What the incident does to the vendor's money (shown in the portal). */
export const settlementEffect = (r: Responsibility, o: { freight: string; fee: string }): string =>
  r === 'VENDOR'
    ? `Your cost: return freight Rs ${o.freight} or destruction fee Rs ${o.fee}, recovered through the return's debit note or the write-off`
    : r === 'FARMX'
      ? 'FarmX bears this loss: you are paid for these units'
      : 'Claimed from the carrier: no change to your payout';

/** Bin colour for the vendor's own stock in it (worst state wins); other bins are blank. */
export const binState = (o: { quarantined: number; tiers: readonly (Tier | null)[] }): 'GREEN' | 'AMBER' | 'RED' | 'QUARANTINE' =>
  o.quarantined > 0 ? 'QUARANTINE' : o.tiers.some((t) => t === 'RED' || t === 'EXPIRED') ? 'RED' : o.tiers.includes('AMBER') ? 'AMBER' : 'GREEN';

/** D-79 P8: the deepest liquidation ladder tier a batch has reached by days left (null = not on the ladder). */
export const ladderStepOf = (daysLeft: number | null, tiers: readonly { tier: number; daysToExpiry: number; discountPct: number }[]): { step: number; discountPct: number } | null => {
  if (daysLeft === null || daysLeft < 0) return null;
  const hit = tiers.filter((t) => daysLeft <= t.daysToExpiry).sort((a, b) => b.tier - a.tier)[0];
  return hit === undefined ? null : { step: hit.tier, discountPct: hit.discountPct };
};
