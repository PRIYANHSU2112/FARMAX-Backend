import { ValidationError } from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import { actorOf, conflict, found } from '../../shared/helpers.js';
import { type AdvertiserFacts, advertiserOf } from '../sagas/index.js';

interface WmsVendorRow {
  id: string;
  code: string;
  name: string;
  gstin: string | null;
  phone: string | null;
  email: string | null;
  status: string;
}

export interface LinkInput {
  advertiserId: string;
  mode: 'CREATE' | 'PICK';
  vendorId?: string;
  reason: string;
  gstinMismatchReason?: string;
}

export interface InviteInput {
  vendorId: string;
  email: string;
  fullName: string;
  phone?: string;
  roleKey: string;
  reason: string;
}

const norm = (g: string | null) => (g === null ? null : g.trim().toUpperCase() || null);

/**
 * D-79 links: Unlinked advertisers queue (create a vendor or pick one → ADVERTISER_LINK saga),
 * "Invite Vendor Admin" (INVITE saga) and the one-time backfill (dry run first).
 */
export class LinksService {
  constructor(private readonly deps: Pick<Cradle, 'upstreams' | 'sagasService' | 'profilesService' | 'tasksService' | 'runInTransaction' | 'auditService' | 'logger'>) {}

  async startLink(caller: Caller, input: LinkInput) {
    const adv = await advertiserOf(this.deps, input.advertiserId);
    if (adv.vendorId !== null) throw conflict('ALREADY_LINKED', 'This advertiser is already linked to a vendor', { vendorId: adv.vendorId });
    if (adv.status === 'CLOSED') throw conflict('ADVERTISER_CLOSED', 'This advertiser is closed');
    if (input.mode === 'PICK') {
      if (input.vendorId === undefined) throw new ValidationError([{ path: 'vendorId', message: 'is required to pick a vendor' }]);
      const p = await this.deps.profilesService.require(input.vendorId);
      if (p.status === 'INACTIVE') throw conflict('VENDOR_INACTIVE', 'This vendor is inactive');
      const a = norm(adv.gstin);
      const b = norm(p.gstin ?? p.legacyGstin);
      if (a !== null && b !== null && a !== b && (input.gstinMismatchReason ?? '').trim().length < 5)
        throw conflict('GSTIN_MISMATCH', 'The advertiser GSTIN differs from the vendor GSTIN; type why they are the same company', { advertiserGstin: a, vendorGstin: b });
    }
    const saga = await this.deps.runInTransaction(async (tx) => {
      const s = await this.deps.sagasService.start(tx, 'ADVERTISER_LINK', input.advertiserId, { mode: input.mode, vendorId: input.vendorId ?? null, reason: input.reason, gstinMismatchReason: input.gstinMismatchReason ?? null }, caller.userId, input.vendorId ?? null);
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'link.started', targetType: 'saga', targetId: s.id, after: { advertiserId: input.advertiserId, mode: input.mode, vendorId: input.vendorId ?? null }, reason: input.reason });
      return s;
    });
    this.deps.sagasService.kick(saga.id);
    return saga;
  }

  async invite(caller: Caller, input: InviteInput) {
    const p = found(await this.deps.profilesService.scope(input.vendorId), 'Vendor');
    if (p.status === 'INACTIVE') throw conflict('VENDOR_INACTIVE', 'This vendor is inactive');
    const { vendorId, reason, ...rest } = input;
    const saga = await this.deps.runInTransaction((tx) => this.deps.sagasService.start(tx, 'INVITE', vendorId, { ...rest, reason }, caller.userId, vendorId));
    this.deps.sagasService.kick(saga.id);
    return saga;
  }

  private async all<T>(service: 'warehouse' | 'ads', path: string): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | null = null;
    do {
      const sep = path.includes('?') ? '&' : '?';
      const page: { items: T[]; nextCursor: string | null } = await this.deps.upstreams.page<T>(service, `${path}${sep}limit=500${cursor === null ? '' : `&cursor=${cursor}`}`);
      out.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== null && out.length < 100_000);
    return out;
  }

  /**
   * One-time backfill (dry run first): a profile for EVERY warehouse vendor (same id,
   * LEGACY_UNVERIFIED); GSTINs shared by several vendors → legacyGstin + a Duplicate GSTIN task;
   * an unlinked advertiser whose GSTIN matches exactly one profile → ADVERTISER_LINK (PICK);
   * everything else stays in the Unlinked advertisers queue. Re-runnable (existing profiles kept).
   */
  async backfill(caller: Caller, dryRun: boolean) {
    const vendors = await this.all<WmsVendorRow>('warehouse', '/internal/wms/vendors');
    const counts = new Map<string, number>();
    for (const v of vendors) {
      const g = norm(v.gstin);
      if (g !== null) counts.set(g, (counts.get(g) ?? 0) + 1);
    }
    const dupes = [...counts].filter(([, n]) => n > 1).map(([g]) => g);
    const actor = actorOf(caller);
    const report = { dryRun, vendors: vendors.length, created: 0, existing: 0, gstinConflicts: 0, duplicateGstins: dupes.length, advertisers: 0, alreadyLinked: 0, matched: 0, sagasStarted: 0, unlinked: 0, errors: [] as string[] };
    const profileByGstin = new Map<string, string[]>();

    for (const v of vendors) {
      const g = norm(v.gstin);
      const dup = g !== null && dupes.includes(g);
      const existing = await this.deps.profilesService.scope(v.id);
      if (existing !== null) {
        report.existing += 1;
        const p = await this.deps.profilesService.require(v.id);
        if (p.gstin !== null) profileByGstin.set(p.gstin, [...(profileByGstin.get(p.gstin) ?? []), v.id]);
        continue;
      }
      if (!dup && g !== null) profileByGstin.set(g, [...(profileByGstin.get(g) ?? []), v.id]);
      if (dryRun) {
        report.created += 1;
        continue;
      }
      try {
        await this.deps.runInTransaction(async (tx) => {
          const seed = { id: v.id, code: v.code, tradeName: v.name, phone: v.phone, email: v.email, sourceKey: `legacy:${v.id}`, kycStatus: 'LEGACY_UNVERIFIED' };
          try {
            await this.deps.profilesService.createOrReactivate(tx, { ...seed, gstin: dup ? null : g, legacyGstin: dup ? g : null }, actor);
          } catch (err) {
            if ((err as { details?: { reason?: string } }).details?.reason !== 'GSTIN_IN_USE') throw err;
            report.gstinConflicts += 1;
            await this.deps.profilesService.createOrReactivate(tx, { ...seed, gstin: null, legacyGstin: g }, actor);
          }
          if (dup)
            await this.deps.tasksService.open(tx, {
              kind: 'DUPLICATE_GSTIN',
              refId: g,
              dedupeKey: `DUPLICATE_GSTIN:${g}`,
              title: `GSTIN ${g} is on ${String(counts.get(g))} warehouse vendors: keep it on the right one`,
              payload: { gstin: g, vendorIds: vendors.filter((x) => norm(x.gstin) === g).map((x) => x.id) },
            });
        });
        report.created += 1;
      } catch (err) {
        report.errors.push(`${v.id}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200));
      }
    }

    const advertisers = await this.all<AdvertiserFacts>('ads', '/internal/ads/advertisers');
    report.advertisers = advertisers.length;
    for (const a of advertisers) {
      if (a.vendorId !== null) {
        report.alreadyLinked += 1;
        continue;
      }
      const g = norm(a.gstin);
      const hits = g === null ? [] : (profileByGstin.get(g) ?? []);
      if (a.status === 'CLOSED' || hits.length !== 1) {
        report.unlinked += 1;
        continue;
      }
      report.matched += 1;
      if (dryRun) continue;
      try {
        await this.startLink(caller, { advertiserId: a.id, mode: 'PICK', vendorId: hits[0], reason: 'backfill: GSTIN match' });
        report.sagasStarted += 1;
      } catch (err) {
        report.errors.push(`advertiser ${a.id}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200));
      }
    }

    if (!dryRun)
      for (let i = 0; i < vendors.length; i += 500)
        await this.deps.upstreams.call('warehouse', 'POST', '/internal/wms/vendors/supply-resend', { vendorIds: vendors.slice(i, i + 500).map((v) => v.id) }).catch((err: unknown) => {
          report.errors.push(`supply resend: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200));
        });
    report.errors = report.errors.slice(0, 50);
    this.deps.logger.info({ ...report, errors: report.errors.length }, 'vendor backfill');
    return report;
  }
}
