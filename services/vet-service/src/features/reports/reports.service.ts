import { metric, pct } from '@farmx/common/metrics';
import { type StatsRange, istRange } from '@farmx/common/stats';

import type { Staff } from '../../middleware/guards.js';
import { addDays, invalid, todayIst } from '../../middleware/http.js';
import type { ConsultationsService } from '../consultations/index.js';
import type { DispensingService } from '../dispensing/index.js';
import type { PrescriptionsService } from '../prescriptions/index.js';
import type { ReviewsService } from '../reviews/index.js';
import { ratingOf } from '../vets/index.js';
import type { VetsService } from '../vets/index.js';

const MAX_DAYS = 366;

/** IST calendar days `from`..`to` (inclusive) → [start, end) instants. */
const period = (from: string, to: string) => {
  const start = new Date(`${from}T00:00:00+05:30`);
  const end = new Date(new Date(`${to}T00:00:00+05:30`).getTime() + 86_400_000);
  if (end <= start) throw invalid('query.to', 'must be on or after from');
  if (end.getTime() - start.getTime() > MAX_DAYS * 86_400_000)
    throw invalid('query.to', `at most ${String(MAX_DAYS)} days`);
  return { start, end };
};

/**
 * Admin reports (D-63 phase 8): vet performance, a vet's fee statement (fixed fee only, never
 * linked to products; payouts are Future), antimicrobial use by molecule (FR-RX-15). Read-only,
 * computed from the owning features on request.
 */
export class ReportsService {
  constructor(
    private readonly deps: {
      consultationsService: ConsultationsService;
      dispensingService: DispensingService;
      prescriptionsService: PrescriptionsService;
      reviewsService: ReviewsService;
      vetsService: VetsService;
    },
  ) {}

  /**
   * D-76 #62 (GET /admin/vet/metrics): consultations COMPLETED in the range (by booking time) that
   * ended in a prescription; prescriptions issued in the range with anything bought or in checkout.
   */
  async metrics(range: StatsRange) {
    const { gte, lt } = istRange(range);
    const [consults, issued] = await Promise.all([
      this.deps.consultationsService.completedIds(gte, lt),
      this.deps.prescriptionsService.issuedIds(gte, lt),
    ]);
    const [withRx, bought] = await Promise.all([
      this.deps.prescriptionsService.consultsWithRx(consults),
      this.deps.dispensingService.anyDispensed(issued),
    ]);
    return {
      from: range.from,
      to: range.to,
      metrics: [
        metric('consultToRx', 'PCT', pct(withRx, consults.length)),
        metric('rxToCart', 'PCT', pct(bought.size, issued.length)),
        metric('consults', 'COUNT', consults.length),
        metric('prescriptions', 'COUNT', issued.length),
      ],
      asOf: new Date().toISOString(),
    };
  }

  /** GET /reports/vet-performance?from&to: the vets the staff may see (warehouse admins: their own). */
  async vetPerformance(staff: Staff, q: { from: string; to: string }) {
    return this.performance(q, await this.deps.vetsService.scopedVetIds(staff, 'vets.view'));
  }

  private async performance(
    q: { from: string; to: string },
    allowed: readonly string[] | undefined,
  ) {
    const { start, end } = period(q.from, q.to);
    const [consults, rx, reviews] = await Promise.all([
      this.deps.consultationsService.statsByVet(start, end),
      this.deps.prescriptionsService.issuedByVet(start, end),
      this.deps.reviewsService.statsByVet(start, end),
    ]);
    const vetIds = [
      ...new Set([...consults.map((c) => c.vetId), ...rx.keys(), ...reviews.keys()]),
    ].filter((id) => id !== '' && (allowed === undefined || allowed.includes(id)));
    const vets = await this.deps.vetsService.briefs(vetIds);
    const count = (vetId: string, status: string) =>
      consults.find((c) => c.vetId === vetId && c.status === status)?.count ?? 0;
    return {
      from: q.from,
      to: q.to,
      vets: vetIds
        .map((id) => {
          const v = vets.get(id);
          const completed = count(id, 'COMPLETED');
          return {
            vetId: id,
            name: v?.name ?? null,
            completed,
            noShowVet: count(id, 'NO_SHOW_VET'),
            noShowFarmer: count(id, 'NO_SHOW_FARMER'),
            cancelledByVet: count(id, 'CANCELLED_BY_VET'),
            cancelledByFarmer: count(id, 'CANCELLED_BY_FARMER'),
            fees: consults.find((c) => c.vetId === id && c.status === 'COMPLETED')?.fees ?? '0.00',
            prescriptions: rx.get(id) ?? 0,
            reviews: reviews.get(id)?.reviews ?? 0,
            periodRating: reviews.get(id)?.avgRating ?? null,
            overallRating: v === undefined ? null : ratingOf(v.ratingSum, v.ratingCount),
            /** Future (nightly reply-time rollup). */
            replyTimeMinutes: null,
          };
        })
        .sort((a, b) => b.completed - a.completed),
    };
  }

  /** GET /vet/doctor/me/stats?from&to: the signed-in vet's own numbers (default: the last 30 IST days). */
  async myStats(staff: Staff, q: { from?: string; to?: string }) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const to = q.to ?? todayIst();
    const from = q.from ?? addDays(to, -29);
    const perf = await this.performance({ from, to }, [vet.id]);
    const mine = perf.vets.find((v) => v.vetId === vet.id);
    return {
      from,
      to,
      completed: mine?.completed ?? 0,
      noShowVet: mine?.noShowVet ?? 0,
      noShowFarmer: mine?.noShowFarmer ?? 0,
      cancelledByVet: mine?.cancelledByVet ?? 0,
      fees: mine?.fees ?? '0.00',
      prescriptions: mine?.prescriptions ?? 0,
      reviews: mine?.reviews ?? 0,
      periodRating: mine?.periodRating ?? null,
      overallRating: ratingOf(vet.ratingSum, vet.ratingCount),
      /** Future (nightly reply-time rollup). */
      replyTimeMinutes: null,
    };
  }

  /** GET /reports/fee-statement?vetId&from&to: completed consults × fixed fee. */
  async feeStatement(staff: Staff, q: { vetId: string; from: string; to: string }) {
    const { start, end } = period(q.from, q.to);
    const vet = await this.deps.vetsService.visibleVet(staff, q.vetId, 'vets.view');
    const lines = await this.deps.consultationsService.completedOfVet(q.vetId, start, end);
    return {
      vetId: q.vetId,
      name: vet.name,
      from: q.from,
      to: q.to,
      consults: lines.length,
      total: lines.reduce((s, l) => s + Number(l.fee), 0).toFixed(2),
      lines,
      /** Future: payouts (read-only statement now). */
      payoutStatus: null,
    };
  }

  /** GET /reports/antimicrobial-use?from&to. */
  async antimicrobialUse(staff: Staff, q: { from: string; to: string }) {
    const { start, end } = period(q.from, q.to);
    const vetIds = await this.deps.vetsService.scopedVetIds(staff, 'vets.view');
    return {
      from: q.from,
      to: q.to,
      ...(await this.deps.prescriptionsService.antimicrobialUse(start, end, vetIds)),
    };
  }
}
