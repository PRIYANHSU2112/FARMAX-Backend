import { NotFoundError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { type RunInTransaction, isUniqueViolation } from '@farmx/database';

import type { FarmAccess } from '../../adapters/farm-access.js';
import { allowedFrom } from '../../adapters/transitions.js';
import { type Farmer, farmerActor } from '../../middleware/guards.js';
import {
  addDays,
  conflict,
  invalid,
  toDate,
  todayIst,
  versionConflict,
  ymd,
} from '../../middleware/http.js';
import { type AuditService, SYSTEM } from '../audit/index.js';
import type { IdempotencyService } from '../idempotency/index.js';
import type { FlocksRepository } from './flocks.repository.js';
import { ageOn, buildTrend, dateProblem, deltaOf } from './flocks.rules.js';
import { FLOCK_TRANSITIONS, SHED_TRANSITIONS } from './flocks.transitions.js';
import type {
  AdjustmentInput,
  FlockClose,
  FlockInput,
  FlockStatus,
  FlockUpdate,
  ShedInput,
  ShedStatus,
  ShedUpdate,
} from './flocks.types.js';

type ShedRow = NonNullable<Awaited<ReturnType<FlocksRepository['shedById']>>>;
type FlockRow = NonNullable<Awaited<ReturnType<FlocksRepository['flockById']>>>;
type AdjustmentRow = NonNullable<Awaited<ReturnType<FlocksRepository['adjustmentById']>>>;

const shedView = (s: ShedRow) => {
  const flock = s.flocks[0];
  return {
    id: s.id,
    farmId: s.farmId,
    name: s.name,
    housing: s.housing,
    capacity: s.capacity,
    status: s.status,
    version: s.version,
    activeFlock:
      flock === undefined
        ? null
        : { id: flock.id, birdType: flock.birdType, currentCount: flock.currentCount },
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
  };
};

/** The day a flock's age is shown for: today while ACTIVE, else the (IST) day it was closed. */
const ageDay = (f: FlockRow, today: string): string =>
  f.status === 'ACTIVE' || f.closedAt === null ? today : todayIst(f.closedAt);

const flockView = (f: FlockRow, today: string) => {
  const age = ageOn(ymd(f.placedOn), f.ageAtPlacementDays, ageDay(f, today));
  return {
    id: f.id,
    shedId: f.shedId,
    shedName: f.shed.name,
    farmId: f.farmId,
    birdType: f.birdType,
    breed: f.breed,
    placedOn: ymd(f.placedOn),
    ageAtPlacementDays: f.ageAtPlacementDays,
    ageDays: age.ageDays,
    ageWeek: age.ageWeek,
    initialStrength: f.initialStrength,
    currentCount: f.currentCount,
    /** Fixed-scale decimal string (never a float). */
    avgWeightKg: f.avgWeightKg === null ? null : f.avgWeightKg.toFixed(3),
    weighedOn: f.weighedOn === null ? null : ymd(f.weighedOn),
    status: f.status,
    closedAt: f.closedAt?.toISOString() ?? null,
    version: f.version,
    updatedAt: f.updatedAt.toISOString(),
  };
};

const adjustmentView = (a: AdjustmentRow, currentCount: number | null) => ({
  id: a.id,
  flockId: a.flockId,
  effectiveDate: ymd(a.effectiveDate),
  type: a.type,
  delta: a.delta,
  correctsType: a.correctsType,
  correctsAdjustmentId: a.correctsAdjustmentId,
  reason: a.reason,
  source: a.source,
  createdAt: a.createdAt.toISOString(),
  /** Live bird count right after this entry (list views: null). */
  currentCount,
});

const flockClosed = () =>
  conflict('FLOCK_CLOSED', 'This flock is closed; it takes no more changes');

/**
 * Sheds → flocks → bird-count ledger (D-63 rev 2/3/5). Rules that matter:
 * - Every call proves the caller may act for the row's STORED farm (FarmAccess) → else 404.
 * - The live count changes only through a ledger entry (one conditional UPDATE + insert in the
 *   same transaction); corrections are new rows with a reason + audit, never overwrites.
 * - Placement takes FOR KEY SHARE on the shed; archive / deactivate take an explicit FOR UPDATE.
 */
export class FlocksService {
  constructor(
    private readonly deps: {
      flocksRepository: FlocksRepository;
      runInTransaction: RunInTransaction;
      auditService: AuditService;
      idempotencyService: IdempotencyService;
      farmAccess: FarmAccess;
      logger: Logger;
    },
  ) {}

  private get repo() {
    return this.deps.flocksRepository;
  }

  // ── sheds ──

  async listSheds(farmer: Farmer, farmId: string, status?: ShedStatus) {
    await this.deps.farmAccess.require(farmer.userId, farmId);
    return (await this.repo.shedsOfFarm(farmId, status)).map(shedView);
  }

  async createShed(farmer: Farmer, farmId: string, input: ShedInput) {
    await this.deps.farmAccess.require(farmer.userId, farmId, 'write');
    try {
      return await this.deps.runInTransaction(async (tx) => {
        const shed = await this.repo.createShed(tx, {
          farmId,
          name: input.name,
          housing: input.housing ?? 'OTHER',
          capacity: input.capacity ?? null,
          createdBy: farmer.userId,
        });
        await this.deps.auditService.record(tx, farmerActor(farmer), {
          action: 'shed.created',
          targetType: 'shed',
          targetId: shed.id,
          farmId,
          after: shedView(shed),
        });
        return shedView(shed);
      });
    } catch (err) {
      if (isUniqueViolation(err))
        throw conflict('SHED_NAME_TAKEN', `This farm already has a shed named "${input.name}"`);
      throw err;
    }
  }

  async updateShed(farmer: Farmer, shedId: string, version: number, input: ShedUpdate) {
    const shed = await this.ownedShed(farmer, shedId, 'write');
    if (shed.status === 'ARCHIVED')
      throw conflict('SHED_ARCHIVED', 'An archived shed cannot be changed');
    const statusChange = input.status !== undefined && input.status !== shed.status;
    try {
      return await this.deps.runInTransaction(async (tx) => {
        if (statusChange) {
          // Explicit FOR UPDATE: a placement (FOR KEY SHARE) cannot slip in between.
          await this.repo.lockShedForUpdate(tx, shedId);
          if (input.status === 'INACTIVE' && (await this.repo.activeFlockCount(tx, shedId)) > 0)
            throw conflict('SHED_HAS_FLOCK', 'Close the flock in this shed before deactivating it');
        }
        const ok = await this.repo.updateShed(
          tx,
          shedId,
          version,
          statusChange && input.status !== undefined
            ? allowedFrom(SHED_TRANSITIONS, input.status)
            : undefined,
          {
            ...(input.name === undefined ? {} : { name: input.name }),
            ...(input.housing === undefined ? {} : { housing: input.housing }),
            ...(input.capacity === undefined ? {} : { capacity: input.capacity }),
            ...(statusChange && input.status !== undefined ? { status: input.status } : {}),
          },
        );
        const after = await this.repo.shedById(shedId, tx);
        if (after === null) throw new NotFoundError('Shed');
        if (!ok) {
          if (after.version !== version) throw versionConflict(after.version);
          throw conflict(
            'INVALID_TRANSITION',
            `A ${after.status} shed cannot become ${input.status}`,
          );
        }
        await this.deps.auditService.record(tx, farmerActor(farmer), {
          action: 'shed.updated',
          targetType: 'shed',
          targetId: shedId,
          farmId: shed.farmId,
          before: shedView(shed),
          after: shedView(after),
        });
        return shedView(after);
      });
    } catch (err) {
      if (isUniqueViolation(err))
        throw conflict('SHED_NAME_TAKEN', `This farm already has a shed named "${input.name}"`);
      throw err;
    }
  }

  async archiveShed(farmer: Farmer, shedId: string) {
    const shed = await this.ownedShed(farmer, shedId, 'write');
    return this.deps.runInTransaction(async (tx) => {
      const status = await this.repo.lockShedForUpdate(tx, shedId);
      if (status === null) throw new NotFoundError('Shed');
      if (status === 'ARCHIVED') throw conflict('SHED_ARCHIVED', 'This shed is already archived');
      if ((await this.repo.activeFlockCount(tx, shedId)) > 0)
        throw conflict('SHED_HAS_FLOCK', 'Close the flock in this shed before archiving it');
      await this.repo.archiveShed(tx, shedId, allowedFrom(SHED_TRANSITIONS, 'ARCHIVED'));
      const after = await this.repo.shedById(shedId, tx);
      if (after === null) throw new NotFoundError('Shed');
      await this.deps.auditService.record(tx, farmerActor(farmer), {
        action: 'shed.archived',
        targetType: 'shed',
        targetId: shedId,
        farmId: shed.farmId,
        before: { status },
        after: { status: after.status },
      });
      return shedView(after);
    });
  }

  // ── flocks ──

  async listFlocks(farmer: Farmer, farmId: string, status?: FlockStatus) {
    await this.deps.farmAccess.require(farmer.userId, farmId);
    const today = todayIst();
    return (await this.repo.flocksOfFarm(farmId, status)).map((f) => flockView(f, today));
  }

  async getFlock(farmer: Farmer, flockId: string) {
    return flockView(await this.ownedFlock(farmer, flockId, 'read'), todayIst());
  }

  async placeFlock(farmer: Farmer, shedId: string, input: FlockInput) {
    const shed = await this.ownedShed(farmer, shedId, 'write');
    const today = todayIst();
    if (input.placedOn > today) throw invalid('body.placedOn', 'cannot be in the future');
    if (input.weighedOn !== undefined && input.weighedOn !== null) {
      const problem = dateProblem(input.weighedOn, input.placedOn, today);
      if (problem !== null) throw invalid('body.weighedOn', problem);
    }
    try {
      return await this.deps.runInTransaction(async (tx) => {
        const status = await this.repo.lockShedForKeyShare(tx, shedId);
        if (status !== 'ACTIVE')
          throw conflict('SHED_NOT_ACTIVE', 'Flocks can only be placed in an active shed');
        const flock = await this.repo.createFlock(tx, {
          shedId,
          farmId: shed.farmId,
          birdType: input.birdType,
          breed: input.breed ?? null,
          placedOn: toDate(input.placedOn),
          ageAtPlacementDays: input.ageAtPlacementDays ?? 0,
          initialStrength: input.initialStrength,
          currentCount: input.initialStrength,
          avgWeightKg: input.avgWeightKg ?? null,
          weighedOn:
            input.weighedOn === undefined || input.weighedOn === null
              ? null
              : toDate(input.weighedOn),
          createdBy: farmer.userId,
        });
        await this.deps.auditService.record(tx, farmerActor(farmer), {
          action: 'flock.placed',
          targetType: 'flock',
          targetId: flock.id,
          farmId: shed.farmId,
          after: flockView(flock, today),
        });
        return flockView(flock, today);
      });
    } catch (err) {
      if (isUniqueViolation(err))
        throw conflict('SHED_OCCUPIED', 'This shed already has an active flock; close it first');
      throw err;
    }
  }

  async updateFlock(farmer: Farmer, flockId: string, version: number, input: FlockUpdate) {
    const flock = await this.ownedFlock(farmer, flockId, 'write');
    if (flock.status !== 'ACTIVE') throw flockClosed();
    const today = todayIst();
    if (input.weighedOn !== undefined && input.weighedOn !== null) {
      const problem = dateProblem(input.weighedOn, ymd(flock.placedOn), today);
      if (problem !== null) throw invalid('body.weighedOn', problem);
    }
    return this.deps.runInTransaction(async (tx) => {
      const ok = await this.repo.updateFlock(tx, flockId, version, {
        ...(input.breed === undefined ? {} : { breed: input.breed }),
        ...(input.avgWeightKg === undefined ? {} : { avgWeightKg: input.avgWeightKg }),
        ...(input.weighedOn === undefined
          ? {}
          : { weighedOn: input.weighedOn === null ? null : toDate(input.weighedOn) }),
      });
      const after = await this.repo.flockById(flockId, tx);
      if (after === null) throw new NotFoundError('Flock');
      if (!ok) {
        if (after.status !== 'ACTIVE') throw flockClosed();
        throw versionConflict(after.version);
      }
      await this.deps.auditService.record(tx, farmerActor(farmer), {
        action: 'flock.updated',
        targetType: 'flock',
        targetId: flockId,
        farmId: flock.farmId,
        before: flockView(flock, today),
        after: flockView(after, today),
      });
      return flockView(after, today);
    });
  }

  async closeFlock(farmer: Farmer, flockId: string, input: FlockClose) {
    const flock = await this.ownedFlock(farmer, flockId, 'write');
    const today = todayIst();
    return this.deps.runInTransaction(async (tx) => {
      const ok = await this.repo.closeFlock(
        tx,
        flockId,
        input.status,
        allowedFrom(FLOCK_TRANSITIONS, input.status),
      );
      if (!ok) throw conflict('FLOCK_CLOSED', 'This flock is already closed');
      const after = await this.repo.flockById(flockId, tx);
      if (after === null) throw new NotFoundError('Flock');
      await this.deps.auditService.record(tx, farmerActor(farmer), {
        action: 'flock.closed',
        targetType: 'flock',
        targetId: flockId,
        farmId: flock.farmId,
        before: { status: flock.status },
        after: { status: after.status, currentCount: after.currentCount },
        reason: input.reason ?? null,
      });
      return flockView(after, today);
    });
  }

  // ── bird-count ledger ──

  /**
   * One ledger entry (Idempotency-Key required). The count UPDATE takes the flock row lock, so
   * entries of one flock serialize; the day-unique MORTALITY row makes a second "deaths today"
   * a 409 USE_CORRECTION; a backdated loss may not leave any earlier day below 0 birds.
   */
  async adjust(farmer: Farmer, flockId: string, key: string, input: AdjustmentInput) {
    const flock = await this.ownedFlock(farmer, flockId, 'write');
    if (flock.status !== 'ACTIVE') throw flockClosed();
    const today = todayIst();
    const problem = dateProblem(input.effectiveDate, ymd(flock.placedOn), today);
    if (problem !== null) throw invalid('body.effectiveDate', problem);
    if (input.type === 'CORRECTION' && input.correctsAdjustmentId !== undefined) {
      const target = await this.repo.adjustmentById(input.correctsAdjustmentId);
      if (target?.flockId !== flockId)
        throw invalid('body.correctsAdjustmentId', 'is not an entry of this flock');
      if (target.type !== input.correctsType)
        throw invalid('body.correctsType', `must be ${target.type} (the corrected entry's type)`);
      if (ymd(target.effectiveDate) !== input.effectiveDate)
        throw invalid(
          'body.effectiveDate',
          `must be ${ymd(target.effectiveDate)} (the corrected entry's date)`,
        );
    }
    const delta = deltaOf(input);
    try {
      return await this.deps.idempotencyService.run(
        { userId: farmer.userId, routeId: 'flock.adjust', key, request: { flockId, ...input } },
        201,
        async (tx) => {
          const counts = await this.repo.applyDelta(tx, flockId, delta);
          if (counts === null) {
            const now = await this.repo.flockById(flockId, tx);
            if (now?.status !== 'ACTIVE') throw flockClosed();
            throw conflict('COUNT_BELOW_ZERO', `Only ${now.currentCount} birds are in this flock`, {
              currentCount: now.currentCount,
            });
          }
          const row = await this.repo.insertAdjustment(tx, {
            flockId,
            effectiveDate: toDate(input.effectiveDate),
            type: input.type,
            delta,
            correctsType: input.type === 'CORRECTION' ? (input.correctsType ?? null) : null,
            correctsAdjustmentId: input.correctsAdjustmentId ?? null,
            reason: input.reason ?? null,
            source: 'FARMER',
            actorUserId: farmer.userId,
          });
          if (delta < 0 && input.effectiveDate < today) {
            const lowest = await this.repo.minRunningDelta(tx, flockId);
            if (counts.initialStrength + lowest < 0)
              throw conflict(
                'COUNT_BELOW_ZERO',
                'This entry would leave fewer than 0 birds on an earlier day',
              );
          }
          if (input.type === 'CORRECTION')
            await this.deps.auditService.record(tx, farmerActor(farmer), {
              action: 'flock.count_corrected',
              targetType: 'flock_adjustment',
              targetId: row.id,
              farmId: flock.farmId,
              after: {
                delta,
                correctsType: input.correctsType,
                effectiveDate: input.effectiveDate,
              },
              reason: input.reason ?? null,
            });
          return adjustmentView(row, counts.currentCount);
        },
      );
    } catch (err) {
      if (isUniqueViolation(err)) {
        const existing = await this.repo.mortalityOn(flockId, toDate(input.effectiveDate));
        throw conflict(
          'USE_CORRECTION',
          `Deaths for ${input.effectiveDate} are already logged; send a CORRECTION instead`,
          { adjustmentId: existing?.id ?? null },
        );
      }
      throw err;
    }
  }

  async listAdjustments(farmer: Farmer, flockId: string, q: { cursor?: string; limit: number }) {
    await this.ownedFlock(farmer, flockId, 'read');
    const rows = await this.repo.adjustments(flockId, q.cursor, q.limit + 1);
    const items = rows.slice(0, q.limit).map((a) => adjustmentView(a, null));
    return {
      items,
      nextCursor: rows.length > q.limit ? (items.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  /** Eggs collected on one day (create, or overwrite with If-Match). */
  async putProduction(
    farmer: Farmer,
    flockId: string,
    date: string,
    eggsCollected: number,
    ifMatch: number | undefined,
  ) {
    const flock = await this.ownedFlock(farmer, flockId, 'write');
    if (flock.status !== 'ACTIVE') throw flockClosed();
    const problem = dateProblem(date, ymd(flock.placedOn), todayIst());
    if (problem !== null) throw invalid('params.date', problem);
    const day = toDate(date);
    const birds = flock.initialStrength + (await this.repo.deltaUntil(flockId, day));
    if (eggsCollected > birds)
      throw invalid(
        'body.eggsCollected',
        `cannot be more than the ${birds} birds alive on ${date}`,
      );
    try {
      return await this.deps.runInTransaction(async (tx) => {
        const existing = await this.repo.productionOn(flockId, day, tx);
        if (existing === null) {
          if (ifMatch !== undefined) throw versionConflict(null);
          await this.repo.createProduction(tx, {
            flockId,
            date: day,
            eggsCollected,
            updatedBy: farmer.userId,
          });
        } else {
          if (ifMatch === undefined) throw versionConflict(existing.version);
          const ok = await this.repo.updateProduction(tx, flockId, day, ifMatch, {
            eggsCollected,
            updatedBy: farmer.userId,
          });
          if (!ok) throw versionConflict(existing.version);
        }
        const row = await this.repo.productionOn(flockId, day, tx);
        if (row === null) throw new NotFoundError('Production log');
        return {
          flockId,
          date,
          eggsCollected: row.eggsCollected,
          birdsAlive: birds,
          henDayPct: birds > 0 ? Math.round((row.eggsCollected / birds) * 1000) / 10 : null,
          version: row.version,
          updatedAt: row.updatedAt.toISOString(),
        };
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw versionConflict(0);
      throw err;
    }
  }

  /** C-21c chart: deaths + mortality % per day and hen-day %, counts as of each date. */
  async trend(farmer: Farmer, flockId: string, days: number) {
    return this.trendOf(await this.ownedFlock(farmer, flockId, 'read'), days);
  }

  /** For other features (vet workspace): the trend of a flock the caller already may see. */
  async trendFor(flockId: string, days: number) {
    const flock = await this.repo.flockById(flockId);
    if (flock === null) throw new NotFoundError('Flock');
    return this.trendOf(flock, days);
  }

  /** D-81 vet app: views of many flocks (any status). */
  async viewsFor(ids: readonly string[]) {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const today = todayIst();
    return (await this.repo.flocksByIds(unique)).map((f) => flockView(f, today));
  }

  /** D-81 vet app: active flocks of many farms (patients list). */
  async activeViewsOfFarms(farmIds: readonly string[]) {
    if (farmIds.length === 0) return [];
    const today = todayIst();
    return (await this.repo.activeOfFarms(farmIds)).map((f) => flockView(f, today));
  }

  /** D-81 vet app: active flocks of a farm, full view (patient record). */
  async activeViewsOfFarm(farmId: string) {
    const today = todayIst();
    return (await this.repo.flocksOfFarm(farmId, 'ACTIVE')).map((f) => flockView(f, today));
  }

  /**
   * D-81 vet app: the last `days` days of many flocks (oldest first) in two grouped reads. Birds at
   * the start of a day = the count at its end − that day's ledger delta, walking back from the
   * cached count (the ledger is the truth; the nightly reconcile keeps the cache equal to it).
   */
  async appTrends(ids: readonly string[], days: number) {
    const out = new Map<string, { date: string; deaths: number; birds: number; eggs?: number }[]>();
    const unique = [...new Set(ids)];
    if (unique.length === 0) return out;
    const today = todayIst();
    const flocks = await this.repo.flocksByIds(unique);
    if (flocks.length === 0) return out;
    const ends = new Map(flocks.map((f) => [f.id, ageDay(f, today)]));
    const from = [...ends.values()].reduce((a, b) => (a < b ? a : b));
    const start = toDate(addDays(from, -(days - 1)));
    const [ledger, eggs] = await Promise.all([
      this.repo.ledgerOf(unique, start),
      this.repo.productionOf(unique, start),
    ]);
    for (const f of flocks) {
      const to = ends.get(f.id) ?? today;
      const first = addDays(to, -(days - 1));
      const placed = ymd(f.placedOn);
      const mine = new Map(ledger.filter((l) => l.flockId === f.id).map((l) => [l.date, l]));
      const eggsOn = new Map(
        eggs.filter((e) => e.flockId === f.id).map((e) => [ymd(e.date), e.eggsCollected]),
      );
      let count = f.currentCount;
      for (const l of mine.values()) if (l.date > to) count -= l.delta;
      const rows: { date: string; deaths: number; birds: number; eggs?: number }[] = [];
      for (let d = to; d >= first && d >= placed; d = addDays(d, -1)) {
        const l = mine.get(d);
        const birds = count - (l?.delta ?? 0);
        const e = eggsOn.get(d);
        rows.unshift({
          date: d,
          deaths: l?.deaths ?? 0,
          birds,
          ...(e === undefined ? {} : { eggs: e }),
        });
        count = birds;
      }
      out.set(f.id, rows);
    }
    return out;
  }

  /** For other features: one flock's view (prescription flock snapshot, any status). */
  async viewFor(flockId: string) {
    const flock = await this.repo.flockById(flockId);
    return flock === null ? null : flockView(flock, todayIst());
  }

  private async trendOf(flock: FlockRow, days: number) {
    const flockId = flock.id;
    const to = ageDay(flock, todayIst());
    const placedOn = ymd(flock.placedOn);
    const earliest = addDays(to, -(days - 1));
    const from = earliest < placedOn ? placedOn : earliest;
    const [deltaBefore, ledger, eggs] = await Promise.all([
      this.repo.deltaBefore(flockId, toDate(from)),
      this.repo.ledgerDays(flockId, toDate(from), toDate(to)),
      this.repo.production(flockId, toDate(from), toDate(to)),
    ]);
    const trend = buildTrend({
      from,
      to,
      initialStrength: flock.initialStrength,
      deltaBefore,
      days: ledger,
      eggs: new Map(eggs.map((e) => [ymd(e.date), e.eggsCollected])),
    });
    return {
      flockId,
      shedName: flock.shed.name,
      birdType: flock.birdType,
      from,
      to,
      ...trend,
    };
  }

  /**
   * Nightly: the cached count of every ACTIVE flock must equal initialStrength + Σ ledger delta.
   * Each flock is checked under FOR UPDATE (adjustments queue behind it); drift is logged as an
   * error, audited, and the cache is rebuilt from the ledger (the ledger is the truth).
   */
  async reconcileAll(): Promise<{ checked: number; fixed: number; failed: number }> {
    const { runInTransaction, logger, auditService } = this.deps;
    let after: string | null = null;
    let checked = 0;
    let fixed = 0;
    let failed = 0;
    for (;;) {
      const ids = await this.repo.activeFlockIdsAfter(after, 200);
      if (ids.length === 0) break;
      for (const { id } of ids) {
        checked += 1;
        try {
          const drift = await runInTransaction(async (tx) => {
            const row = await this.repo.lockFlockForUpdate(tx, id);
            if (row === null) return false;
            const expected = row.initialStrength + (await this.repo.sumDelta(tx, id));
            if (expected === row.currentCount) return false;
            logger.error(
              { flockId: id, cached: row.currentCount, ledger: expected },
              'flock count drift: cache rebuilt from the ledger',
            );
            await this.repo.setCount(tx, id, expected);
            await auditService.record(tx, SYSTEM, {
              action: 'flock.count_reconciled',
              targetType: 'flock',
              targetId: id,
              before: { currentCount: row.currentCount },
              after: { currentCount: expected },
            });
            return true;
          });
          if (drift) fixed += 1;
        } catch (err) {
          failed += 1;
          logger.error({ err, flockId: id }, 'flock reconcile failed');
        }
      }
      after = ids.at(-1)?.id ?? null;
    }
    return { checked, fixed, failed };
  }

  // ── ownership (farm security) ──

  // ── for other features (through index.ts) ──

  /**
   * An ACTIVE flock of a farm the caller was ALREADY authorised for (consultations): the child-id
   * rule → another farm's / a closed flock is 422. Returns the frozen snapshot a consult keeps.
   */
  async snapshotFor(farmId: string, flockId: string, path = 'body.flockId') {
    const f = await this.repo.flockById(flockId);
    if (f?.farmId !== farmId) throw invalid(path, 'is not a flock of this farm');
    if (f.status !== 'ACTIVE') throw invalid(path, 'is not an active flock');
    const v = flockView(f, todayIst());
    return {
      shedId: v.shedId,
      flockId: v.id,
      snapshot: {
        shedName: v.shedName,
        birdType: v.birdType,
        currentCount: v.currentCount,
        ageDays: v.ageDays,
      },
    };
  }

  /** Active flocks of an authorised farm ("Ask a vet about this order" flock picker). */
  async activeOfFarm(farmId: string) {
    const today = todayIst();
    return (await this.repo.flocksOfFarm(farmId, 'ACTIVE')).map((f) => {
      const v = flockView(f, today);
      return {
        flockId: v.id,
        shedName: v.shedName,
        birds: v.currentCount,
        ageDays: v.ageDays,
        birdType: v.birdType,
      };
    });
  }

  /** The shed, after proving the caller may act for its STORED farm; else 404 "Shed". */
  private async ownedShed(farmer: Farmer, id: string, mode: 'read' | 'write') {
    const shed = await this.repo.shedById(id);
    if (shed === null) throw new NotFoundError('Shed');
    await this.requireFarm(farmer, shed.farmId, mode, 'Shed');
    return shed;
  }

  private async ownedFlock(farmer: Farmer, id: string, mode: 'read' | 'write') {
    const flock = await this.repo.flockById(id);
    if (flock === null) throw new NotFoundError('Flock');
    await this.requireFarm(farmer, flock.farmId, mode, 'Flock');
    return flock;
  }

  /** Another farm's row answers 404 under the ROW's name, exactly like a missing one. */
  private async requireFarm(
    farmer: Farmer,
    farmId: string,
    mode: 'read' | 'write',
    resource: string,
  ): Promise<void> {
    try {
      await this.deps.farmAccess.require(farmer.userId, farmId, mode);
    } catch (err) {
      if (err instanceof NotFoundError) throw new NotFoundError(resource);
      throw err;
    }
  }
}
