import { ForbiddenError, NotFoundError, ValidationError } from '@farmx/common/errors';
import { type RunInTransaction, type Tx, isUniqueViolation } from '@farmx/database';

import type { ConsultMode } from '../../adapters/modes.js';

import type { PoolVersion } from '../../adapters/pool.js';
import { type Staff, staffActor } from '../../middleware/guards.js';
import {
  conflict,
  invalid,
  toDate,
  todayIst,
  versionConflict,
  ymd,
} from '../../middleware/http.js';
import type { ConsultationsService } from '../consultations/index.js';
import type { AuditService } from '../audit/index.js';
import type { VetRow, VetsService } from '../vets/index.js';
import type { AvailabilityRepository } from './availability.repository.js';
import {
  type Rule,
  istDateOf,
  ruleCovers,
  ruleProblems,
  toHhmm,
  toMinute,
} from './availability.rules.js';
import type { HolidayInput, RuleInput, TimeOffInput } from './availability.types.js';

const MAX_TIME_OFF_DAYS = 90;
const MAX_TIME_OFF_AHEAD_DAYS = 365;

type Actor = 'STAFF' | 'VET';

const ruleView = (r: Rule) => ({
  weekday: r.weekday,
  start: toHhmm(r.startMinute),
  end: toHhmm(r.endMinute),
  slotMinutes: r.slotMinutes,
  modes: [...r.modes],
  validFrom: r.validFrom,
  validTo: r.validTo,
});

/** Stored rule → engine rule. */
export const toRule = (r: {
  weekday: number;
  startMinute: number;
  endMinute: number;
  slotMinutes: number;
  modes: string[];
  validFrom: Date | null;
  validTo: Date | null;
}): Rule => ({
  weekday: r.weekday,
  startMinute: r.startMinute,
  endMinute: r.endMinute,
  slotMinutes: r.slotMinutes,
  modes: r.modes as Rule['modes'],
  validFrom: r.validFrom === null ? null : ymd(r.validFrom),
  validTo: r.validTo === null ? null : ymd(r.validTo),
});

/**
 * Weekly rules, time off and holidays (D-63 phase 2). Every edit takes an explicit FOR UPDATE on
 * the vet row first (booking paths hold FOR KEY SHARE on it, phase 3), so an edit and a booking
 * really serialize; phase 3 adds the future-bookings check (409 BOOKINGS_AFFECTED) at the marked
 * place. Admins act within their warehouse scope; a vet acts on their own profile. Every write
 * is audited and bumps the farmer pool version after commit.
 */
export class AvailabilityService {
  constructor(
    private readonly deps: {
      availabilityRepository: AvailabilityRepository;
      runInTransaction: RunInTransaction;
      auditService: AuditService;
      vetsService: VetsService;
      poolVersion: PoolVersion;
      consultationsService: ConsultationsService;
    },
  ) {}

  private get repo() {
    return this.deps.availabilityRepository;
  }

  // ── admin (scoped) and doctor (own profile) entry points ──

  async adminGet(staff: Staff, vetId: string) {
    return this.view(await this.deps.vetsService.visibleVet(staff, vetId, 'vets.view'));
  }

  async adminReplace(staff: Staff, vetId: string, ifMatch: number, rules: RuleInput[]) {
    const vet = await this.deps.vetsService.visibleVet(staff, vetId, 'vets.manage');
    return this.replace(staff, 'STAFF', vet, ifMatch, rules);
  }

  async adminAddTimeOff(staff: Staff, vetId: string, input: TimeOffInput) {
    const vet = await this.deps.vetsService.visibleVet(staff, vetId, 'vets.manage');
    return this.addTimeOff(staff, 'STAFF', vet, input);
  }

  async adminDeleteTimeOff(staff: Staff, vetId: string, timeOffId: string) {
    const vet = await this.deps.vetsService.visibleVet(staff, vetId, 'vets.manage');
    return this.deleteTimeOff(staff, 'STAFF', vet, timeOffId);
  }

  async myGet(staff: Staff) {
    return this.view(await this.deps.vetsService.vetOfUser(staff.userId));
  }

  async myReplace(staff: Staff, ifMatch: number, rules: RuleInput[]) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    return this.replace(staff, 'VET', vet, ifMatch, rules);
  }

  async myAddTimeOff(staff: Staff, input: TimeOffInput) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    return this.addTimeOff(staff, 'VET', vet, input);
  }

  async myDeleteTimeOff(staff: Staff, timeOffId: string) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    return this.deleteTimeOff(staff, 'VET', vet, timeOffId);
  }

  // ── holidays ──

  async listHolidays(staff: Staff, from?: string) {
    const scope = staff.access.scope('vets.view');
    const rows = await this.repo.holidays(
      toDate(from ?? todayIst()),
      scope === 'ALL' ? undefined : scope,
    );
    return rows.map((h) => ({ id: h.id, date: ymd(h.date), name: h.name, nodeId: h.nodeId }));
  }

  async createHoliday(staff: Staff, input: HolidayInput) {
    const nodeId = input.nodeId ?? null;
    this.requireHolidayScope(staff, nodeId);
    if (input.date < todayIst()) throw invalid('body.date', 'cannot be in the past');
    try {
      const created = await this.deps.runInTransaction(async (tx) => {
        // Every vet the holiday covers is locked (id order); their consults on that IST day:
        // holds expire, paid / paying → 409 BOOKINGS_AFFECTED.
        const vetIds = await this.deps.vetsService.vetIdsForHoliday(nodeId, tx);
        await this.deps.vetsService.lockManyForUpdate(tx, vetIds);
        for (const vetId of vetIds)
          await this.deps.consultationsService.guardVetChange(
            tx,
            vetId,
            (c) => istDateOf(c.slotStart) === input.date,
          );
        const h = await this.repo.createHoliday(tx, {
          date: toDate(input.date),
          name: input.name,
          nodeId,
          createdBy: staff.userId,
        });
        await this.deps.auditService.record(tx, staffActor(staff), {
          action: 'vet_holiday.created',
          targetType: 'vet_holiday',
          targetId: h.id,
          after: { date: input.date, name: input.name, nodeId },
        });
        return { id: h.id, date: input.date, name: h.name, nodeId };
      });
      await this.deps.poolVersion.bump();
      return created;
    } catch (err) {
      if (isUniqueViolation(err))
        throw conflict('HOLIDAY_EXISTS', `A holiday on ${input.date} already exists here`);
      throw err;
    }
  }

  async deleteHoliday(staff: Staff, id: string) {
    const h = await this.repo.holidayById(id);
    if (h === null) throw new NotFoundError('Holiday');
    this.requireHolidayScope(staff, h.nodeId);
    if (ymd(h.date) < todayIst())
      throw conflict('HOLIDAY_PAST', 'A past holiday cannot be removed');
    await this.deps.runInTransaction(async (tx) => {
      if (!(await this.repo.deleteHoliday(tx, id))) throw new NotFoundError('Holiday');
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: 'vet_holiday.deleted',
        targetType: 'vet_holiday',
        targetId: id,
        before: { date: ymd(h.date), name: h.name, nodeId: h.nodeId },
      });
    });
    await this.deps.poolVersion.bump();
    return { id, deleted: true };
  }

  // ── for the farmer directory (through index.ts) ──

  /** Rules and upcoming time off of many vets (two queries). */
  /**
   * Inside a booking transaction, AFTER the FOR KEY SHARE on the vet row (D-63 #38): does the vet
   * still offer [start, end) in `mode` — weekly rules, no time off, no holiday? A booking that
   * waited for an availability edit sees the committed new rules here (the cached pool may be
   * older), so it can never land outside availability.
   */
  async offersInTx(
    tx: Tx,
    vet: { id: string; nodeId: string | null; modes: readonly string[] },
    slot: { start: Date; end: Date; mode: ConsultMode },
  ): Promise<boolean> {
    const date = istDateOf(slot.start);
    // Sequential: one transaction = one connection.
    if ((await this.repo.overlappingTimeOff(tx, vet.id, slot.start, slot.end)) > 0) return false;
    if ((await this.repo.holidaysOn(tx, toDate(date), vet.nodeId)) > 0) return false;
    const rules = await this.repo.rules(vet.id, tx);
    return ruleCovers(rules.map(toRule), vet.modes as ConsultMode[], {
      start: slot.start,
      end: slot.end,
      mode: slot.mode,
    });
  }

  async forVets(vetIds: readonly string[]) {
    if (vetIds.length === 0)
      return {
        rules: new Map<string, Rule[]>(),
        timeOff: new Map<string, { startsAt: Date; endsAt: Date }[]>(),
      };
    const [rules, timeOff] = await Promise.all([
      this.repo.rulesFor(vetIds),
      this.repo.timeOffFor(vetIds, new Date()),
    ]);
    const ruleMap = new Map<string, Rule[]>();
    for (const r of rules) ruleMap.set(r.vetId, [...(ruleMap.get(r.vetId) ?? []), toRule(r)]);
    const offMap = new Map<string, { startsAt: Date; endsAt: Date }[]>();
    for (const t of timeOff)
      offMap.set(t.vetId, [
        ...(offMap.get(t.vetId) ?? []),
        { startsAt: t.startsAt, endsAt: t.endsAt },
      ]);
    return { rules: ruleMap, timeOff: offMap };
  }

  /** Upcoming holidays (global + every warehouse); the directory picks those of each vet. */
  async upcomingHolidays() {
    return (await this.repo.holidays(toDate(todayIst()))).map((h) => ({
      date: ymd(h.date),
      nodeId: h.nodeId,
    }));
  }

  // ── shared steps ──

  private async view(vet: VetRow) {
    const [rules, version, timeOff, holidays] = await Promise.all([
      this.repo.rules(vet.id),
      this.repo.version(undefined, vet.id),
      this.repo.timeOff(vet.id, new Date()),
      this.repo.holidays(toDate(todayIst()), vet.nodeId === null ? [] : [vet.nodeId]),
    ]);
    return {
      vetId: vet.id,
      version,
      timeZone: 'Asia/Kolkata',
      rules: rules.map((r) => ruleView(toRule(r))),
      timeOff: timeOff.map((t) => ({
        id: t.id,
        startsAt: t.startsAt.toISOString(),
        endsAt: t.endsAt.toISOString(),
        reason: t.reason,
      })),
      holidays: holidays.map((h) => ({
        id: h.id,
        date: ymd(h.date),
        name: h.name,
        nodeId: h.nodeId,
      })),
    };
  }

  private async replace(
    staff: Staff,
    actor: Actor,
    vet: VetRow,
    ifMatch: number,
    input: RuleInput[],
  ) {
    const rules: Rule[] = input.map((r) => ({
      weekday: r.weekday,
      startMinute: toMinute(r.start),
      endMinute: toMinute(r.end),
      slotMinutes: r.slotMinutes,
      modes: r.modes,
      validFrom: r.validFrom ?? null,
      validTo: r.validTo ?? null,
    }));
    const problems = ruleProblems(rules);
    rules.forEach((r, i) => {
      const extra = r.modes.filter((m) => !vet.modes.includes(m));
      if (extra.length > 0)
        problems.push({
          path: `body.rules.${i}.modes`,
          message: `the vet does not offer ${extra.join(', ')}`,
        });
    });
    if (problems.length > 0) throw new ValidationError(problems);
    const result = await this.deps.runInTransaction(async (tx) => {
      await this.deps.vetsService.lockForUpdate(tx, vet.id);
      const current = await this.repo.version(tx, vet.id);
      if (current !== ifMatch) throw versionConflict(current);
      // Future bookings the new rules no longer offer: holds expire, paid / paying → 409
      // BOOKINGS_AFFECTED (under the explicit FOR UPDATE that every booking path waits for).
      await this.deps.consultationsService.guardVetChange(
        tx,
        vet.id,
        (c) => !ruleCovers(rules, vet.modes, { start: c.slotStart, end: c.slotEnd, mode: c.mode }),
      );
      await this.repo.replaceRules(
        tx,
        vet.id,
        rules.map((r) => ({
          vetId: vet.id,
          weekday: r.weekday,
          startMinute: r.startMinute,
          endMinute: r.endMinute,
          slotMinutes: r.slotMinutes,
          modes: [...r.modes],
          validFrom: r.validFrom === null ? null : toDate(r.validFrom),
          validTo: r.validTo === null ? null : toDate(r.validTo),
          createdBy: staff.userId,
        })),
      );
      const version = await this.repo.bumpVersion(tx, vet.id, staff.userId);
      await this.deps.auditService.record(tx, staffActor(staff, actor), {
        action: 'vet_availability.replaced',
        targetType: 'vet_availability',
        targetId: vet.id,
        after: { version, rules: rules.map(ruleView) },
      });
      return version;
    });
    await this.deps.poolVersion.bump();
    return { ...(await this.view(vet)), version: result };
  }

  private async addTimeOff(staff: Staff, actor: Actor, vet: VetRow, input: TimeOffInput) {
    const startsAt = new Date(input.startsAt);
    const endsAt = new Date(input.endsAt);
    const now = Date.now();
    if (endsAt <= startsAt) throw invalid('body.endsAt', 'must be after startsAt');
    if (endsAt.getTime() <= now) throw invalid('body.endsAt', 'must be in the future');
    if (endsAt.getTime() - startsAt.getTime() > MAX_TIME_OFF_DAYS * 86_400_000)
      throw invalid('body.endsAt', `time off is at most ${MAX_TIME_OFF_DAYS} days`);
    if (startsAt.getTime() > now + MAX_TIME_OFF_AHEAD_DAYS * 86_400_000)
      throw invalid('body.startsAt', `must be within ${MAX_TIME_OFF_AHEAD_DAYS} days`);
    const created = await this.deps.runInTransaction(async (tx) => {
      await this.deps.vetsService.lockForUpdate(tx, vet.id);
      // Bookings inside this time off: holds expire, paid / paying → 409 BOOKINGS_AFFECTED.
      await this.deps.consultationsService.guardVetChange(
        tx,
        vet.id,
        (c) => c.slotStart < endsAt && startsAt < c.slotEnd,
      );
      const row = await this.repo.createTimeOff(tx, {
        vetId: vet.id,
        startsAt,
        endsAt,
        reason: input.reason ?? null,
        createdBy: staff.userId,
      });
      await this.deps.auditService.record(tx, staffActor(staff, actor), {
        action: 'vet_time_off.added',
        targetType: 'vet_time_off',
        targetId: row.id,
        after: { vetId: vet.id, startsAt: input.startsAt, endsAt: input.endsAt },
      });
      return {
        id: row.id,
        startsAt: startsAt.toISOString(),
        endsAt: endsAt.toISOString(),
        reason: row.reason,
      };
    });
    await this.deps.poolVersion.bump();
    return created;
  }

  private async deleteTimeOff(staff: Staff, actor: Actor, vet: VetRow, timeOffId: string) {
    const row = await this.repo.timeOffById(timeOffId);
    if (row?.vetId !== vet.id) throw new NotFoundError('Time off');
    if (row.endsAt.getTime() <= Date.now())
      throw conflict('TIME_OFF_PAST', 'Past time off cannot be removed');
    await this.deps.runInTransaction(async (tx) => {
      await this.deps.vetsService.lockForUpdate(tx, vet.id);
      if (!(await this.repo.deleteTimeOff(tx, timeOffId))) throw new NotFoundError('Time off');
      await this.deps.auditService.record(tx, staffActor(staff, actor), {
        action: 'vet_time_off.deleted',
        targetType: 'vet_time_off',
        targetId: timeOffId,
        before: { startsAt: row.startsAt.toISOString(), endsAt: row.endsAt.toISOString() },
      });
    });
    await this.deps.poolVersion.bump();
    return { id: timeOffId, deleted: true };
  }

  /** A global holiday needs GLOBAL `vets.manage`; a warehouse holiday needs it at that warehouse. */
  private requireHolidayScope(staff: Staff, nodeId: string | null): void {
    const ok =
      nodeId === null
        ? staff.access.isGlobal('vets.manage')
        : staff.access.can('vets.manage', nodeId);
    if (!ok) throw new ForbiddenError();
  }
}
