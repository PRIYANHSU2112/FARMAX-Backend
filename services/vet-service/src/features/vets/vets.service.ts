import { isSuperAdmin } from '@farmx/common/auth';
import { sumCounts, toCounts } from '@farmx/common/stats';
import { ForbiddenError, NotFoundError, ServiceUnavailableError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { type UserDeletedV1, type UserStatusChangedV1, VET_EVENTS } from '@farmx/infra/events';
import {
  type RunInTransaction,
  type Tx,
  isUniqueViolation,
  uniqueViolationFields,
} from '@farmx/database';

import type { AuthClient } from '../../adapters/auth-client.js';
import { emitVetEvent } from '../../adapters/events.js';
import type { MediaClient } from '../../adapters/media-client.js';
import type { PoolVersion, Presence } from '../../adapters/pool.js';
import { allowedFrom } from '../../adapters/transitions.js';
import { type Staff, staffActor } from '../../middleware/guards.js';
import {
  addDays,
  conflict,
  daysBetween,
  invalid,
  toDate,
  todayIst,
  versionConflict,
  ymd,
} from '../../middleware/http.js';
import type { ConsultationsService } from '../consultations/index.js';
import { type AuditService, SYSTEM } from '../audit/index.js';
import type { OptionsService } from '../options/index.js';
import type { SettingsService } from '../settings/index.js';
import type { VetsRepository } from './vets.repository.js';
import { canAccessVet, experienceYears, ratingOf, registrationValid } from './vets.rules.js';
import { VET_TRANSITIONS } from './vets.transitions.js';
import type {
  AdminListQuery,
  AppAccessChange,
  MyDocumentInput,
  RenewalInput,
  DoctorProfileUpdate,
  DocumentInput,
  DocumentUpdate,
  StatusChange,
  VetInput,
  VetUpdate,
} from './vets.types.js';

export type VetRow = NonNullable<Awaited<ReturnType<VetsRepository['byId']>>>;
type DocumentRow = NonNullable<Awaited<ReturnType<VetsRepository['documentById']>>>;

const REGISTRATION_FIELDS = ['registrationNo', 'council', 'registrationValidTill'] as const;

/** auth statuses that put the linked vet on hold (hidden, not bookable). D-81. */
const ACCOUNT_HOLDS: ReadonlySet<string> = new Set([
  'PENDING_DELETION',
  'SUSPENDED',
  'DEACTIVATED',
]);

/** Registration reminders: stage 1 at ≤ 30 days left, 2 at ≤ 7, 3 at ≤ 1. */
const REMINDER_STAGES = [
  { stage: 1, days: 30 },
  { stage: 2, days: 7 },
  { stage: 3, days: 1 },
] as const;

const notAVet = () =>
  new NotFoundError('Vet profile', {
    details: { reason: 'NOT_A_VET' },
  });

/** Admin view of a vet (every field the farmer screens show + the controls). */
const adminView = (v: VetRow, today: string) => ({
  id: v.id,
  userId: v.userId,
  /** VET = FarmX Vet app account, INTERNAL = web doctor panel (D-81); null = not linked. */
  linkedUserType: v.linkedUserType,
  kind: v.kind,
  nodeId: v.nodeId,
  name: v.name,
  photoUrl: v.photoUrl,
  degrees: v.degrees,
  title: v.title,
  about: v.about,
  specialities: v.specialities,
  languages: v.languages,
  territoryCodes: v.territoryCodes,
  serviceTypes: v.serviceTypes,
  modes: v.modes,
  clinic: { name: v.clinicName, address: v.clinicAddress },
  practiceSince: v.practiceSince,
  experienceYears: experienceYears(v.practiceSince, today),
  registration: {
    no: v.registrationNo,
    council: v.council,
    validTill: ymd(v.registrationValidTill),
    validToday: registrationValid(ymd(v.registrationValidTill), today),
    verified: v.registrationVerifiedAt !== null,
    verifiedAt: v.registrationVerifiedAt?.toISOString() ?? null,
    verifiedBy: v.registrationVerifiedBy,
    updatedBy: v.registrationUpdatedBy,
  },
  fee: v.fee.toFixed(2),
  status: v.status,
  statusReason: v.statusReason,
  onboardedVia: v.onboardedVia,
  /** The linked account is not ACTIVE in auth (deletion pending, suspended, closed): hidden. */
  accountHold: v.accountHold,
  appAccess: {
    suspended: v.appAccessSuspendedAt !== null,
    suspendedAt: v.appAccessSuspendedAt?.toISOString() ?? null,
  },
  /** A registration renewal the vet sent, waiting for staff to verify it. */
  renewal:
    v.renewalValidTill === null
      ? null
      : {
          validTill: ymd(v.renewalValidTill),
          documentId: v.renewalDocumentId,
          requestedAt: v.renewalRequestedAt?.toISOString() ?? null,
        },
  rating: ratingOf(v.ratingSum, v.ratingCount),
  reviewCount: v.ratingCount,
  consultCount: v.consultCount,
  version: v.version,
  createdAt: v.createdAt.toISOString(),
  updatedAt: v.updatedAt.toISOString(),
});

const documentView = (d: DocumentRow, url: string | null) => ({
  id: d.id,
  type: d.type,
  title: d.title,
  specialities: d.specialities,
  hasFile: d.mediaKey !== null,
  mime: d.mime,
  url,
  isPublic: d.isPublic,
  sortOrder: d.sortOrder,
  version: d.version,
});

/**
 * Vet profiles (D-63 phase 2). Admin rules: warehouse-scoped staff see / change only the
 * FARMX vets of their warehouses (others answer 404); freelance vets need GLOBAL grants.
 * Registration data has a maker (who last entered it) and a checker (who verifies): never the
 * same person, and never the vet themself. Writes bump the farmer pool version after commit.
 */
/** What a consultation card shows of its vet. */
export interface VetBrief {
  id: string;
  name: string;
  photoUrl: string | null;
  degrees: string[];
  title: string | null;
  userId: string | null;
  /** VET = FarmX Vet app user, INTERNAL = web doctor panel (D-81 push routing). */
  linkedUserType: string | null;
  ratingSum: number;
  ratingCount: number;
}

export class VetsService {
  constructor(
    private readonly deps: {
      vetsRepository: VetsRepository;
      runInTransaction: RunInTransaction;
      auditService: AuditService;
      optionsService: OptionsService;
      settingsService: SettingsService;
      authClient: AuthClient;
      mediaClient: MediaClient;
      poolVersion: PoolVersion;
      presence: Presence;
      logger: Logger;
      consultationsService: ConsultationsService;
    },
  ) {}

  private get repo() {
    return this.deps.vetsRepository;
  }

  // ── admin ──

  /** Vet counts of the caller's scope. */
  async stats(staff: Staff) {
    const scope = staff.access.scope('vets.view');
    const { rows, unverified } = await this.repo.stats(scope === 'ALL' ? undefined : [...scope]);
    return {
      total: sumCounts(rows),
      byStatus: toCounts(rows.map((r) => ({ key: r.status, count: r.count }))),
      byKind: toCounts(rows.map((r) => ({ key: r.kind, count: r.count }))),
      /** Registration not verified by a second person yet. */
      unverified,
    };
  }

  async adminList(staff: Staff, q: AdminListQuery) {
    const scope = staff.access.scope('vets.view');
    const empty = { items: [], nextCursor: null, limit: q.limit };
    let nodeIds: string[] | undefined;
    if (scope !== 'ALL') {
      if (q.kind !== undefined && q.kind !== 'FARMX') return empty;
      nodeIds = q.nodeId === undefined ? [...scope] : scope.includes(q.nodeId) ? [q.nodeId] : [];
      if (nodeIds.length === 0) return empty;
    }
    const rows = await this.repo.list({
      ...(q.status === undefined ? {} : { status: q.status }),
      ...(q.kind === undefined ? {} : { kind: q.kind }),
      ...(scope === 'ALL' && q.nodeId !== undefined ? { nodeId: q.nodeId } : {}),
      ...(q.q === undefined ? {} : { q: q.q }),
      ...(nodeIds === undefined ? {} : { nodeIds }),
      ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
      take: q.limit + 1,
    });
    const today = todayIst();
    const items = rows.slice(0, q.limit).map((v) => adminView(v, today));
    return {
      items,
      nextCursor: rows.length > q.limit ? (items.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  async adminGet(staff: Staff, id: string) {
    const vet = await this.visibleVet(staff, id, 'vets.view');
    const docs = await this.repo.documents(id, false);
    const urls = await this.deps.mediaClient.signRead(
      docs.map((d) => d.mediaKey).filter((k): k is string => k !== null),
    );
    return {
      ...adminView(vet, todayIst()),
      documents: docs.map((d) =>
        documentView(d, d.mediaKey === null ? null : (urls[d.mediaKey] ?? null)),
      ),
    };
  }

  async create(staff: Staff, input: VetInput) {
    this.requireManage(staff, { kind: input.kind, nodeId: input.nodeId ?? null });
    await this.checkCodes(input);
    if (input.userId !== undefined && input.userId !== null)
      await this.requireStaffUser(input.userId);
    const fee = input.fee ?? Number((await this.deps.settingsService.snapshot()).defaultFee);
    const today = todayIst();
    try {
      const created = await this.deps.runInTransaction(async (tx) => {
        const vet = await this.repo.create(tx, {
          kind: input.kind,
          nodeId: input.kind === 'FARMX' ? (input.nodeId ?? null) : null,
          userId: input.userId ?? null,
          linkedUserType: (input.userId ?? null) === null ? null : 'INTERNAL',
          name: input.name,
          photoUrl: input.photoUrl ?? null,
          degrees: input.degrees,
          title: input.title ?? null,
          about: input.about ?? null,
          specialities: input.specialities,
          languages: input.languages,
          territoryCodes: input.territoryCodes ?? [],
          serviceTypes: input.serviceTypes,
          modes: input.modes,
          clinicName: input.clinicName ?? null,
          clinicAddress: input.clinicAddress ?? null,
          practiceSince: input.practiceSince ?? null,
          registrationNo: input.registrationNo,
          council: input.council,
          registrationValidTill: toDate(input.registrationValidTill),
          registrationUpdatedBy: staff.userId,
          fee,
          createdBy: staff.userId,
        });
        await this.deps.auditService.record(tx, staffActor(staff), {
          action: 'vet.created',
          targetType: 'vet',
          targetId: vet.id,
          after: adminView(vet, today),
        });
        return adminView(vet, today);
      });
      await this.deps.poolVersion.bump();
      return created;
    } catch (err) {
      throw this.uniqueConflict(err);
    }
  }

  async update(staff: Staff, id: string, ifMatch: number, input: VetUpdate) {
    const vet = await this.visibleVet(staff, id, 'vets.manage');
    const kind = input.kind ?? vet.kind;
    const nodeId = kind !== 'FARMX' ? null : input.nodeId !== undefined ? input.nodeId : vet.nodeId;
    if (kind !== vet.kind || nodeId !== vet.nodeId) this.requireManage(staff, { kind, nodeId });
    if (kind === 'FARMX' && nodeId === null)
      throw invalid('body.nodeId', 'is required for a FARMX vet');
    await this.checkCodes(input);
    if (input.userId !== undefined && input.userId !== null && input.userId !== vet.userId)
      await this.requireStaffUser(input.userId);
    const registrationChanged = REGISTRATION_FIELDS.some((f) => {
      if (input[f] === undefined) return false;
      const current = f === 'registrationValidTill' ? ymd(vet.registrationValidTill) : vet[f];
      return input[f] !== current;
    });
    const today = todayIst();
    try {
      const updated = await this.deps.runInTransaction(async (tx) => {
        const ok = await this.repo.update(tx, id, ifMatch, {
          kind,
          nodeId,
          ...pick(input, [
            'userId',
            'name',
            'photoUrl',
            'degrees',
            'title',
            'about',
            'specialities',
            'languages',
            'territoryCodes',
            'serviceTypes',
            'modes',
            'clinicName',
            'clinicAddress',
            'practiceSince',
            'registrationNo',
            'council',
            'fee',
          ]),
          // Staff link web-panel accounts here; VET app accounts come through invites (D-81).
          ...(input.userId === undefined || input.userId === vet.userId
            ? {}
            : { linkedUserType: input.userId === null ? null : 'INTERNAL', accountHold: null }),
          ...(input.registrationValidTill === undefined
            ? {}
            : { registrationValidTill: toDate(input.registrationValidTill) }),
          ...(registrationChanged
            ? {
                registrationUpdatedBy: staff.userId,
                registrationVerifiedAt: null,
                registrationVerifiedBy: null,
                registrationReminderStage: 0,
              }
            : {}),
        });
        const after = await this.repo.byId(id, tx);
        if (after === null) throw new NotFoundError('Vet');
        if (!ok) throw versionConflict(after.version);
        await this.deps.auditService.record(tx, staffActor(staff), {
          action: registrationChanged ? 'vet.updated_registration_reset' : 'vet.updated',
          targetType: 'vet',
          targetId: id,
          before: adminView(vet, today),
          after: adminView(after, today),
        });
        return adminView(after, today);
      });
      if (vet.userId !== null && updated.userId !== vet.userId)
        await this.deps.presence.offline(id);
      await this.deps.poolVersion.bump();
      return updated;
    } catch (err) {
      throw this.uniqueConflict(err);
    }
  }

  /**
   * Leave / block / deactivate / reactivate (reason required, audited). Runs under an explicit
   * FOR UPDATE on the vet row (phase 3 adds the future-bookings check here). Back to ACTIVE needs
   * a registration valid today.
   */
  async changeStatus(staff: Staff, id: string, input: StatusChange) {
    const vet = await this.visibleVet(staff, id, 'vets.manage');
    const today = todayIst();
    if (input.to === 'ACTIVE' && !registrationValid(ymd(vet.registrationValidTill), today))
      throw conflict('REGISTRATION_NOT_VALID', 'The registration has expired; renew it first');
    const updated = await this.deps.runInTransaction(async (tx) => {
      await this.repo.lockForUpdate(tx, id);
      // Leave / block / deactivate: future holds expire; paid or paying consults → 409
      // BOOKINGS_AFFECTED until an admin reassigns or cancels them (D-63 #22 / #38).
      if (input.to !== 'ACTIVE')
        await this.deps.consultationsService.guardVetChange(tx, id, () => true);
      const ok = await this.repo.changeStatus(
        tx,
        id,
        input.to,
        allowedFrom(VET_TRANSITIONS, input.to),
        input.reason,
      );
      const after = await this.repo.byId(id, tx);
      if (after === null) throw new NotFoundError('Vet');
      if (!ok)
        throw conflict('INVALID_TRANSITION', `A ${after.status} vet cannot become ${input.to}`);
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: 'vet.status_changed',
        targetType: 'vet',
        targetId: id,
        before: { status: vet.status },
        after: { status: after.status },
        reason: input.reason,
      });
      return adminView(after, today);
    });
    if (updated.status !== 'ACTIVE') await this.deps.presence.offline(id);
    await this.deps.poolVersion.bump();
    return updated;
  }

  /** Checker step: not the maker of the registration data and not the vet themself. */
  async verifyRegistration(staff: Staff, id: string) {
    const vet = await this.visibleVet(staff, id, 'vets.manage');
    if (
      (vet.registrationUpdatedBy === staff.userId && !isSuperAdmin(staff)) ||
      vet.userId === staff.userId
    )
      throw conflict(
        'MAKER_CHECKER',
        'Someone other than the person who entered the registration (and not the vet) must verify it',
      );
    const today = todayIst();
    if (!registrationValid(ymd(vet.registrationValidTill), today))
      throw conflict('REGISTRATION_EXPIRED', 'The registration has expired; renew it first');
    if (vet.registrationVerifiedAt !== null)
      throw conflict('ALREADY_VERIFIED', 'This registration is already verified');
    const updated = await this.deps.runInTransaction(async (tx) => {
      const ok = await this.repo.verify(tx, id, vet.version, staff.userId);
      const after = await this.repo.byId(id, tx);
      if (after === null) throw new NotFoundError('Vet');
      if (!ok) throw versionConflict(after.version);
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: 'vet.registration_verified',
        targetType: 'vet',
        targetId: id,
        after: {
          registrationNo: after.registrationNo,
          council: after.council,
          validTill: ymd(after.registrationValidTill),
        },
      });
      return adminView(after, today);
    });
    await this.deps.poolVersion.bump();
    return updated;
  }

  // ── documents ──

  async addDocument(staff: Staff, vetId: string, input: DocumentInput) {
    await this.visibleVet(staff, vetId, 'vets.manage');
    if (input.type === 'CERTIFICATE' && input.receipt === undefined)
      throw invalid('body.receipt', 'a certificate needs its file');
    if (input.specialities !== undefined)
      await this.deps.optionsService.requireCodes(
        'SPECIALITY',
        input.specialities,
        'body.specialities',
      );
    const file =
      input.receipt === undefined
        ? null
        : this.deps.mediaClient.verify(input.receipt, staff.userId, 'body.receipt');
    return this.deps.runInTransaction(async (tx) => {
      const doc = await this.repo.createDocument(tx, {
        vetId,
        type: input.type,
        title: input.title,
        specialities: input.specialities ?? [],
        mediaKey: file?.key ?? null,
        mime: file?.mime ?? null,
        isPublic: input.isPublic ?? false,
        sortOrder: input.sortOrder ?? 0,
        createdBy: staff.userId,
      });
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: 'vet_document.added',
        targetType: 'vet_document',
        targetId: doc.id,
        after: documentView(doc, null),
      });
      return documentView(doc, null);
    });
  }

  async updateDocument(
    staff: Staff,
    vetId: string,
    docId: string,
    ifMatch: number,
    input: DocumentUpdate,
  ) {
    await this.visibleVet(staff, vetId, 'vets.manage');
    const before = await this.ownDocument(vetId, docId);
    if (input.specialities !== undefined)
      await this.deps.optionsService.requireCodes(
        'SPECIALITY',
        input.specialities,
        'body.specialities',
      );
    return this.deps.runInTransaction(async (tx) => {
      const ok = await this.repo.updateDocument(tx, docId, ifMatch, {
        ...pick(input, ['title', 'specialities', 'isPublic', 'sortOrder']),
      });
      const after = await this.repo.documentById(docId, tx);
      if (after === null) throw new NotFoundError('Document');
      if (!ok) {
        if (!after.active) throw conflict('DOCUMENT_INACTIVE', 'This document was removed');
        throw versionConflict(after.version);
      }
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: 'vet_document.updated',
        targetType: 'vet_document',
        targetId: docId,
        before: documentView(before, null),
        after: documentView(after, null),
      });
      return documentView(after, null);
    });
  }

  async deactivateDocument(staff: Staff, vetId: string, docId: string, reason: string) {
    await this.visibleVet(staff, vetId, 'vets.manage');
    const doc = await this.ownDocument(vetId, docId);
    if (!doc.active) throw conflict('DOCUMENT_INACTIVE', 'This document was already removed');
    return this.deps.runInTransaction(async (tx) => {
      if (!(await this.repo.updateDocument(tx, docId, doc.version, { active: false })))
        throw conflict('DOCUMENT_INACTIVE', 'This document was already removed');
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: 'vet_document.removed',
        targetType: 'vet_document',
        targetId: docId,
        reason,
      });
      return { id: docId, active: false };
    });
  }

  // ── doctor (own profile) ──

  async me(staff: Staff) {
    const vet = await this.vetOfUser(staff.userId);
    const online = (await this.deps.presence.onlineIds())?.has(vet.id) ?? null;
    return { ...adminView(vet, todayIst()), online };
  }

  async updateMe(staff: Staff, ifMatch: number, input: DoctorProfileUpdate) {
    const vet = await this.vetOfUser(staff.userId);
    if (input.languages !== undefined)
      await this.deps.optionsService.requireCodes('LANGUAGE', input.languages, 'body.languages');
    const today = todayIst();
    const updated = await this.deps.runInTransaction(async (tx) => {
      const ok = await this.repo.update(tx, vet.id, ifMatch, {
        ...pick(input, ['photoUrl', 'about', 'languages', 'clinicName', 'clinicAddress']),
      });
      const after = await this.repo.byId(vet.id, tx);
      if (after === null) throw notAVet();
      if (!ok) throw versionConflict(after.version);
      await this.deps.auditService.record(tx, staffActor(staff, 'VET'), {
        action: 'vet.profile_self_updated',
        targetType: 'vet',
        targetId: vet.id,
        before: adminView(vet, today),
        after: adminView(after, today),
      });
      return adminView(after, today);
    });
    await this.deps.poolVersion.bump();
    return updated;
  }

  /** Online / offline toggle of the doctor panel. Only an ACTIVE vet can go online. */
  async setPresence(staff: Staff, online: boolean) {
    const vet = await this.vetOfUser(staff.userId);
    if (!online) {
      await this.deps.presence.offline(vet.id);
      return { vetId: vet.id, online: false };
    }
    return this.heartbeat(staff);
  }

  async heartbeat(staff: Staff) {
    const vet = await this.vetOfUser(staff.userId);
    if (vet.status !== 'ACTIVE')
      throw conflict('VET_NOT_ACTIVE', `A ${vet.status} vet cannot go online`);
    try {
      await this.deps.presence.heartbeat(vet.id);
    } catch (err) {
      throw new ServiceUnavailableError('Presence is unavailable; try again', { cause: err });
    }
    return { vetId: vet.id, online: true, expiresInSeconds: 90 };
  }

  // ── for other features (through index.ts) ──

  /** A vet the staff caller may see (`vets.view`) or change (`vets.manage`); else 404 / 403. */
  async visibleVet(staff: Staff, id: string, key: 'vets.view' | 'vets.manage'): Promise<VetRow> {
    const vet = await this.repo.byId(id);
    if (vet === null || !canAccessVet(staff.access, vet, 'vets.view'))
      throw new NotFoundError('Vet');
    if (key === 'vets.manage' && !canAccessVet(staff.access, vet, 'vets.manage'))
      throw new ForbiddenError();
    return vet;
  }

  /** The vet profile linked to a staff user (doctor routes); 404 NOT_A_VET otherwise. */
  async vetOfUser(userId: string): Promise<VetRow> {
    const vet = await this.repo.byUserId(userId);
    if (vet === null) throw notAVet();
    if (vet.appAccessSuspendedAt !== null)
      throw new ForbiddenError('Your doctor access is paused; contact the FarmX vet desk', {
        details: { reason: 'APP_ACCESS_SUSPENDED' },
      });
    return vet;
  }

  /** Explicit FOR UPDATE on the vet row (availability edits). */
  async lockForUpdate(tx: Tx, vetId: string): Promise<void> {
    if (!(await this.repo.lockForUpdate(tx, vetId))) throw new NotFoundError('Vet');
  }

  /** FOR KEY SHARE on the vet row (every booking path); 404 when it does not exist. */
  async lockKeyShare(tx: Tx, vetId: string) {
    const row = await this.repo.lockKeyShare(tx, vetId);
    if (row === null) throw new NotFoundError('Vet');
    return row;
  }

  /** FOR SHARE on the vet row (Rx issue); 404 when it does not exist. */
  async lockShare(tx: Tx, vetId: string) {
    const row = await this.repo.lockShare(tx, vetId);
    if (row === null) throw new NotFoundError('Vet');
    return row;
  }

  /** Explicit FOR UPDATE on several vets (holiday edits). */
  lockManyForUpdate(tx: Tx, vetIds: readonly string[]): Promise<void> {
    return this.repo.lockManyForUpdate(tx, vetIds);
  }

  /** Vet ids a scoped staff caller covers for `key`; undefined = GLOBAL (every vet). */
  async scopedVetIds(
    staff: Staff,
    key: 'vets.view' | 'vets.manage',
  ): Promise<string[] | undefined> {
    const scope = staff.access.scope(key);
    if (scope === 'ALL') return undefined;
    return (await this.repo.idsOfNodes(scope)).map((v) => v.id);
  }

  /** Card data of several vets, by id (missing ids are left out). */
  async briefs(ids: readonly string[]) {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map<string, VetBrief>();
    const rows = await this.repo.briefs(unique);
    return new Map<string, VetBrief>(rows.map((v) => [v.id, v]));
  }

  /** +1 finished consultation (in the completing transaction). */
  bumpConsultCount(tx: Tx, vetId: string): Promise<void> {
    return this.repo.bumpConsultCount(tx, vetId);
  }

  /** ±rating on the totals (reviews; FOR NO KEY UPDATE, never blocked by booking KEY SHARE locks, #50). */
  adjustRatingInTx(tx: Tx, vetId: string, sum: number, count: number): Promise<void> {
    return this.repo.adjustRating(tx, vetId, sum, count);
  }

  /** The vets a holiday applies to (global → every live vet; else the warehouse's vets). */
  async vetIdsForHoliday(nodeId: string | null, tx?: Tx): Promise<string[]> {
    return (await this.repo.idsForHoliday(nodeId, tx)).map((v) => v.id);
  }

  /** Vets farmers may see (directory pool). */
  bookable(): Promise<VetRow[]> {
    return this.repo.bookable(toDate(todayIst()));
  }

  /** One vet farmers may see + its public documents (with 5-minute signed URLs). */
  async publicProfile(vetId: string) {
    const today = todayIst();
    const vet = await this.repo.byId(vetId);
    if (
      vet?.status !== 'ACTIVE' ||
      vet.userId === null ||
      vet.accountHold !== null ||
      vet.appAccessSuspendedAt !== null ||
      vet.registrationVerifiedAt === null ||
      !registrationValid(ymd(vet.registrationValidTill), today)
    )
      return null;
    const docs = await this.repo.documents(vetId, true);
    const urls = await this.deps.mediaClient.signRead(
      docs.map((d) => d.mediaKey).filter((k): k is string => k !== null),
    );
    return {
      vet,
      documents: docs.map((d) => ({
        id: d.id,
        type: d.type,
        title: d.title,
        specialities: d.specialities,
        url: d.mediaKey === null ? null : (urls[d.mediaKey] ?? null),
      })),
    };
  }

  /**
   * Applications: create the profile of an approved freelance / warehouse vet inside the
   * approval transaction. The approver (≠ applicant) is the checker, so the registration is
   * verified at once.
   */
  async createFromApplication(
    tx: Tx,
    staff: Staff,
    data: Omit<VetInput, 'fee'> & {
      fee: number;
      documents: { type: 'CERTIFICATE' | 'EDUCATION'; title: string; key: string; mime: string }[];
      applicantUserId: string;
      /** VET = the applicant's own FarmX Vet app account; INTERNAL = a web-panel account. */
      linkedUserType: 'VET' | 'INTERNAL' | null;
    },
  ): Promise<VetRow> {
    const vet = await this.repo.create(tx, {
      kind: data.kind,
      nodeId: data.kind === 'FARMX' ? (data.nodeId ?? null) : null,
      userId: data.userId ?? null,
      linkedUserType: (data.userId ?? null) === null ? null : data.linkedUserType,
      onboardedVia: 'SELF',
      name: data.name,
      photoUrl: data.photoUrl ?? null,
      degrees: data.degrees,
      title: data.title ?? null,
      about: data.about ?? null,
      specialities: data.specialities,
      languages: data.languages,
      territoryCodes: data.territoryCodes ?? [],
      serviceTypes: data.serviceTypes,
      modes: data.modes,
      clinicName: data.clinicName ?? null,
      clinicAddress: data.clinicAddress ?? null,
      practiceSince: data.practiceSince ?? null,
      registrationNo: data.registrationNo,
      council: data.council,
      registrationValidTill: toDate(data.registrationValidTill),
      registrationUpdatedBy: data.applicantUserId,
      registrationVerifiedAt: new Date(),
      registrationVerifiedBy: staff.userId,
      fee: data.fee,
      createdBy: staff.userId,
    });
    await this.repo.createDocuments(
      tx,
      data.documents.map((d, i) => ({
        vetId: vet.id,
        type: d.type,
        title: d.title,
        mediaKey: d.key,
        mime: d.mime,
        sortOrder: i,
        createdBy: staff.userId,
      })),
    );
    return vet;
  }

  /** Lint helpers shared with applications. */
  requireManage(staff: Staff, vet: { kind: string; nodeId: string | null }): void {
    if (vet.kind === 'FARMX' && vet.nodeId === null)
      throw invalid('body.nodeId', 'is required for a FARMX vet');
    if (!canAccessVet(staff.access, vet, 'vets.manage')) throw new ForbiddenError();
  }

  /** The user must be an INTERNAL (staff) account. */
  async requireStaffUser(userId: string): Promise<void> {
    const contact = await this.deps.authClient.contact(userId);
    if (contact === null) throw invalid('body.userId', 'no such user');
    if (contact.userType !== 'INTERNAL')
      throw invalid('body.userId', 'must be a staff (INTERNAL) account');
  }

  async checkCodes(input: { specialities?: string[]; languages?: string[] }): Promise<void> {
    const { optionsService } = this.deps;
    if (input.specialities !== undefined)
      await optionsService.requireCodes('SPECIALITY', input.specialities, 'body.specialities');
    if (input.languages !== undefined)
      await optionsService.requireCodes('LANGUAGE', input.languages, 'body.languages');
  }

  /** Unique violations of `vets` → 409 with the field that clashed. */
  uniqueConflict(err: unknown): unknown {
    if (!isUniqueViolation(err)) return err;
    // The driver reports either the fields or the index name (vets_userId_key).
    const text = [
      ...uniqueViolationFields(err),
      JSON.stringify((err as { meta?: unknown }).meta ?? {}),
      err instanceof Error ? err.message : '',
    ].join(' ');
    if (text.includes('userId'))
      return conflict('USER_ALREADY_VET', 'This account is already linked to a vet');
    return conflict(
      'REGISTRATION_TAKEN',
      'Another vet already has this council registration number',
    );
  }

  // ── D-81: linked account, app access, account events, own documents, renewal ──

  /** Approvals / invites: link an account to a vet inside the caller's transaction. */
  async linkAccount(tx: Tx, vetId: string, userId: string, type: 'VET' | 'INTERNAL') {
    await this.repo.linkAccount(tx, vetId, userId, type);
  }

  /**
   * Admin: pause / resume the linked account's doctor access (lost phone, misuse). Paused = every
   * doctor route answers 403 APP_ACCESS_SUSPENDED and farmers cannot see or book the vet.
   */
  async setAppAccess(staff: Staff, id: string, input: AppAccessChange) {
    const vet = await this.visibleVet(staff, id, 'vets.manage');
    const suspend = input.action === 'SUSPEND';
    if (suspend && vet.userId === null)
      throw conflict('NOT_LINKED', 'No account is linked to this vet');
    const today = todayIst();
    const updated = await this.deps.runInTransaction(async (tx) => {
      if (!(await this.repo.setAppAccess(tx, id, suspend ? staff.userId : null)))
        throw suspend
          ? conflict('ALREADY_SUSPENDED', 'App access is already paused')
          : conflict('NOT_SUSPENDED', 'App access is not paused');
      const after = await this.repo.byId(id, tx);
      if (after === null) throw new NotFoundError('Vet');
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: suspend ? 'vet.app_access_suspended' : 'vet.app_access_restored',
        targetType: 'vet',
        targetId: id,
        before: { suspended: vet.appAccessSuspendedAt !== null },
        after: { suspended: suspend },
        reason: input.reason,
      });
      return adminView(after, today);
    });
    if (suspend) await this.deps.presence.offline(id);
    await this.deps.poolVersion.bump();
    return updated;
  }

  /**
   * auth `user.status_changed.v1`, inside the inbox transaction: a linked account that is not
   * ACTIVE (deletion pending, suspended, closed) hides its vet from farmers and blocks bookings;
   * ACTIVE again (deletion cancelled, suspension lifted) restores it. LOCKED / PENDING_VERIFICATION
   * are short and change nothing. Pool / presence writes are idempotent (60 s TTL bounds a stale
   * pool if the transaction rolls back).
   */
  async onAccountStatus(tx: Tx, data: UserStatusChangedV1): Promise<void> {
    const hold = ACCOUNT_HOLDS.has(data.status)
      ? data.status
      : data.status === 'ACTIVE'
        ? null
        : undefined;
    if (hold === undefined) return;
    const vet = await this.repo.byUserIdForUpdate(tx, data.userId);
    if (vet === null || vet.accountHold === hold) return;
    await this.repo.setAccountHold(tx, vet.id, hold);
    await this.deps.auditService.record(tx, SYSTEM, {
      action: hold === null ? 'vet.account_hold_lifted' : 'vet.account_hold_set',
      targetType: 'vet',
      targetId: vet.id,
      before: { accountHold: vet.accountHold },
      after: { accountHold: hold },
      reason: `Linked account is ${data.status}`,
    });
    if (hold !== null) await this.deps.presence.offline(vet.id);
    await this.deps.poolVersion.bump();
  }

  /**
   * auth `user.deleted.v1` (purge after the grace period, or an admin delete): the profile becomes
   * INACTIVE and anonymous (photo, bio, clinic address gone; account unlinked). Name and
   * registration stay: signed prescriptions and notes are legal records (D-81 decision 12).
   */
  async onAccountDeleted(tx: Tx, data: UserDeletedV1): Promise<void> {
    const vet = await this.repo.byUserIdForUpdate(tx, data.userId);
    if (vet === null) return;
    if (vet.status !== 'INACTIVE')
      await this.repo.changeStatus(
        tx,
        vet.id,
        'INACTIVE',
        allowedFrom(VET_TRANSITIONS, 'INACTIVE'),
        'Account deleted',
      );
    await this.repo.anonymize(tx, vet.id);
    await this.deps.auditService.record(tx, SYSTEM, {
      action: 'vet.account_deleted',
      targetType: 'vet',
      targetId: vet.id,
      before: { status: vet.status, linkedUserType: vet.linkedUserType },
      after: { status: 'INACTIVE', linked: false },
      reason: 'Linked account deleted',
    });
    await this.deps.presence.offline(vet.id);
    await this.deps.poolVersion.bump();
  }

  /** The vet's own documents (all, with 5-minute signed URLs). */
  async myDocuments(staff: Staff) {
    const vet = await this.vetOfUser(staff.userId);
    const docs = await this.repo.documents(vet.id, false);
    const urls = await this.deps.mediaClient.signRead(
      docs.map((d) => d.mediaKey).filter((k): k is string => k !== null),
    );
    return docs.map((d) =>
      documentView(d, d.mediaKey === null ? null : (urls[d.mediaKey] ?? null)),
    );
  }

  /** The vet adds a certificate / degree file. Private until staff make it public. */
  async addMyDocument(staff: Staff, input: MyDocumentInput) {
    const vet = await this.vetOfUser(staff.userId);
    const file = this.deps.mediaClient.verify(input.receipt, staff.userId, 'body.receipt');
    if (input.specialities !== undefined)
      await this.deps.optionsService.requireCodes(
        'SPECIALITY',
        input.specialities,
        'body.specialities',
      );
    return this.deps.runInTransaction(async (tx) => {
      const doc = await this.repo.createDocument(tx, {
        vetId: vet.id,
        type: input.type,
        title: input.title,
        specialities: input.specialities ?? [],
        mediaKey: file.key,
        mime: file.mime,
        isPublic: false,
        sortOrder: 100,
        createdBy: staff.userId,
      });
      await this.deps.auditService.record(tx, staffActor(staff, 'VET'), {
        action: 'vet_document.self_added',
        targetType: 'vet_document',
        targetId: doc.id,
        after: documentView(doc, null),
      });
      return documentView(doc, null);
    });
  }

  /**
   * The vet sends a renewed council registration (new valid-till + the certificate file). It
   * stays a request until someone else verifies it (maker ≠ checker); a newer request replaces
   * an older one.
   */
  async requestRenewal(staff: Staff, input: RenewalInput) {
    const vet = await this.vetOfUser(staff.userId);
    const today = todayIst();
    if (input.validTill <= today) throw invalid('body.validTill', 'must be a future date');
    if (input.validTill <= ymd(vet.registrationValidTill))
      throw invalid('body.validTill', 'must be later than the current registration');
    const file = this.deps.mediaClient.verify(input.receipt, staff.userId, 'body.receipt');
    const updated = await this.deps.runInTransaction(async (tx) => {
      await this.repo.lockForUpdate(tx, vet.id);
      const doc = await this.repo.createDocument(tx, {
        vetId: vet.id,
        type: 'CERTIFICATE',
        title: `Registration renewal (valid till ${input.validTill})`,
        specialities: [],
        mediaKey: file.key,
        mime: file.mime,
        isPublic: false,
        sortOrder: 100,
        createdBy: staff.userId,
      });
      await this.repo.setRenewal(tx, vet.id, {
        validTill: toDate(input.validTill),
        documentId: doc.id,
      });
      const after = await this.repo.byId(vet.id, tx);
      if (after === null) throw notAVet();
      await this.deps.auditService.record(tx, staffActor(staff, 'VET'), {
        action: 'vet.registration_renewal_requested',
        targetType: 'vet',
        targetId: vet.id,
        after: { validTill: input.validTill, documentId: doc.id },
      });
      return adminView(after, today);
    });
    return updated;
  }

  /** Staff verify the vet's renewal: it becomes the registration (verified by the checker). */
  async verifyRenewal(staff: Staff, id: string) {
    const vet = await this.visibleVet(staff, id, 'vets.manage');
    if (vet.renewalValidTill === null || vet.renewalDocumentId === null)
      throw conflict('NO_RENEWAL', 'There is no registration renewal to verify');
    if (vet.userId === staff.userId)
      throw conflict('MAKER_CHECKER', 'A vet cannot verify their own registration');
    const renewal = { validTill: vet.renewalValidTill, documentId: vet.renewalDocumentId };
    const today = todayIst();
    const updated = await this.deps.runInTransaction(async (tx) => {
      if (
        !(await this.repo.applyRenewal(tx, id, renewal, staff.userId, vet.userId ?? staff.userId))
      )
        throw conflict('RENEWAL_CHANGED', 'The renewal changed meanwhile; reload and try again');
      const after = await this.repo.byId(id, tx);
      if (after === null) throw new NotFoundError('Vet');
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: 'vet.registration_renewed',
        targetType: 'vet',
        targetId: id,
        before: { validTill: ymd(vet.registrationValidTill) },
        after: { validTill: ymd(renewal.validTill), documentId: renewal.documentId },
      });
      return adminView(after, today);
    });
    await this.deps.poolVersion.bump();
    return updated;
  }

  /** Staff turn down the renewal (wrong file / date): the vet sends a new one. */
  async rejectRenewal(staff: Staff, id: string, reason: string) {
    const vet = await this.visibleVet(staff, id, 'vets.manage');
    if (vet.renewalValidTill === null)
      throw conflict('NO_RENEWAL', 'There is no registration renewal to reject');
    const today = todayIst();
    return this.deps.runInTransaction(async (tx) => {
      await this.repo.lockForUpdate(tx, id);
      await this.repo.setRenewal(tx, id, null);
      const after = await this.repo.byId(id, tx);
      if (after === null) throw new NotFoundError('Vet');
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: 'vet.registration_renewal_rejected',
        targetType: 'vet',
        targetId: id,
        before: { validTill: ymd(vet.renewalValidTill ?? vet.registrationValidTill) },
        reason,
      });
      return adminView(after, today);
    });
  }

  // ── jobs ──

  /** Daily: ACTIVE / ON_LEAVE vets with a lapsed registration → BLOCKED (cannot prescribe). */
  async blockExpiredRegistrations(): Promise<{ blocked: number }> {
    const { runInTransaction, auditService, logger } = this.deps;
    const rows = await this.repo.expiring(toDate(todayIst()));
    let blocked = 0;
    for (const row of rows) {
      try {
        const done = await runInTransaction(async (tx) => {
          await this.repo.lockForUpdate(tx, row.id);
          const ok = await this.repo.changeStatus(
            tx,
            row.id,
            'BLOCKED',
            allowedFrom(VET_TRANSITIONS, 'BLOCKED'),
            'Registration expired',
          );
          // A lapsed registration blocks at once (no 409): future holds expire; booked consults
          // stay for an admin to reassign (logged below).
          if (ok) {
            const left = await this.deps.consultationsService.guardVetChange(
              tx,
              row.id,
              () => true,
              {
                enforce: false,
              },
            );
            if (left > 0)
              logger.warn(
                { vetId: row.id, bookings: left },
                'blocked vet has booked consultations; reassign them',
              );
          }
          if (ok)
            await auditService.record(tx, SYSTEM, {
              action: 'vet.blocked_registration_expired',
              targetType: 'vet',
              targetId: row.id,
              before: { status: row.status },
              after: { status: 'BLOCKED' },
              reason: `Registration valid till ${ymd(row.registrationValidTill)}`,
            });
          return ok;
        });
        if (done) {
          blocked += 1;
          await this.deps.presence.offline(row.id);
        }
      } catch (err) {
        logger.error({ err, vetId: row.id }, 'registration expiry failed');
      }
    }
    if (blocked > 0) await this.deps.poolVersion.bump();
    return { blocked };
  }

  /**
   * Daily (D-81): registration ends in ≤ 30 / 7 / 1 days → one push each (stage moves forward
   * only, so a repeated or missed run neither doubles nor drops a reminder).
   */
  async remindRegistrations(): Promise<{ sent: number }> {
    const { runInTransaction, logger } = this.deps;
    const today = todayIst();
    const rows = await this.repo.remindable(toDate(today), toDate(addDays(today, 30)));
    let sent = 0;
    for (const row of rows) {
      const validTill = ymd(row.registrationValidTill);
      const daysLeft = daysBetween(today, validTill);
      const stage = REMINDER_STAGES.findLast((s) => daysLeft <= s.days);
      if (stage === undefined || stage.stage <= row.registrationReminderStage) continue;
      if (row.userId === null) continue;
      const userId = row.userId;
      try {
        const done = await runInTransaction(async (tx) => {
          if (
            !(await this.repo.advanceReminder(
              tx,
              row.id,
              row.registrationReminderStage,
              stage.stage,
            ))
          )
            return false;
          await emitVetEvent(
            tx,
            VET_EVENTS.registrationExpiring,
            {
              vetId: row.id,
              userId,
              recipientApp: row.linkedUserType === 'VET' ? 'VET' : 'INTERNAL',
              validTill,
              daysLeft,
            },
            `vet:${row.id}`,
          );
          return true;
        });
        if (done) sent += 1;
      } catch (err) {
        logger.error({ err, vetId: row.id }, 'registration reminder failed');
      }
    }
    return { sent };
  }

  private async ownDocument(vetId: string, docId: string): Promise<DocumentRow> {
    const doc = await this.repo.documentById(docId);
    if (doc?.vetId !== vetId) throw new NotFoundError('Document');
    return doc;
  }
}

/** The defined keys of `input` (undefined = "not sent"; null = "clear"). */
function pick<T extends object>(input: T, keys: readonly (keyof T)[]): Partial<T> {
  const out: Partial<T> = {};
  for (const k of keys) if (input[k] !== undefined) out[k] = input[k];
  return out;
}
