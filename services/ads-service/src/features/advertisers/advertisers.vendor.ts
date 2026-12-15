import { ConflictError, NotFoundError } from '@farmx/common/errors';
import { toGstStateCode } from '@farmx/common/gst';
import { type Tx, isUniqueViolation } from '@farmx/database';
import type { EventEnvelope, VendorProfileUpdatedV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import { toDateColumn } from '../../adapters/clock.js';
import type { Actor } from '../audit/index.js';
import type { AdvertiserRow } from './advertisers.repository.js';
import type { AdvertiserView, BillingAddress } from './advertisers.types.js';

/** A category no licence covers: any day is after it, so serving and Gate 1 block. */
export const UNCOVERED = '1970-01-01';

/**
 * D-79: the licence date that matters for a booking in `categoryId`.
 *  - not linked (licenceValidity null) → the advertiser's single earliest expiry (D-73 rule);
 *  - linked: category not needing a licence → null (valid); covered → the farthest covering
 *    expiry; uncovered → UNCOVERED.
 */
export const licenceUntilFor = (
  a: Pick<AdvertiserView, 'licenceValidUntil' | 'licenceValidity'>,
  categoryId: string | null,
): string | null => {
  if (a.licenceValidity === null) return a.licenceValidUntil;
  if (categoryId === null || !(categoryId in a.licenceValidity)) return null;
  return a.licenceValidity[categoryId] ?? UNCOVERED;
};

export interface VendorAdvertiserInput {
  vendorId: string;
  name: string;
  legalName: string;
  gstin: string | null;
  stateCode: string;
  billingAddress: BillingAddress;
  actorUserId: string | null;
}

const SYSTEM: Actor = { userId: null, ip: null, requestId: null };
const SCOPE_TTL_MS = 30_000;

/**
 * D-79 link between an advertiser and its vendor (vendor-service owns the identity):
 *  - create / reactivate the advertiser of an approved vendor (approval saga step 3, idempotent);
 *  - link / unlink an existing advertiser (advertiser link saga, roll back);
 *  - apply `vendor.profile_updated.v1` (legal name, GSTIN, state, licences, coverage, KYC);
 *  - resolve the advertiser of a VENDOR grant (grants name the vendor id once linked).
 */
export class AdvertiserVendorLink {
  private readonly scopes = new Map<string, { id: string | null; at: number }>();

  constructor(private readonly deps: Pick<Cradle, 'advertisersRepository' | 'auditService' | 'runInTransaction' | 'logger'>) {}

  private get repo() {
    return this.deps.advertisersRepository;
  }

  /** Advertiser id for a VENDOR scope id (vendor id, or an unlinked advertiser's own id). 30 s cache. */
  async resolveScope(scopeId: string): Promise<string | null> {
    const hit = this.scopes.get(scopeId);
    if (hit !== undefined && Date.now() - hit.at < SCOPE_TTL_MS) return hit.id;
    const row = await this.repo.byScope(scopeId);
    this.scopes.set(scopeId, { id: row?.id ?? null, at: Date.now() });
    if (this.scopes.size > 5_000) this.scopes.clear();
    return row?.id ?? null;
  }

  /** Create the vendor's advertiser, or return it (SUSPENDED → ACTIVE). CLOSED stays closed (409). */
  async upsertForVendor(input: VendorAdvertiserInput): Promise<{ advertiserId: string; created: boolean }> {
    const stateCode = toGstStateCode(input.stateCode) ?? input.stateCode;
    const run = async () =>
      this.deps.runInTransaction(async (tx) => {
        const existing = await this.repo.byVendor(input.vendorId, tx);
        if (existing !== null) {
          if (existing.status === 'CLOSED')
            throw new ConflictError('The advertiser of this vendor is closed', { details: { reason: 'ADVERTISER_CLOSED' } });
          if (existing.status === 'SUSPENDED') {
            await this.repo.lockRow(tx, existing.id);
            await this.repo.setLink(tx, existing.id, { status: 'ACTIVE', statusReason: null });
            await this.audit(tx, input.actorUserId, 'advertiser.reactivated', existing.id, { vendorId: input.vendorId });
          }
          return { advertiserId: existing.id, created: false };
        }
        const row = await this.repo.create(tx, {
          name: input.name,
          legalName: input.legalName,
          gstin: input.gstin,
          stateCode,
          billingAddress: input.billingAddress,
          createdBy: input.actorUserId ?? input.vendorId,
        });
        await this.repo.setLink(tx, row.id, { vendorId: input.vendorId, licenceValidity: {} });
        await this.audit(tx, input.actorUserId, 'advertiser.created_for_vendor', row.id, { vendorId: input.vendorId });
        return { advertiserId: row.id, created: true };
      });
    try {
      return await run();
    } catch (err) {
      // Two calls at once for the same vendor: the loser re-reads the winner's row.
      if (isUniqueViolation(err) || (err instanceof Error && isUniqueViolation(err.cause))) return run();
      throw err;
    }
  }

  /** Roll back of an approval: the vendor's advertiser stops taking bookings (never deleted). */
  async suspendForVendor(vendorId: string, reason: string, actorUserId: string | null): Promise<{ suspended: boolean }> {
    return this.deps.runInTransaction(async (tx) => {
      const row = await this.repo.byVendor(vendorId, tx);
      if (row?.status !== 'ACTIVE') return { suspended: false };
      await this.repo.lockRow(tx, row.id);
      await this.repo.setLink(tx, row.id, { status: 'SUSPENDED', statusReason: reason });
      await this.audit(tx, actorUserId, 'advertiser.suspended_for_vendor', row.id, { vendorId, reason });
      return { suspended: true };
    });
  }

  /** Link an existing advertiser to a vendor (idempotent; 409 when either side is linked elsewhere). */
  async link(advertiserId: string, vendorId: string, actorUserId: string | null): Promise<{ advertiserId: string; vendorId: string }> {
    try {
      return await this.deps.runInTransaction(async (tx) => {
        await this.repo.lockRow(tx, advertiserId);
        const row = await this.repo.find(advertiserId, tx);
        if (row === null) throw new NotFoundError('Advertiser');
        if (row.vendorId === vendorId) return { advertiserId, vendorId };
        if (row.vendorId !== null)
          throw new ConflictError('This advertiser is linked to another vendor', { details: { reason: 'ALREADY_LINKED' } });
        const other = await this.repo.byVendor(vendorId, tx);
        if (other !== null)
          throw new ConflictError('This vendor already has an advertiser', { details: { reason: 'VENDOR_HAS_ADVERTISER', advertiserId: other.id } });
        await this.repo.setLink(tx, advertiserId, { vendorId, licenceValidity: {}, profileVersion: null });
        await this.audit(tx, actorUserId, 'advertiser.linked', advertiserId, { vendorId });
        this.scopes.clear();
        return { advertiserId, vendorId };
      });
    } catch (err) {
      if (isUniqueViolation(err) || (err instanceof Error && isUniqueViolation(err.cause)))
        throw new ConflictError('This vendor already has an advertiser', { details: { reason: 'VENDOR_HAS_ADVERTISER' } });
      throw err;
    }
  }

  /** Undo a link (saga roll back). Idempotent; only when linked to this vendor. */
  async unlink(advertiserId: string, vendorId: string, actorUserId: string | null): Promise<{ unlinked: boolean }> {
    return this.deps.runInTransaction(async (tx) => {
      await this.repo.lockRow(tx, advertiserId);
      const row = await this.repo.find(advertiserId, tx);
      if (row?.vendorId !== vendorId) return { unlinked: false };
      await this.repo.setLink(tx, advertiserId, { vendorId: null, licenceValidity: null as never, profileVersion: null });
      await this.audit(tx, actorUserId, 'advertiser.unlinked', advertiserId, { vendorId });
      this.scopes.clear();
      return { unlinked: true };
    });
  }

  /** Inbox handlers: vendor.profile_updated.v1 → the linked advertiser's owned fields. */
  eventHandlers() {
    return {
      'vendor.profile_updated.v1': async (event: EventEnvelope, tx: Tx) => {
        await this.applyProfile(tx, event.data as VendorProfileUpdatedV1);
      },
    };
  }

  async applyProfile(tx: Tx, p: VendorProfileUpdatedV1): Promise<boolean> {
    const stateCode = p.stateCode === null ? undefined : (toGstStateCode(p.stateCode) ?? undefined);
    return this.repo.applyProfile(tx, p.vendorId, p.version, {
      ...(p.legalName === null ? {} : { legalName: p.legalName }),
      gstin: p.gstin,
      ...(stateCode === undefined ? {} : { stateCode }),
      licences: p.licences.map((l) => ({ type: l.type, number: l.number, expiresOn: l.expiresOn })),
      licenceValidUntil: p.licenceValidUntil === null ? null : toDateColumn(p.licenceValidUntil),
      licenceValidity: p.coverage,
      kycVerifiedAt: p.kycStatus === 'VERIFIED' && p.kycVerifiedAt !== null ? new Date(p.kycVerifiedAt) : null,
    });
  }

  private audit(tx: Tx, userId: string | null, action: string, id: string, after: object): Promise<void> {
    return this.deps.auditService.record(tx, { ...SYSTEM, userId }, { action, targetType: 'advertiser', targetId: id, after });
  }
}

export type { AdvertiserRow };
