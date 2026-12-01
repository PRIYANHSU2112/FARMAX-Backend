import type { ConsultMode } from '../../adapters/modes.js';
import type { Rule, Slot, SlotContext } from '../availability/index.js';
import { istDateOf, nextSlot } from '../availability/index.js';
import type { OptionSnapshot } from '../options/index.js';
import type { Settings } from '../settings/index.js';
import { badgeOf, ratingOf, verifiedUntilYear } from '../vets/index.js';

/**
 * Pure directory rules (no I/O; unit-tested): the cached pool shape, filters, ranking, cards.
 * Everything in the pool is JSON (dates as ISO strings) because it is cached in Redis.
 */
export interface PoolVet {
  id: string;
  kind: string;
  nodeId: string | null;
  name: string;
  photoUrl: string | null;
  degrees: string[];
  title: string | null;
  specialities: string[];
  languages: string[];
  territoryCodes: string[];
  modes: ConsultMode[];
  registrationNo: string;
  council: string;
  registrationValidTill: string;
  fee: string;
  ratingSum: number;
  ratingCount: number;
  consultCount: number;
  /** vets.version at load time = the fee quote version a hold stores. */
  version: number;
}

export interface Pool {
  loadedAt: string;
  vets: PoolVet[];
  rules: Record<string, Rule[]>;
  timeOff: Record<string, { startsAt: string; endsAt: string }[]>;
  holidays: { date: string; nodeId: string | null }[];
  options: OptionSnapshot;
  settings: Settings;
}

/** The farm a ranking is for (from FarmAccess). */
export interface FarmContext {
  territoryCode: string | null;
  productionTypes: string[];
}

export interface ListFilters {
  language?: string;
  speciality?: string;
  /** A territory code, or "FARM" = the farm's own territory ("West Godavari" chip). */
  territory?: string;
  mode?: ConsultMode;
  q?: string;
}

/** The slot engine input of one pooled vet. */
/** Time a vet is already blocked (consultations; the start is moved back by the buffer). */
export type BusyMap = ReadonlyMap<string, readonly { start: Date; end: Date }[]>;

export const slotContextOf = (
  pool: Pool,
  vet: PoolVet,
  now: Date,
  mode?: ConsultMode,
  busy?: BusyMap,
): SlotContext => ({
  rules: pool.rules[vet.id] ?? [],
  vetModes: vet.modes,
  timeOff: (pool.timeOff[vet.id] ?? []).map((t) => ({
    startsAt: new Date(t.startsAt),
    endsAt: new Date(t.endsAt),
  })),
  holidays: new Set(
    pool.holidays.filter((h) => h.nodeId === null || h.nodeId === vet.nodeId).map((h) => h.date),
  ),
  now,
  minLeadMinutes: pool.settings.minLeadMinutes,
  horizonDays: pool.settings.bookingHorizonDays,
  busy: busy?.get(vet.id) ?? [],
  ...(mode === undefined ? {} : { mode }),
});

export const matches = (vet: PoolVet, f: ListFilters, farm: FarmContext): boolean => {
  if (f.language !== undefined && !vet.languages.includes(f.language)) return false;
  if (f.speciality !== undefined && !vet.specialities.includes(f.speciality)) return false;
  if (f.territory !== undefined) {
    const code = f.territory === 'FARM' ? farm.territoryCode : f.territory;
    if (code === null || !vet.territoryCodes.includes(code)) return false;
  }
  if (f.mode !== undefined && !vet.modes.includes(f.mode)) return false;
  if (f.q !== undefined && !vet.name.toLowerCase().includes(f.q.toLowerCase())) return false;
  return true;
};

/**
 * Best match for the farm: serves the farm's territory (+40), a speciality matching the farm's
 * production types (+30), online now (+20), rating × 4 (≤ 20), consult volume (≤ 10).
 */
export const scoreOf = (
  vet: PoolVet,
  farm: FarmContext,
  options: OptionSnapshot,
  online: ReadonlySet<string> | null,
): number => {
  let score = 0;
  if (farm.territoryCode !== null && vet.territoryCodes.includes(farm.territoryCode)) score += 40;
  const specialityTypes = new Set(
    options.SPECIALITY.filter((o) => vet.specialities.includes(o.code)).flatMap(
      (o) => o.meta.productionTypes ?? [],
    ),
  );
  if (farm.productionTypes.some((t) => specialityTypes.has(t))) score += 30;
  if (online?.has(vet.id) === true) score += 20;
  score += (ratingOf(vet.ratingSum, vet.ratingCount) ?? 0) * 4;
  score += Math.min(vet.consultCount, 500) / 50;
  return Math.round(score * 1000) / 1000;
};

const labelsOf = (options: OptionSnapshot, kind: 'SPECIALITY' | 'LANGUAGE', codes: string[]) =>
  codes.map((code) => ({
    code,
    label: options[kind].find((o) => o.code === code)?.label ?? code,
  }));

/** The vet card of C-21a / C-21b (photo, name, degrees, reg., badge, chips, rating, fee, slot). */
export const cardOf = (
  pool: Pool,
  vet: PoolVet,
  online: ReadonlySet<string> | null,
  now: Date,
  slot: Slot | null,
) => {
  const today = istDateOf(now);
  const rating = ratingOf(vet.ratingSum, vet.ratingCount);
  return {
    vetId: vet.id,
    name: vet.name,
    photoUrl: vet.photoUrl,
    degrees: vet.degrees,
    title: vet.title,
    registration: { council: vet.council, no: vet.registrationNo },
    verifiedUntilYear: verifiedUntilYear(true, vet.registrationValidTill, today),
    badge: badgeOf(rating, vet.consultCount, pool.settings),
    specialities: labelsOf(pool.options, 'SPECIALITY', vet.specialities),
    languages: labelsOf(pool.options, 'LANGUAGE', vet.languages),
    rating,
    reviewCount: vet.ratingCount,
    consultCount: vet.consultCount,
    fee: vet.fee,
    modes: vet.modes,
    online: online === null ? null : online.has(vet.id),
    nextSlot:
      slot === null
        ? null
        : {
            start: slot.start,
            time: slot.time,
            isToday: istDateOf(new Date(slot.start)) === today,
          },
  };
};

/** Ranked, filtered cards with their next slot, plus the keyset of each. */
export const rankedCards = (
  pool: Pool,
  farm: FarmContext,
  filters: ListFilters,
  online: ReadonlySet<string> | null,
  now: Date,
  busy?: BusyMap,
) =>
  pool.vets
    .filter((v) => matches(v, filters, farm))
    .map((v) => ({ v, score: scoreOf(v, farm, pool.options, online) }))
    .sort((a, b) => b.score - a.score || (a.v.id < b.v.id ? -1 : 1))
    .map(({ v, score }) => ({
      score,
      card: cardOf(pool, v, online, now, nextSlot(slotContextOf(pool, v, now, filters.mode, busy))),
    }));

/** Keyset cursor over (score desc, vetId asc). */
export const encodeCursor = (score: number, vetId: string): string =>
  Buffer.from(JSON.stringify([score, vetId])).toString('base64url');

export const decodeCursor = (cursor: string): [number, string] | null => {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    return Array.isArray(v) && typeof v[0] === 'number' && typeof v[1] === 'string'
      ? [v[0], v[1]]
      : null;
  } catch {
    return null;
  }
};
