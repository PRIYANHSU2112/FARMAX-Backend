import { ConflictError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { SeatKey, SeatRow } from './seats.repository.js';

/** Seats of one day over the audience mandals (fill = taken / total). */
export interface DayLoad {
  day: string;
  taken: number;
  total: number;
  /** A mandal of the audience has no free seat: the day cannot be booked. */
  full: boolean;
}

/**
 * rows → per-day load. `capacity` = the card in force (a row then counts as the card says, never
 * below its taken seats, as the next hold's upsert will set it); null = the rows are already
 * upserted under lock (their capacity is current). A mandal without a row is empty.
 */
export function loadByDay(
  rows: readonly SeatRow[],
  mandalKeys: readonly string[],
  days: readonly string[],
  capacity: number | null,
): Map<string, DayLoad> {
  const byCell = new Map(rows.map((r) => [`${r.day}|${r.mandalKey}`, r]));
  return new Map(
    days.map((day) => {
      let taken = 0;
      let total = 0;
      let full = false;
      for (const mandal of mandalKeys) {
        const row = byCell.get(`${day}|${mandal}`);
        const used = row === undefined ? 0 : row.held + row.sold;
        const cap = capacity === null ? (row?.capacity ?? 0) : Math.max(capacity, used);
        taken += used;
        total += cap;
        if (used >= cap) full = true;
      }
      return [day, { day, taken, total, full }];
    }),
  );
}

/**
 * Seat inventory (guide rule 9: one seat per audience mandal per day). All-or-nothing: a booking
 * holds every (mandal, day) or nothing; the per-day load it returns is read under the row locks,
 * BEFORE this booking's seat, which is what the fill tag prices ((taken + 1) / total).
 */
export class SeatsService {
  constructor(private readonly deps: Pick<Cradle, 'seatsRepository'>) {}

  /** Fill rate (reports / insights features). */
  get reportReads(): Pick<Cradle['seatsRepository'], 'fill'> {
    return this.deps.seatsRepository;
  }

  async hold(
    tx: Tx,
    key: SeatKey,
    mandalKeys: readonly string[],
    days: readonly string[],
    capacity: number,
  ): Promise<Map<string, DayLoad>> {
    const repo = this.deps.seatsRepository;
    const rows = await repo.upsertLocked(tx, key, mandalKeys, days, capacity);
    const load = loadByDay(rows, mandalKeys, days, null);
    const full = [...load.values()].filter((d) => d.full).map((d) => d.day);
    if (full.length > 0)
      throw new ConflictError('Some days have no free seat for this audience', {
        details: { reason: 'SEATS_TAKEN', days: full.sort() },
      });
    const moved = await repo.hold(tx, key, mandalKeys, days);
    if (moved !== mandalKeys.length * days.length)
      throw new ConflictError('Some days have no free seat for this audience', {
        details: { reason: 'SEATS_TAKEN', days: [] },
      });
    return load;
  }

  /** A hold ends (release, expiry, edit) or a held booking is paid (SELL). */
  async move(
    tx: Tx,
    key: SeatKey,
    mandalKeys: readonly string[],
    days: readonly string[],
    step: 'RELEASE_HELD' | 'SELL' | 'RELEASE_SOLD',
  ): Promise<void> {
    if (days.length === 0 || mandalKeys.length === 0) return;
    const repo = this.deps.seatsRepository;
    await repo.lock(tx, key, mandalKeys, days);
    const moved = await repo.move(tx, key, mandalKeys, days, step);
    if (moved !== mandalKeys.length * days.length)
      throw new Error(
        `seat ${step} moved ${String(moved)} of ${String(mandalKeys.length * days.length)} rows`,
      );
  }

  /** Per-day load over a range (calendar, quotes): no lock, so it can be stale by one hold. */
  async load(
    key: SeatKey,
    mandalKeys: readonly string[],
    days: readonly string[],
    capacity: number,
  ): Promise<Map<string, DayLoad>> {
    const sorted = [...days].sort();
    const from = sorted[0];
    const to = sorted.at(-1);
    if (from === undefined || to === undefined) return new Map();
    const rows = await this.deps.seatsRepository.load(key, mandalKeys, from, to);
    return loadByDay(rows, mandalKeys, days, capacity);
  }
}
