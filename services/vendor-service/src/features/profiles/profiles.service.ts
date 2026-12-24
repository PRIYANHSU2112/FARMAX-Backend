import { NotFoundError } from '@farmx/common/errors';
import { type Tx, isUniqueViolation } from '@farmx/database';
import type { VendorProfileUpdatedV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import { istDay, toDateColumn } from '../../adapters/clock.js';
import { emitVendorEvent } from '../../adapters/events.js';
import type { Caller } from '../../middleware/guards.js';
import { type ActorRef, actorOf, atVersion, conflict, found } from '../../shared/helpers.js';
import type { ProfileListQuery, ProfileRow } from './profiles.repository.js';
import { type CoverageLicence, computeCoverage, earliestCover, requirementsOf } from './profiles.rules.js';

const SYSTEM: ActorRef = { userId: null, ip: null, requestId: null };
const day = (d: Date | null) => (d === null ? null : d.toISOString().slice(0, 10));
const mask = (v: string | null, keep = 4) => (v === null ? null : `${'•'.repeat(Math.max(0, v.length - keep))}${v.slice(-keep)}`);
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a, Object.keys((a ?? {})).sort()) === JSON.stringify(b, Object.keys((b ?? {})).sort());

/** Fields only a KYC reviewer may change (vendors.kyc_review). */
const KYC_FIELDS = ['legalName', 'gstin', 'pan', 'cin', 'signatoryName', 'signatoryAadhaarLast4'] as const;
const EDITABLE = ['tradeName', 'stateCode', 'address', 'contactName', 'phone', 'email', 'categoryIds', ...KYC_FIELDS] as const;
export type ProfilePatch = Partial<Record<(typeof EDITABLE)[number], unknown>> & { version: number; reason: string };

export interface ProfileSeed {
  id: string;
  code?: string | null;
  tradeName: string;
  legalName?: string | null;
  gstin?: string | null;
  legacyGstin?: string | null;
  pan?: string | null;
  cin?: string | null;
  stateCode?: string | null;
  address?: object | null;
  contactName?: string | null;
  phone?: string | null;
  email?: string | null;
  signatoryName?: string | null;
  signatoryAadhaarLast4?: string | null;
  categoryIds?: string[];
  kycStatus?: string;
  kycVerifiedAt?: Date | null;
  kycVerifiedBy?: string | null;
  sourceKey: string;
  applicationId?: string | null;
}

/**
 * D-79 vendor identity owner. Every change bumps `version` and emits `vendor.profile_updated.v1`
 * (full snapshot) in the same transaction; warehouse, ads and product-service apply the newest.
 */
export class ProfilesService {
  constructor(private readonly deps: Pick<Cradle, 'profilesRepository' | 'runInTransaction' | 'auditService'>) {}

  private get repo() {
    return this.deps.profilesRepository;
  }

  /** Writes the snapshot of `p` to the outbox (call after every committed change of p). */
  async emit(tx: Tx, p: ProfileRow): Promise<void> {
    const licences = await this.repo.verifiedLicences(tx, p.id);
    const coverage = (p.coverage ?? {}) as Record<string, string | null>;
    const data: VendorProfileUpdatedV1 = {
      vendorId: p.id,
      version: p.version,
      code: p.code,
      tradeName: p.tradeName,
      legalName: p.legalName,
      gstin: p.gstin,
      stateCode: p.stateCode,
      phone: p.phone,
      email: p.email,
      status: p.status,
      kycStatus: p.kycStatus,
      kycVerifiedAt: p.kycVerifiedAt?.toISOString() ?? null,
      licences: licences.map((l) => ({ type: l.type, number: l.number, categoryIds: l.categoryIds, expiresOn: day(l.expiresOn) ?? '' })),
      coverage,
      licenceValidUntil: earliestCover(coverage),
    };
    await emitVendorEvent(tx, 'vendor.profile_updated.v1', data, p.id);
  }

  /** Coverage recompute; bumps + emits only when it changed (or `force`). Null = no profile. */
  async refresh(tx: Tx, vendorId: string, opts: { force?: boolean; today?: string } = {}): Promise<ProfileRow | null> {
    const today = opts.today ?? istDay();
    const p = await this.repo.find(vendorId, tx);
    if (p === null) return null;
    const required = requirementsOf(await this.repo.documentTypes('LICENCE'));
    const licences: CoverageLicence[] = (await this.repo.verifiedLicences(tx, vendorId)).map((l) => ({
      type: l.type,
      categoryIds: l.categoryIds,
      status: l.status,
      validFrom: day(l.validFrom),
      expiresOn: day(l.expiresOn) ?? '',
    }));
    const coverage = computeCoverage(licences, required, today);
    if (!opts.force && sameJson(coverage, p.coverage)) {
      if (day(p.coverageComputedOn) !== today) await tx.vndProfile.updateMany({ where: { id: vendorId }, data: { coverageComputedOn: toDateColumn(today) } });
      return p;
    }
    const next = await this.repo.update(tx, vendorId, { coverage, coverageComputedOn: toDateColumn(today) });
    await this.emit(tx, next);
    return next;
  }

  /** Saga / backfill: create, or reactivate an INACTIVE one (same id). Idempotent. */
  async createOrReactivate(tx: Tx, seed: ProfileSeed, actor: ActorRef = SYSTEM): Promise<{ profile: ProfileRow; created: boolean }> {
    await this.repo.lock(tx, seed.id);
    const existing = await this.repo.find(seed.id, tx);
    if (existing !== null) {
      if (existing.status !== 'INACTIVE') return { profile: existing, created: false };
      const p = await this.repo.update(tx, seed.id, { status: 'ACTIVE' });
      await this.deps.auditService.record(tx, actor, { action: 'profile.reactivated', targetType: 'profile', targetId: p.id, after: { sourceKey: seed.sourceKey } });
      await this.emit(tx, p);
      return { profile: p, created: false };
    }
    let p: ProfileRow;
    try {
      p = await this.repo.create(tx, { ...seed, address: seed.address ?? undefined, categoryIds: seed.categoryIds ?? [] });
    } catch (err) {
      if (isUniqueViolation(err) || (err instanceof Error && isUniqueViolation(err.cause)))
        throw conflict('GSTIN_IN_USE', 'Another vendor already has this GSTIN', { gstin: seed.gstin ?? null });
      throw err;
    }
    await this.deps.auditService.record(tx, actor, { action: 'profile.created', targetType: 'profile', targetId: p.id, after: { sourceKey: seed.sourceKey, tradeName: seed.tradeName } });
    const withCoverage = await this.refresh(tx, p.id, { force: true });
    return { profile: withCoverage ?? p, created: true };
  }

  /** Saga roll back: only the profile this saga created (sourceKey matches). Never deletes. */
  async deactivateBySource(tx: Tx, id: string, sourceKey: string, actor: ActorRef = SYSTEM): Promise<boolean> {
    await this.repo.lock(tx, id);
    const p = await this.repo.find(id, tx);
    if (p?.sourceKey !== sourceKey || p.status === 'INACTIVE') return false;
    const next = await this.repo.update(tx, id, { status: 'INACTIVE' });
    await this.deps.auditService.record(tx, actor, { action: 'profile.deactivated', targetType: 'profile', targetId: id, after: { sourceKey }, reason: 'saga roll back' });
    await this.emit(tx, next);
    return true;
  }

  /**
   * Advertiser link merge rules: legal name, GSTIN, state, address and KYC come from the advertiser
   * only where the profile field is empty; trade name / phone / email stay from the warehouse vendor.
   */
  async mergeFromAdvertiser(
    tx: Tx,
    vendorId: string,
    adv: { id: string; legalName: string; gstin: string | null; stateCode: string; billingAddress: object; kycVerifiedAt: string | null },
    actor: ActorRef = SYSTEM,
  ): Promise<void> {
    await this.repo.lock(tx, vendorId);
    const p = await this.repo.find(vendorId, tx);
    if (p === null) return;
    const data: Record<string, unknown> = {};
    if (p.legalName === null) data.legalName = adv.legalName;
    if (p.gstin === null && p.legacyGstin === null && adv.gstin !== null) data.gstin = adv.gstin;
    if (p.stateCode === null) data.stateCode = adv.stateCode;
    if (p.address === null) data.address = adv.billingAddress;
    if (p.kycStatus !== 'VERIFIED' && adv.kycVerifiedAt !== null) {
      data.kycStatus = 'VERIFIED';
      data.kycVerifiedAt = new Date(adv.kycVerifiedAt);
    }
    if (Object.keys(data).length === 0) return;
    let next: ProfileRow;
    try {
      next = await this.repo.update(tx, vendorId, data);
    } catch (err) {
      if (isUniqueViolation(err) || (err instanceof Error && isUniqueViolation(err.cause)))
        throw conflict('GSTIN_IN_USE', 'Another vendor already has the advertiser GSTIN; pick that vendor instead');
      throw err;
    }
    await this.deps.auditService.record(tx, actor, { action: 'profile.merged', targetType: 'profile', targetId: vendorId, after: { advertiserId: adv.id, fields: Object.keys(data) } });
    await this.emit(tx, next);
  }

  /** Re-sends the snapshot with a new version (after a link: the advertiser now applies it). */
  async touch(tx: Tx, vendorId: string): Promise<void> {
    await this.refresh(tx, vendorId, { force: true });
  }

  /** 00:05 IST: coverage of every live profile not computed today (a licence expired at midnight). */
  async dailyRecompute(): Promise<number> {
    const today = istDay();
    let after: string | undefined;
    let changed = 0;
    for (;;) {
      const page = await this.repo.staleCoverage(toDateColumn(today), after, 200);
      for (const { id } of page) {
        const before = await this.repo.find(id);
        const next = await this.deps.runInTransaction((tx) => this.refresh(tx, id, { today }));
        if (before !== null && next !== null && next.version !== before.version) changed += 1;
      }
      if (page.length < 200) return changed;
      after = page.at(-1)?.id;
    }
  }

  // ── Admin ────────────────────────────────────────────────────────────────────────────────

  async list(q: ProfileListQuery) {
    const rows = await this.repo.list(q);
    return rows.map((r) => this.view(r, false));
  }

  async get(caller: Caller, id: string) {
    const p = found(await this.repo.find(id), 'Vendor');
    const kyc = await caller.has('vendors.kyc_view');
    if (kyc && (p.pan !== null || p.cin !== null))
      await this.deps.runInTransaction((tx) => this.deps.auditService.record(tx, actorOf(caller), { action: 'profile.kyc_viewed', targetType: 'profile', targetId: id }));
    return this.view(p, kyc);
  }

  async update(caller: Caller, id: string, patch: ProfilePatch) {
    const touchesKyc = KYC_FIELDS.some((f) => patch[f] !== undefined);
    if (touchesKyc && !(await caller.has('vendors.kyc_review')))
      throw conflict('KYC_REVIEW_REQUIRED', 'Only a KYC reviewer can change legal name, GSTIN, PAN, CIN or the signatory');
    return this.deps.runInTransaction(async (tx) => {
      await this.repo.lock(tx, id);
      const before = atVersion(await this.repo.find(id, tx), patch.version, 'Vendor');
      const data = Object.fromEntries(EDITABLE.filter((f) => patch[f] !== undefined).map((f) => [f, patch[f]]));
      let next: ProfileRow;
      try {
        next = await this.repo.update(tx, id, data);
      } catch (err) {
        if (isUniqueViolation(err) || (err instanceof Error && isUniqueViolation(err.cause)))
          throw conflict('GSTIN_IN_USE', 'Another vendor already has this GSTIN');
        throw err;
      }
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'profile.updated',
        targetType: 'profile',
        targetId: id,
        before: this.audited(before, Object.keys(data)),
        after: this.audited(next, Object.keys(data)),
        reason: patch.reason,
      });
      const fresh = (await this.refresh(tx, id, { force: true })) ?? next;
      return this.view(fresh, false);
    });
  }

  async setStatus(caller: Caller, id: string, status: 'ACTIVE' | 'SUSPENDED', version: number, reason: string) {
    return this.deps.runInTransaction(async (tx) => {
      await this.repo.lock(tx, id);
      const before = atVersion(await this.repo.find(id, tx), version, 'Vendor');
      if (before.status === 'INACTIVE') throw conflict('BAD_STATUS', 'An inactive (rolled back) vendor cannot be changed here');
      if (before.status === status) return this.view(before, false);
      const next = await this.repo.update(tx, id, { status });
      await this.deps.auditService.record(tx, actorOf(caller), { action: `profile.${status === 'ACTIVE' ? 'reactivated' : 'suspended'}`, targetType: 'profile', targetId: id, before: { status: before.status }, after: { status }, reason });
      await this.emit(tx, next);
      return this.view(next, false);
    });
  }

  /** Guard lookup (status only). */
  /** #25 / submit / approve: a vendor already holds this GSTIN (also a backfilled shared one). */
  async gstinTaken(gstin: string, tx?: Tx): Promise<boolean> {
    return (await this.repo.byGstins([gstin], tx)).length > 0;
  }

  async scope(id: string) {
    return this.repo.scope(id);
  }

  /** D-84: whom FarmX calls before it trusts a new payout account; null = no profile. */
  async contact(id: string) {
    const p = await this.repo.find(id);
    return p === null ? null : { name: p.contactName, phone: p.phone, email: p.email };
  }

  async require(id: string, tx?: Tx): Promise<ProfileRow> {
    const p = await this.repo.find(id, tx);
    if (p === null) throw new NotFoundError('Vendor');
    return p;
  }

  private audited(p: ProfileRow, keys: string[]) {
    const r = p as unknown as Record<string, unknown>;
    return Object.fromEntries(keys.map((k) => [k, k === 'pan' || k === 'cin' ? mask(r[k] as string | null) : r[k]]));
  }

  /** Admin view: PAN / CIN masked unless the caller holds vendors.kyc_view (read audited). */
  view(p: ProfileRow, kyc: boolean) {
    return {
      ...p,
      pan: kyc ? p.pan : mask(p.pan),
      cin: kyc ? p.cin : mask(p.cin),
      coverageComputedOn: day(p.coverageComputedOn),
      licenceValidUntil: earliestCover((p.coverage ?? {}) as Record<string, string | null>),
    };
  }
}
