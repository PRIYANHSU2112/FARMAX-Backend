import { type StatsRange, istRange } from '@farmx/common/stats';
import { NotFoundError } from '@farmx/common/errors';
import type { RunInTransaction } from '@farmx/database';

import type { AuthClient } from '../../adapters/auth-client.js';
import type { PoolVersion } from '../../adapters/pool.js';
import { type Farmer, type Staff, farmerActor, staffActor } from '../../middleware/guards.js';
import { conflict } from '../../middleware/http.js';
import type { AuditService } from '../audit/index.js';
import type { ConsultationsService } from '../consultations/index.js';
import type { OptionsService } from '../options/index.js';
import type { VetsService } from '../vets/index.js';
import type { ReviewRow, ReviewsRepository } from './reviews.repository.js';

/** "Ramesh Kumar" → "Ramesh K." (never the phone or the full surname). */
export const displayName = (fullName: string | null | undefined): string => {
  const parts = (fullName ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'FarmX farmer';
  const first = parts[0] ?? '';
  const last = parts.length > 1 ? ` ${(parts.at(-1) ?? '').charAt(0).toUpperCase()}.` : '';
  return `${first}${last}`.slice(0, 60);
};

const publicView = (r: ReviewRow) => ({
  reviewId: r.id,
  name: r.reviewerName,
  /** Future (profile photos). */
  avatarUrl: null,
  rating: r.rating,
  tags: r.tags,
  text: r.comment,
  createdAt: r.createdAt.toISOString(),
});

/**
 * Consultation reviews (D-63 phase 8; Figma Reviews): one per COMPLETED consultation, tags from the
 * REVIEW_TAG options. Create / hide / unhide move vets.ratingSum / ratingCount in the same
 * transaction, guarded so they never drift. The directory pool is bumped (cards show the rating).
 */
export class ReviewsService {
  constructor(
    private readonly deps: {
      reviewsRepository: ReviewsRepository;
      runInTransaction: RunInTransaction;
      consultationsService: ConsultationsService;
      vetsService: VetsService;
      optionsService: OptionsService;
      auditService: AuditService;
      authClient: AuthClient;
      poolVersion: PoolVersion;
    },
  ) {}

  private get repo() {
    return this.deps.reviewsRepository;
  }

  /** POST /consultations/{id}/review {rating, tags[], comment?, public?}. */
  async create(
    farmer: Farmer,
    consultationId: string,
    input: { rating: number; tags?: string[]; comment?: string; public?: boolean },
  ) {
    const c = await this.deps.consultationsService.forReview(farmer, consultationId);
    await this.deps.optionsService.requireCodes('REVIEW_TAG', input.tags ?? [], 'body.tags');
    const contact = await this.deps.authClient.contact(farmer.userId).catch(() => null);
    const row = await this.deps.runInTransaction(async (tx) => {
      const r = await this.repo.create(tx, {
        consultationId: c.id,
        vetId: c.vetId,
        farmId: c.farmId,
        farmerUserId: farmer.userId,
        reviewerName: displayName(contact?.fullName),
        rating: input.rating,
        tags: input.tags ?? [],
        comment: input.comment?.trim() ?? null,
        public: input.public ?? true,
      });
      if (r === null) throw conflict('ALREADY_REVIEWED', 'This consultation is already reviewed');
      await this.deps.vetsService.adjustRatingInTx(tx, c.vetId, input.rating, 1);
      await this.deps.auditService.record(tx, farmerActor(farmer), {
        action: 'review.create',
        targetType: 'vet_review',
        targetId: r.id,
        farmId: c.farmId,
        after: { consultationId: c.id, rating: input.rating },
      });
      return r;
    });
    await this.deps.poolVersion.bump();
    return { ...publicView(row), consultationId: row.consultationId, public: row.public };
  }

  /** GET /vets/{id}/reviews ("See all"): public, not hidden. */
  async ofVet(vetId: string, q: { cursor?: string; limit: number }) {
    if (!(await this.deps.vetsService.briefs([vetId])).has(vetId)) throw new NotFoundError('Vet');
    const rows = await this.repo.visibleOfVet(vetId, q.cursor, q.limit + 1);
    const page = rows.slice(0, q.limit);
    return {
      items: page.map(publicView),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  /** GET /vet/doctor/me/reviews: every counted review of the signed-in vet. */
  async mine(staff: Staff, q: { cursor?: string; limit: number }) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const rows = await this.repo.countedOfVet(vet.id, q.cursor, q.limit + 1);
    const page = rows.slice(0, q.limit);
    return {
      items: page.map((r) => ({
        ...publicView(r),
        consultationId: r.consultationId,
        public: r.public,
      })),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  // ── admin ──

  /**
   * Reviews written on India days `from` … `to` of the vets the caller covers. Hidden reviews are
   * counted but, like in a vet's own rating, left out of `averageRating` and `byRating`.
   */
  async stats(staff: Staff, range: StatsRange) {
    const rows = await this.repo.stats(
      istRange(range),
      await this.deps.vetsService.scopedVetIds(staff, 'vets.manage'),
    );
    const visible = rows.reduce((n, r) => n + r.visible, 0);
    const hidden = rows.reduce((n, r) => n + r.hidden, 0);
    const sum = rows.reduce((n, r) => n + r.rating * r.visible, 0);
    return {
      from: range.from,
      to: range.to,
      total: visible + hidden,
      hidden,
      averageRating: visible === 0 ? null : (sum / visible).toFixed(2),
      byRating: Object.fromEntries(rows.map((r) => [String(r.rating), r.visible])) as Record<
        string,
        number
      >,
    };
  }

  async adminList(
    staff: Staff,
    q: { vetId?: string; hidden?: boolean; cursor?: string; limit: number },
  ) {
    const allowed = await this.deps.vetsService.scopedVetIds(staff, 'vets.manage');
    const vetIds =
      q.vetId === undefined
        ? allowed
        : allowed === undefined || allowed.includes(q.vetId)
          ? [q.vetId]
          : [];
    const rows = await this.repo.adminList({
      ...q,
      ...(vetIds === undefined ? {} : { vetIds }),
      take: q.limit + 1,
    });
    const page = rows.slice(0, q.limit);
    return {
      items: page.map((r) => ({
        ...publicView(r),
        vetId: r.vetId,
        consultationId: r.consultationId,
        farmId: r.farmId,
        public: r.public,
        hiddenAt: r.hiddenAt?.toISOString() ?? null,
        hiddenReason: r.hiddenReason,
      })),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  /** POST /reviews/{id}/hide {reason}: out of lists AND of the rating (once). */
  async hide(staff: Staff, id: string, reason: string) {
    return this.toggle(staff, id, 'hide', reason);
  }

  /** POST /reviews/{id}/unhide: back in (once). */
  async unhide(staff: Staff, id: string) {
    return this.toggle(staff, id, 'unhide', null);
  }

  // ── for other features ──

  /** Vet details: the latest public reviews. */
  async preview(vetId: string, take = 5) {
    return (await this.repo.visibleOfVet(vetId, undefined, take)).map(publicView);
  }

  /** D-81 vet app: reviews of many consults (hidden ones too: it is the vet's own record). */
  async ofConsults(ids: readonly string[]) {
    return await this.repo.byConsultations(ids);
  }

  /** Summary: my rating of a consultation (null = not rated). */
  async ratingOf(consultationId: string): Promise<number | null> {
    return (await this.repo.byConsultations([consultationId]))[0]?.rating ?? null;
  }

  /** Reports: counted reviews per vet in a period. */
  async statsByVet(
    from: Date,
    to: Date,
  ): Promise<Map<string, { reviews: number; avgRating: number | null }>> {
    const rows = await this.repo.statsByVet(from, to);
    return new Map(
      rows.map((r) => [
        r.vetId,
        {
          reviews: r._count._all,
          avgRating: r._avg.rating === null ? null : Math.round(r._avg.rating * 10) / 10,
        },
      ]),
    );
  }

  private async toggle(staff: Staff, id: string, op: 'hide' | 'unhide', reason: string | null) {
    const r = await this.repo.byId(id);
    if (r === null) throw new NotFoundError('Review');
    // A vet outside the caller's scope: the review does not exist for them.
    await this.deps.vetsService.visibleVet(staff, r.vetId, 'vets.manage').catch(() => {
      throw new NotFoundError('Review');
    });
    const changed = await this.deps.runInTransaction(async (tx) => {
      const ok =
        op === 'hide'
          ? await this.repo.hide(tx, id, staff.userId, reason ?? '')
          : await this.repo.unhide(tx, id);
      if (!ok) return false;
      await this.deps.vetsService.adjustRatingInTx(
        tx,
        r.vetId,
        op === 'hide' ? -r.rating : r.rating,
        op === 'hide' ? -1 : 1,
      );
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: `review.${op}`,
        targetType: 'vet_review',
        targetId: id,
        farmId: r.farmId,
        reason,
      });
      return true;
    });
    if (!changed)
      throw conflict(
        op === 'hide' ? 'ALREADY_HIDDEN' : 'NOT_HIDDEN',
        op === 'hide' ? 'The review is already hidden' : 'The review is not hidden',
      );
    await this.deps.poolVersion.bump();
    const after = await this.repo.byId(id);
    return {
      reviewId: id,
      hidden: after?.hiddenAt != null,
      hiddenReason: after?.hiddenReason ?? null,
    };
  }
}
