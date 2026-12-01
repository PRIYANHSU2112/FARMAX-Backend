import { NotFoundError } from '@farmx/common/errors';
import type { RunInTransaction, Tx } from '@farmx/database';

import type { FarmAccess } from '../../adapters/farm-access.js';
import { type Farmer, type Staff, staffActor } from '../../middleware/guards.js';
import { addDays, conflict, invalid, toDate, todayIst, ymd } from '../../middleware/http.js';
import type { AuditService } from '../audit/index.js';
import type { PrescriptionsService } from '../prescriptions/index.js';
import type { SettingsService } from '../settings/index.js';
import type { VetsService } from '../vets/index.js';
import type { CourseRow, WithdrawalsRepository } from './withdrawals.repository.js';
import { courseState } from './withdrawals.rules.js';

export interface WithdrawalListQuery {
  farmId?: string;
  open?: boolean;
  cursor?: string;
  limit: number;
}

/** Days a dose may be logged late, and how long a long-safe course stays on the tracker. */
const LATE_DOSE_DAYS = 7;
const KEEP_SAFE_DAYS = 14;
const LOOKBACK_DAYS = 180;
const ACTIVE = new Set(['IN_WITHDRAWAL', 'ENDS_TOMORROW']);

/**
 * Withdrawal tracker (D-63 phase 6; Figma C-20b). One course per Rx line × flock, created in the
 * issue transaction. Safe dates = last dose + egg / meat days (IST); logged doses move them. Share
 * = a 14-day public SAFE_DATES link (no farm or farmer data on it). The prescriber logs clearance.
 */
export class WithdrawalsService {
  constructor(
    private readonly deps: {
      withdrawalsRepository: WithdrawalsRepository;
      runInTransaction: RunInTransaction;
      prescriptionsService: PrescriptionsService;
      vetsService: VetsService;
      settingsService: SettingsService;
      auditService: AuditService;
      farmAccess: FarmAccess;
    },
  ) {}

  private get repo() {
    return this.deps.withdrawalsRepository;
  }

  // ── admin ──

  /** GET /admin/vet/withdrawals: courses of every farm with their safe dates (0 days = no date). */
  async adminList(q: WithdrawalListQuery) {
    const rows = await this.repo.adminList({
      ...(q.farmId === undefined ? {} : { farmId: q.farmId }),
      ...(q.open === undefined ? {} : { open: q.open }),
      ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
      take: q.limit + 1,
    });
    const page = rows.slice(0, q.limit);
    const doses = await this.repo.doseDates(page.map((c) => c.id));
    const today = todayIst();
    return {
      items: page.map((c) => {
        const state = courseState(
          {
            plannedStart: ymd(c.plannedStart),
            startedOn: c.startedOn === null ? null : ymd(c.startedOn),
            durationDays: c.durationDays,
            eggDays: c.eggDays,
            meatDays: c.meatDays,
            doseDates: (doses.get(c.id) ?? []).map(ymd),
            cleared: c.clearanceLoggedAt !== null,
          },
          today,
        );
        return {
          id: c.id,
          rxId: c.rxId,
          rxNo: c.rxNo,
          farmId: c.farmId,
          shedName: c.shedName,
          birdType: c.birdType,
          birdCount: c.birdCount,
          productName: c.productName,
          plannedStart: ymd(c.plannedStart),
          startedOn: c.startedOn === null ? null : ymd(c.startedOn),
          durationDays: c.durationDays,
          eggDays: c.eggDays,
          meatDays: c.meatDays,
          safeEggDate: c.eggDays === 0 ? null : state.eggSafeOn,
          safeMeatDate: c.meatDays === 0 ? null : state.meatSafeOn,
          clearanceLoggedAt: c.clearanceLoggedAt?.toISOString() ?? null,
          createdAt: c.createdAt.toISOString(),
        };
      }),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  // ── from prescriptions (issue transaction) ──

  async createForRxInTx(
    tx: Tx,
    rx: { id: string; rxNo: string | null; farmId: string; issuedAt: Date | null },
    items: readonly {
      id: string;
      productName: string;
      durationDays: number;
      withdrawalEggDays: number;
      withdrawalMeatDays: number;
    }[],
    flocks: readonly {
      shedId: string;
      flockId: string;
      shedName: string;
      birdType: string;
      affectedCount: number;
    }[],
  ): Promise<void> {
    const start = toDate(todayIst(rx.issuedAt ?? new Date()));
    await this.repo.createMany(
      tx,
      items.flatMap((i) =>
        flocks.map((f) => ({
          rxId: rx.id,
          rxItemId: i.id,
          rxNo: rx.rxNo ?? '',
          farmId: rx.farmId,
          shedId: f.shedId,
          flockId: f.flockId,
          shedName: f.shedName,
          birdType: f.birdType,
          birdCount: f.affectedCount,
          productName: i.productName,
          plannedStart: start,
          durationDays: i.durationDays,
          eggDays: i.withdrawalEggDays,
          meatDays: i.withdrawalMeatDays,
        })),
      ),
    );
  }

  // ── farmer (C-20b) ──

  /** GET /withdrawals?farmId: banner + cards (active first, then recently safe). */
  async list(farmer: Farmer, farmId: string) {
    await this.deps.farmAccess.require(farmer.userId, farmId, 'read');
    const today = todayIst();
    const rows = await this.repo.ofFarm(farmId, new Date(Date.now() - LOOKBACK_DAYS * 86_400_000));
    const cards = (await this.cards(rows, today)).filter(
      (c) => ACTIVE.has(c.status) || c.allSafeOn >= addDays(today, -KEEP_SAFE_DAYS),
    );
    cards.sort(
      (a, b) =>
        Number(ACTIVE.has(b.status)) - Number(ACTIVE.has(a.status)) ||
        a.allSafeOn.localeCompare(b.allSafeOn),
    );
    const active = cards.filter((c) => ACTIVE.has(c.status));
    return {
      banner: { count: active.length, shedNames: [...new Set(active.map((c) => c.shedName))] },
      cards,
    };
  }

  /** POST /withdrawals/{id}/start {date?}: the course started (idempotent; the first start wins). */
  async start(farmer: Farmer, id: string, date: string | undefined) {
    await this.owned(farmer, id, 'write');
    const day = this.doseDay(date);
    await this.deps.runInTransaction(async (tx) => {
      await this.repo.setStarted(tx, id, toDate(day));
    });
    return this.card(id);
  }

  /** POST /withdrawals/{id}/doses {date?}: one dose per day (double tap = replay); moves the safe dates. */
  async logDose(farmer: Farmer, id: string, date: string | undefined) {
    await this.owned(farmer, id, 'write');
    const day = this.doseDay(date);
    await this.deps.runInTransaction(async (tx) => {
      const c = await this.repo.lock(tx, id);
      if (c === null) throw new NotFoundError('Withdrawal course');
      const done = (await this.repo.doseDates([id], tx)).get(id) ?? [];
      if (done.some((d) => ymd(d) === day)) return;
      if (done.length >= c.durationDays)
        throw conflict('COURSE_COMPLETE', `All ${String(c.durationDays)} doses are logged`);
      if (c.startedOn === null) await this.repo.setStarted(tx, id, toDate(day));
      else if (day < ymd(c.startedOn))
        throw invalid('body.date', 'a dose cannot be before the course start');
      await this.repo.addDose(tx, id, toDate(day), farmer.userId);
    });
    return this.card(id);
  }

  /** POST /withdrawals/share {farmId, courseIds[]}: "Share safe dates with egg trader". */
  async share(farmer: Farmer, input: { farmId: string; courseIds: string[] }) {
    await this.deps.farmAccess.require(farmer.userId, input.farmId, 'read');
    const rows = await this.repo.byIds(input.courseIds);
    if (rows.length !== input.courseIds.length || rows.some((r) => r.farmId !== input.farmId))
      throw invalid('body.courseIds', 'every course must belong to this farm');
    const s = await this.deps.settingsService.snapshot();
    const link = await this.deps.prescriptionsService.createSafeDatesLink(
      input.farmId,
      input.courseIds,
      farmer.userId,
      s.withdrawalShareDays,
    );
    const cards = await this.cards(rows, todayIst());
    const lines = cards.map(
      (c) => `${c.shedName}: eggs from ${c.eggSafeOn}, meat from ${c.meatSafeOn}`,
    );
    return {
      url: link.url,
      expiresAt: link.expiresAt.toISOString(),
      whatsappText: `Safe dates (FarmX Vet): ${lines.join('; ')}. Details: ${link.url}`,
    };
  }

  /** GET /vet/public/safe-dates/{token}: sheds, medicine and safe dates only (no farm / farmer data). */
  async publicSafeDates(token: string) {
    const link = await this.deps.prescriptionsService.resolveSafeDatesLink(token);
    if (link === null) throw new NotFoundError('Link');
    const rows = (await this.repo.byIds(link.courseIds)).filter((r) => r.farmId === link.farmId);
    const cards = await this.cards(rows, todayIst());
    return {
      generatedOn: todayIst(),
      courses: cards.map((c) => ({
        shedName: c.shedName,
        birdType: c.birdType,
        birdCount: c.birdCount,
        product: c.product,
        rxNo: c.rxNo,
        status: c.status,
        lastDoseOn: c.lastDoseOn,
        eggSafeOn: c.eggSafeOn,
        meatSafeOn: c.meatSafeOn,
      })),
    };
  }

  // ── doctor ──

  /** POST /doctor/withdrawals/{id}/clearance {note}: the prescriber certifies clearance (once). */
  async clearance(staff: Staff, id: string, note: string) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const c = await this.repo.byId(id);
    const rx = c === null ? null : await this.deps.prescriptionsService.rxById(c.rxId);
    if (c === null || rx?.vetId !== vet.id) throw new NotFoundError('Withdrawal course');
    const state = (await this.cards([c], todayIst()))[0];
    if (state !== undefined && todayIst() <= state.lastDoseOn)
      throw conflict('COURSE_RUNNING', `The last dose is on ${state.lastDoseOn}`);
    await this.deps.runInTransaction(async (tx) => {
      if ((await this.repo.clear(tx, id, staff.userId, note.trim())).count === 0)
        throw conflict('ALREADY_CLEARED', 'Clearance is already logged');
      await this.deps.auditService.record(tx, staffActor(staff, 'VET'), {
        action: 'withdrawal.clearance',
        targetType: 'withdrawal_course',
        targetId: id,
        farmId: c.farmId,
        after: { rxId: c.rxId, flockId: c.flockId },
      });
    });
    return this.card(id);
  }

  // ── shared ──

  private doseDay(date: string | undefined): string {
    const today = todayIst();
    const day = date ?? today;
    if (day > today) throw invalid('body.date', 'cannot be in the future');
    if (day < addDays(today, -LATE_DOSE_DAYS))
      throw invalid('body.date', `at most ${String(LATE_DOSE_DAYS)} days back`);
    return day;
  }

  private async owned(farmer: Farmer, id: string, mode: 'read' | 'write'): Promise<CourseRow> {
    const c = await this.repo.byId(id);
    if (c === null) throw new NotFoundError('Withdrawal course');
    try {
      await this.deps.farmAccess.require(farmer.userId, c.farmId, mode);
    } catch (err) {
      if (err instanceof NotFoundError) throw new NotFoundError('Withdrawal course');
      throw err;
    }
    return c;
  }

  private async card(id: string) {
    const c = await this.repo.byId(id);
    if (c === null) throw new NotFoundError('Withdrawal course');
    const [card] = await this.cards([c], todayIst());
    if (card === undefined) throw new NotFoundError('Withdrawal course');
    return card;
  }

  private async cards(rows: readonly CourseRow[], today: string) {
    const doses = await this.repo.doseDates(rows.map((r) => r.id));
    return rows.map((r) => {
      const s = courseState(
        {
          plannedStart: ymd(r.plannedStart),
          startedOn: r.startedOn === null ? null : ymd(r.startedOn),
          durationDays: r.durationDays,
          eggDays: r.eggDays,
          meatDays: r.meatDays,
          doseDates: (doses.get(r.id) ?? []).map(ymd),
          cleared: r.clearanceLoggedAt !== null,
        },
        today,
      );
      return {
        courseId: r.id,
        status: s.status,
        shedName: r.shedName,
        birdCount: r.birdCount,
        birdType: r.birdType,
        product: r.productName,
        rxId: r.rxId,
        rxNo: r.rxNo,
        startedOn: r.startedOn === null ? null : ymd(r.startedOn),
        courseDay: s.courseDay,
        dosesLogged: s.dosesLogged,
        loggedToday: s.lastLoggedDose === today,
        eggSafeOn: s.eggSafeOn,
        eggDaysRemaining: s.eggDaysRemaining,
        meatSafeOn: s.meatSafeOn,
        meatDaysRemaining: s.meatDaysRemaining,
        plannedLastDose: s.plannedLastDose,
        lastDoseOn: s.lastDoseOn,
        clearanceText:
          r.clearanceLoggedAt === null
            ? null
            : `Vet clearance logged on ${todayIst(r.clearanceLoggedAt)}`,
        allSafeOn: s.allSafeOn,
      };
    });
  }
}
