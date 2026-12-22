import { isSuperAdmin } from '@farmx/common/auth';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { fromDateColumn, istDay, toDateColumn } from '../../adapters/clock.js';
import { emitVendorEvent } from '../../adapters/events.js';
import type { Caller, VendorCaller } from '../../middleware/guards.js';
import { type ActorRef, actorOf, atVersion, conflict, found, inStatus, pageOf } from '../../shared/helpers.js';

import type { LicenceQuery, LicenceRow } from './profiles.repository.js';
import { bandToRemind, licenceBand } from './profiles.rules.js';

type Deps = Pick<Cradle, 'profilesRepository' | 'profilesService' | 'runInTransaction' | 'auditService' | 'tasksService' | 'mediaFiles' | 'upstreams' | 'logger'>;

export interface LicenceEntry {
  vendorId: string;
  type: string;
  number: string;
  categoryIds: string[];
  validFrom?: string | null;
  expiresOn: string;
  receipt?: string | null;
  reason: string;
}

export interface LicenceDetails {
  expectedVersion: number;
  number: string;
  categoryIds: string[];
  validFrom?: string | null;
  expiresOn: string;
  reason: string;
}

/** Counts from product / ads for the licence centre: a slow or down owner shows null, never blocks. */
const DEPENDENTS_TIMEOUT_MS = 800;
const withTimeout = <T>(p: Promise<T>): Promise<T | null> =>
  Promise.race([p, new Promise<null>((resolve) => setTimeout(() => { resolve(null); }, DEPENDENTS_TIMEOUT_MS))]).catch(() => null);
const vendorActor = (vc: VendorCaller): ActorRef => ({ userId: vc.userId, ip: vc.ip, requestId: vc.requestId });
const day = (d: Date | null) => (d === null ? null : fromDateColumn(d));

/**
 * D-79 P4 licence centre (#108–110 + staff side). Every licence is typed by one staff member and
 * verified by another (409 SOD_VIOLATION); a vendor renewal (#110) is only an upload: staff type its
 * number and dates, a second person verifies, and only then does coverage change (decision 4).
 */
export class LicencesService {
  constructor(private readonly deps: Deps) {}

  private get repo() {
    return this.deps.profilesRepository;
  }

  private async docType(key: string) {
    const t = (await this.repo.documentTypes()).find((x) => x.key === key && (x.kind === 'LICENCE' || x.kind === 'CERTIFICATION'));
    if (t === undefined) throw conflict('UNKNOWN_TYPE', 'Pick a licence or certification type from the master');
    return t;
  }

  private staffView(l: LicenceRow) {
    return {
      id: l.id,
      vendorId: l.vendorId,
      type: l.type,
      number: l.number,
      categoryIds: l.categoryIds,
      validFrom: day(l.validFrom),
      expiresOn: fromDateColumn(l.expiresOn),
      ...licenceBand(fromDateColumn(l.expiresOn), istDay()),
      status: l.status,
      source: l.source,
      renewsId: l.renewsId,
      hasFile: l.fileKey !== null,
      fileName: l.fileName,
      enteredBy: l.enteredBy,
      verifiedBy: l.verifiedBy,
      verifiedAt: l.verifiedAt,
      decisionNote: l.decisionNote,
      version: l.version,
      createdAt: l.createdAt,
      updatedAt: l.updatedAt,
    };
  }

  private notice(tx: Tx, l: LicenceRow, kind: string, title: string, body: string, high = false) {
    return emitVendorEvent(
      tx,
      'vendor.notice.v1',
      {
        vendorId: l.vendorId,
        kind: `licence_${kind}`,
        permission: 'vendor_portal.view',
        ref: l.id,
        key: `licence:${l.id}:${kind}:${String(l.version)}`,
        vars: { title, body: body.slice(0, 500), link: '/licences', high: high ? 1 : 0 },
      },
      l.id,
    );
  }

  // ── staff ──

  async list(q: LicenceQuery) {
    const p = pageOf(await this.repo.licences(q), q.limit);
    return { ...p, items: p.items.map((l) => this.staffView(l as unknown as LicenceRow)) };
  }

  async get(id: string) {
    return this.staffView(found(await this.repo.licence(id), 'Licence'));
  }

  /** Staff type a licence from the document (no OCR): PENDING_VERIFY until another person verifies it. */
  async enter(caller: Caller, body: LicenceEntry) {
    const type = await this.docType(body.type);
    if (type.kind === 'LICENCE' && body.categoryIds.length === 0) throw conflict('CATEGORIES_REQUIRED', 'A licence covers at least one category');
    const file = body.receipt === undefined || body.receipt === null ? null : this.deps.mediaFiles.verify(body.receipt, caller.userId, 'receipt', 'vendor_document');
    const row = await this.deps.runInTransaction(async (tx) => {
      await this.deps.profilesService.require(body.vendorId, tx);
      const l = await this.repo.addLicence(tx, {
        vendorId: body.vendorId,
        type: body.type,
        number: body.number,
        categoryIds: body.categoryIds,
        validFrom: body.validFrom === undefined || body.validFrom === null ? null : toDateColumn(body.validFrom),
        expiresOn: toDateColumn(body.expiresOn),
        fileKey: file?.key ?? null,
        fileName: file?.fileName ?? null,
        source: 'STAFF',
        enteredBy: caller.userId,
      });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'licence.entered', targetType: 'licence', targetId: l.id, after: { vendorId: l.vendorId, type: l.type, expiresOn: body.expiresOn }, reason: body.reason });
      return l;
    });
    return this.staffView(row);
  }

  /** Type / correct the details of a pending licence (vendor renewals arrive without them). The typist cannot verify. */
  async details(caller: Caller, id: string, body: LicenceDetails) {
    const row = await this.deps.runInTransaction(async (tx) => {
      const cur = inStatus(atVersion(await this.repo.lockLicence(tx, id), body.expectedVersion, 'Licence'), ['PENDING_VERIFY']);
      const type = await this.docType(cur.type);
      if (type.kind === 'LICENCE' && body.categoryIds.length === 0) throw conflict('CATEGORIES_REQUIRED', 'A licence covers at least one category');
      const l = await this.repo.updateLicence(tx, id, {
        number: body.number,
        categoryIds: body.categoryIds,
        validFrom: body.validFrom === undefined || body.validFrom === null ? null : toDateColumn(body.validFrom),
        expiresOn: toDateColumn(body.expiresOn),
        enteredBy: caller.userId,
      });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'licence.details_entered', targetType: 'licence', targetId: id, after: { number: body.number, expiresOn: body.expiresOn }, reason: body.reason });
      return l;
    });
    return this.staffView(row);
  }

  /** PENDING_VERIFY → VERIFIED (a renewal supersedes the licence it renews) → coverage recompute + snapshot event. */
  async verify(caller: Caller, id: string, body: { expectedVersion: number; reason: string }) {
    const row = await this.deps.runInTransaction(async (tx) => {
      const cur = inStatus(atVersion(await this.repo.lockLicence(tx, id), body.expectedVersion, 'Licence'), ['PENDING_VERIFY']);
      if (cur.enteredBy === null) throw conflict('DETAILS_NEEDED', 'Type the licence number and dates from the document first');
      if (cur.enteredBy === caller.userId && !isSuperAdmin(caller)) throw conflict('SOD_VIOLATION', 'You typed this licence; another person verifies it');
      if (fromDateColumn(cur.expiresOn) < istDay()) throw conflict('EXPIRED', 'This licence has already expired');
      await this.repo.lock(tx, cur.vendorId);
      if (cur.renewsId !== null) {
        const old = await this.repo.lockLicence(tx, cur.renewsId);
        if (old?.status === 'VERIFIED') await this.repo.updateLicence(tx, old.id, { status: 'SUPERSEDED' });
      }
      const l = await this.repo.updateLicence(tx, id, { status: 'VERIFIED', verifiedBy: caller.userId, verifiedAt: new Date(), decisionNote: body.reason });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'licence.verified', targetType: 'licence', targetId: id, after: { renews: cur.renewsId }, reason: body.reason });
      await this.deps.profilesService.refresh(tx, cur.vendorId, { force: true });
      if (cur.source === 'VENDOR') await this.notice(tx, l, 'renewed', `Licence ${l.number} renewal accepted`, `Valid until ${fromDateColumn(l.expiresOn)}.`);
      return l;
    });
    return this.staffView(row);
  }

  async reject(caller: Caller, id: string, body: { expectedVersion: number; reason: string }) {
    const row = await this.deps.runInTransaction(async (tx) => {
      const cur = inStatus(atVersion(await this.repo.lockLicence(tx, id), body.expectedVersion, 'Licence'), ['PENDING_VERIFY']);
      if (cur.enteredBy === caller.userId && !isSuperAdmin(caller)) throw conflict('SOD_VIOLATION', 'You typed this licence; another person decides it');
      const l = await this.repo.updateLicence(tx, id, { status: 'REJECTED', verifiedBy: caller.userId, verifiedAt: new Date(), decisionNote: body.reason });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'licence.rejected', targetType: 'licence', targetId: id, reason: body.reason });
      if (cur.source === 'VENDOR') await this.notice(tx, l, 'renewal_rejected', 'Licence renewal not accepted', body.reason, true);
      return l;
    });
    return this.staffView(row);
  }

  async file(caller: Caller, id: string) {
    const l = found(await this.repo.licence(id), 'Licence');
    if (l.fileKey === null) throw conflict('NO_FILE', 'No file was uploaded for this licence');
    await this.deps.runInTransaction((tx) => this.deps.auditService.record(tx, actorOf(caller), { action: 'licence.file_viewed', targetType: 'licence', targetId: id }));
    const f = await this.deps.mediaFiles.read(l.fileKey);
    return { ...f, fileName: l.fileName ?? `licence-${l.number}` };
  }

  // ── vendor (#109, #110) ──

  /** #109: VERIFIED licences with band, dependents (product / ads, null when they do not answer) and renewal state. */
  /** D-79 P10 vendor home (#36): verified licences, soonest expiry first (≤ 5). */
  async expiring(vendorId: string) {
    const today = istDay();
    const [rows, types] = await Promise.all([this.repo.vendorLicences(vendorId), this.repo.documentTypes()]);
    return rows
      .filter((l) => l.status === 'VERIFIED')
      .sort((a, b) => a.expiresOn.getTime() - b.expiresOn.getTime())
      .slice(0, 5)
      .map((l) => {
        const expiresOn = fromDateColumn(l.expiresOn);
        return { licenceId: l.id, name: types.find((t) => t.key === l.type)?.label ?? l.type, expiresOn, daysLeft: Math.round((Date.parse(expiresOn) - Date.parse(today)) / 86_400_000) };
      });
  }

  async vendorList(vc: VendorCaller) {
    const today = istDay();
    const [rows, types, profile] = await Promise.all([this.repo.vendorLicences(vc.vendorId), this.repo.documentTypes(), this.repo.find(vc.vendorId)]);
    const verified = rows.filter((l) => l.status === 'VERIFIED');
    const renewals = new Map<string, LicenceRow>();
    for (const r of rows) if (r.renewsId !== null && (renewals.get(r.renewsId)?.createdAt ?? new Date(0)) < r.createdAt) renewals.set(r.renewsId, r);
    const categories = [...new Set(verified.flatMap((l) => l.categoryIds))].slice(0, 100);
    const qs = categories.map((c) => `categoryIds=${c}`).join('&');
    const [listings, ads] =
      categories.length === 0
        ? [[], []]
        : await Promise.all([
            withTimeout(this.deps.upstreams.call<{ categoryId: string; listings: number; atRisk: number; suspended: number }[]>('product', 'GET', `/internal/products/vendor-supply/${vc.vendorId}/dependents?${qs}`)),
            withTimeout(this.deps.upstreams.call<{ categoryId: string; bookings: number }[]>('ads', 'GET', `/internal/ads/advertisers/by-vendor/${vc.vendorId}/dependents?${qs}`)),
          ]);
    const byCat = new Map((listings ?? []).map((x) => [x.categoryId, x]));
    const adsByCat = new Map((ads ?? []).map((x) => [x.categoryId, x.bookings]));
    const coverage = (profile?.coverage ?? {}) as Record<string, string | null>;
    const sum = (l: LicenceRow, f: (c: string) => number | undefined) => l.categoryIds.reduce((s, c) => s + (f(c) ?? 0), 0);
    return verified.map((l) => {
      const renewal = renewals.get(l.id);
      return {
        licenceId: l.id,
        type: l.type,
        label: types.find((t) => t.key === l.type)?.label ?? l.type,
        number: l.number,
        categoryIds: l.categoryIds,
        validFrom: day(l.validFrom),
        expiresOn: fromDateColumn(l.expiresOn),
        ...licenceBand(fromDateColumn(l.expiresOn), today),
        dependentListings: listings === null ? null : sum(l, (c) => byCat.get(c)?.listings),
        listingsAtRisk: listings === null ? null : sum(l, (c) => byCat.get(c)?.atRisk),
        dependentAds: ads === null ? null : sum(l, (c) => adsByCat.get(c)),
        suspended: l.categoryIds.some((c) => c in coverage && coverage[c] === null),
        renewal: renewal === undefined ? 'NONE' : renewal.status === 'PENDING_VERIFY' ? 'SUBMITTED' : renewal.status === 'REJECTED' ? 'REJECTED' : 'NONE',
        renewalNote: renewal?.status === 'REJECTED' ? renewal.decisionNote : null,
      };
    });
  }

  /** #110: upload the renewed document (vendor_document receipt); staff type and verify it. One open renewal per licence. */
  async renew(vc: VendorCaller, id: string, body: { receipt: string; expiresOn?: string | null }) {
    const file = this.deps.mediaFiles.verify(body.receipt, vc.userId, 'receipt', 'vendor_document');
    return this.deps.runInTransaction(async (tx) => {
      const old = await this.repo.lockLicence(tx, id);
      if (old?.vendorId !== vc.vendorId || old.status !== 'VERIFIED') throw conflict('BAD_STATUS', 'Only a current licence can be renewed');
      if ((await this.repo.pendingRenewal(tx, id)) !== null) throw conflict('RENEWAL_PENDING', 'A renewal of this licence is already with FarmX');
      const l = await this.repo.addLicence(tx, {
        vendorId: vc.vendorId,
        type: old.type,
        number: old.number,
        categoryIds: old.categoryIds,
        expiresOn: body.expiresOn === undefined || body.expiresOn === null ? old.expiresOn : toDateColumn(body.expiresOn),
        fileKey: file.key,
        fileName: file.fileName,
        source: 'VENDOR',
        renewsId: old.id,
        enteredBy: null,
      });
      await this.deps.auditService.record(tx, vendorActor(vc), { action: 'licence.renewal_uploaded', targetType: 'licence', targetId: l.id, after: { renews: old.id } });
      await this.deps.tasksService.open(tx, {
        kind: 'LICENCE_RENEWAL',
        vendorId: vc.vendorId,
        refId: l.id,
        dedupeKey: `LICENCE_RENEWAL:${l.id}`,
        title: `Type and verify the renewed ${old.type} (${old.number})`,
      });
      return { licenceId: old.id, renewalId: l.id, renewal: 'SUBMITTED' as const };
    });
  }

  // ── daily job ──

  /** Expiry reminders at 90 / 60 / 30 days and on expiry (once per band). */
  async reminders(today: string = istDay()): Promise<number> {
    const until = new Date(Date.parse(`${today}T00:00:00Z`) + 90 * 86_400_000);
    let sent = 0;
    for (const l of await this.repo.expiringVerified(until)) {
      const { band, daysLeft } = licenceBand(fromDateColumn(l.expiresOn), today);
      const remind = bandToRemind(band, l.remindedBand);
      if (remind === null) continue;
      sent += await this.deps.runInTransaction(async (tx) => {
        if (!(await this.repo.markLicenceBand(tx, l.id, remind, l.remindedBand))) return 0;
        const title = remind === 'EXPIRED' ? `Licence ${l.number} has expired` : `Licence ${l.number} expires in ${String(daysLeft)} days`;
        const body =
          remind === 'EXPIRED'
            ? 'New quotations, POs and dispatches in its categories are blocked, and listings no other supplier covers stop once stock runs out. Upload the renewal.'
            : `Valid until ${fromDateColumn(l.expiresOn)}. Upload the renewal before then.`;
        await emitVendorEvent(
          tx,
          'vendor.notice.v1',
          { vendorId: l.vendorId, kind: 'licence_expiring', permission: 'vendor_portal.view', ref: l.id, key: `licence:${l.id}:band:${remind}`, vars: { title, body, link: '/licences', high: remind === 'D30' || remind === 'EXPIRED' ? 1 : 0 } },
          l.id,
        );
        return 1;
      });
    }
    return sent;
  }
}
