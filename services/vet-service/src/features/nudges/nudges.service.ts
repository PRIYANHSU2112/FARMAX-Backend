import type { FarmAccess } from '../../adapters/farm-access.js';
import type { Farmer } from '../../middleware/guards.js';
import { invalid, ymd } from '../../middleware/http.js';
import type { DispensingService } from '../dispensing/index.js';
import type { LabsService } from '../labs/index.js';
import type { PrescriptionsService } from '../prescriptions/index.js';
import type { RepeatsService } from '../repeats/index.js';
import type { SettingsService } from '../settings/index.js';
import type { NudgesRepository } from './nudges.repository.js';
import type { NudgeType } from './nudges.types.js';

export interface Nudge {
  id: string;
  type: NudgeType;
  title: string;
  body: string;
  action: Record<string, unknown>;
  at: string | null;
}

/**
 * Reminder pop-up on app open (D-63 phase 6; screen 19): unbought Rx (≥ 6 h, not auto-repeat),
 * auto-repeat cycles open for payment, vet-requested lab tests awaiting consent. Follow-up reminders are
 * Future. "Not now" hides a reminder for good; snooze hides it until a time.
 */
export class NudgesService {
  constructor(
    private readonly deps: {
      nudgesRepository: NudgesRepository;
      prescriptionsService: PrescriptionsService;
      dispensingService: DispensingService;
      repeatsService: RepeatsService;
      labsService: LabsService;
      settingsService: SettingsService;
      farmAccess: FarmAccess;
    },
  ) {}

  /** GET /me/nudges?farmId. */
  async list(farmer: Farmer, farmId: string) {
    await this.deps.farmAccess.require(farmer.userId, farmId, 'read');
    const [rx, cycles, labs] = await Promise.all([
      this.deps.prescriptionsService.unboughtCandidates(farmId),
      this.deps.repeatsService.openCyclesForFarm(farmId),
      this.deps.labsService.consentRequests(farmId),
    ]);
    const bought = await this.deps.dispensingService.anyDispensed(rx.map((r) => r.id));
    const items: Nudge[] = [
      ...rx
        .filter((r) => !bought.has(r.id))
        .map((r) => ({
          id: `rx-${r.id}`,
          type: 'RX_UNBOUGHT' as const,
          title: `Prescription ${r.rxNo ?? ''} is not bought yet`,
          body: 'Your vet prescribed medicines for your flock. Add them to the cart to start the course on time.',
          action: { type: 'ADD_TO_CART', rxId: r.id },
          at: r.issuedAt?.toISOString() ?? null,
        })),
      ...cycles.map((c) => ({
        id: `cycle-${c.id}`,
        type: 'REPEAT_CYCLE_DUE' as const,
        title: `Auto-repeat cycle ${String(c.cycleNo)} is due on ${ymd(c.dueOn)}`,
        body: 'Pay before the cut-off to get this delivery; unpaid cycles are skipped with no penalty.',
        action: {
          type: 'PAY_CYCLE',
          planId: c.planId,
          cycleNo: c.cycleNo,
          cutoffAt: c.cutoffAt.toISOString(),
        },
        at: c.dueOn.toISOString(),
      })),
      ...labs.map((l) => ({
        id: `lab-${l.bookingId}`,
        type: 'LAB_CONSENT' as const,
        title: `Your vet requested ${l.tests.join(', ')}`,
        body: 'Approve to book the sample pickup, or decline.',
        action: {
          type: 'LAB_CONSENT',
          bookingId: l.bookingId,
          consentExpiresAt: l.consentExpiresAt,
        },
        at: l.createdAt.toISOString(),
      })),
    ];
    const hidden = await this.deps.nudgesRepository.hidden(
      farmer.userId,
      items.map((i) => i.id),
      new Date(),
    );
    const visible = items.filter((i) => !hidden.has(i.id));
    return { count: visible.length, items: visible };
  }

  /** POST /me/nudges/{id}/dismiss: hidden for good (idempotent). */
  async dismiss(farmer: Farmer, id: string) {
    await this.deps.nudgesRepository.upsert(farmer.userId, id, null);
    return { id, dismissed: true, until: null };
  }

  /** POST /me/nudges/{id}/snooze {until}: hidden until then (≤ nudgeSnoozeMaxDays). */
  async snooze(farmer: Farmer, id: string, until: Date) {
    const s = await this.deps.settingsService.snapshot();
    const now = Date.now();
    if (until.getTime() <= now) throw invalid('body.until', 'must be in the future');
    if (until.getTime() > now + s.nudgeSnoozeMaxDays * 86_400_000)
      throw invalid('body.until', `at most ${String(s.nudgeSnoozeMaxDays)} days ahead`);
    await this.deps.nudgesRepository.upsert(farmer.userId, id, until);
    return { id, dismissed: false, until: until.toISOString() };
  }
}
