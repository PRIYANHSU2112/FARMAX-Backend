import type { StatsRange } from '@farmx/common/stats';
import { type ApprovalSla, approvalSlaOf } from '@farmx/common/metrics';
import { AppError, ErrorCode, NotFoundError } from '@farmx/common/errors';
import { type RunInTransaction, type Tx, isUniqueViolation } from '@farmx/database';
import { type UserDeletedV1, VET_EVENTS } from '@farmx/infra/events';

import type { AuthClient } from '../../adapters/auth-client.js';
import { emitVetEvent } from '../../adapters/events.js';
import type { MediaClient } from '../../adapters/media-client.js';
import { CONSULT_MODES } from '../../adapters/modes.js';
import type { PoolVersion } from '../../adapters/pool.js';
import { uuidv7 } from '../../adapters/uuid.js';
import {
  type Farmer,
  type Staff,
  type VetUser,
  staffActor,
  vetUserActor,
} from '../../middleware/guards.js';
import {
  conflict,
  invalid,
  toDate,
  todayIst,
  versionConflict,
  ymd,
} from '../../middleware/http.js';
import { type AuditService, SYSTEM } from '../audit/index.js';
import type { OptionsService } from '../options/index.js';
import type { SettingsService } from '../settings/index.js';
import type { VetsService } from '../vets/index.js';
import type { ApplicationsRepository } from './applications.repository.js';
import {
  APPLICATION_LIMITS,
  type ApplicationSource,
  type ApplicationStatus,
  type ApproveInput,
  type DocumentInput,
  type DraftInput,
  EDITABLE_STATUSES,
  type InviteInput,
  type InviteStatus,
  OPEN_STATUSES,
  REVIEWABLE_STATUSES,
  type StoredDocument,
  type SubmitInput,
} from './applications.types.js';

type ApplicationRow = NonNullable<Awaited<ReturnType<ApplicationsRepository['byId']>>>;
type InviteRow = NonNullable<Awaited<ReturnType<ApplicationsRepository['inviteById']>>>;

const DAY_MS = 86_400_000;

/** Phone shown to staff: last 4 digits only (lists, audit). */
const maskPhone = (phone: string): string => `******${phone.slice(-4)}`;
const docsOf = (a: ApplicationRow): StoredDocument[] => a.documents as unknown as StoredDocument[];
const iso = (d: Date | null): string | null => d?.toISOString() ?? null;

const documentView = (d: StoredDocument, url: string | null) => ({
  id: d.id ?? null,
  type: d.type,
  title: d.title,
  mime: d.mime,
  size: d.size,
  url,
});

/** When the applicant may start again after a rejection (null = now). */
const reapplyAfter = (a: ApplicationRow, waitDays: number, now = Date.now()): Date | null => {
  if (a.status !== 'REJECTED' || a.decidedAt === null) return null;
  const at = new Date(a.decidedAt.getTime() + waitDays * DAY_MS);
  return at.getTime() > now ? at : null;
};

/** The time of the current status (the app's ApplicationState.at). */
const statusAt = (a: ApplicationRow): Date => {
  switch (a.status) {
    case 'APPROVED':
    case 'REJECTED':
      return a.decidedAt ?? a.updatedAt;
    case 'NEEDS_CHANGES':
      return a.changesRequestedAt ?? a.updatedAt;
    case 'WITHDRAWN':
      return a.withdrawnAt ?? a.updatedAt;
    case 'UNDER_REVIEW':
      return a.claimedAt ?? a.updatedAt;
    case 'SUBMITTED':
      return a.submittedAt ?? a.createdAt;
    case 'DRAFT':
      return a.updatedAt;
  }
};

/** Fields both sides see. */
const baseView = (a: ApplicationRow, urls: Record<string, string> | null) => ({
  id: a.id,
  source: a.source,
  status: a.status,
  statusAt: statusAt(a).toISOString(),
  version: a.version,
  name: a.name,
  email: a.email,
  degrees: a.degrees,
  title: a.title,
  about: a.about,
  specialities: a.specialities,
  languages: a.languages,
  territoryCodes: a.territoryCodes,
  serviceAreaNote: a.serviceAreaNote,
  photoUrl: a.photoUrl,
  modes: a.modes,
  practiceSince: a.practiceSince,
  clinic: { name: a.clinicName, address: a.clinicAddress },
  registration: {
    no: a.registrationNo,
    council: a.council,
    validTill: a.registrationValidTill === null ? null : ymd(a.registrationValidTill),
  },
  documents: docsOf(a).map((d) => documentView(d, urls === null ? null : (urls[d.key] ?? null))),
  currentStep: a.currentStep,
  declarations: { version: a.declarationsVersion, acceptedAt: iso(a.declarationsAcceptedAt) },
  submittedAt: iso(a.submittedAt),
  changesNote: a.changesNote,
  changesRequestedAt: iso(a.changesRequestedAt),
  withdrawnAt: iso(a.withdrawnAt),
  decidedAt: iso(a.decidedAt),
  rejectReason: a.rejectReason,
  vetId: a.vetId,
  createdAt: a.createdAt.toISOString(),
  updatedAt: a.updatedAt.toISOString(),
});

/** Staff view: masked phone + who reviews it. */
const staffView = (a: ApplicationRow, urls: Record<string, string> | null) => ({
  ...baseView(a, urls),
  phone: maskPhone(a.phone),
  review: { reviewerId: a.reviewerId, claimedAt: iso(a.claimedAt) },
  decidedBy: a.decidedBy,
});

const inviteView = (i: InviteRow, now = Date.now()) => ({
  id: i.id,
  vetId: i.vetId,
  phone: maskPhone(i.phone),
  /** A PENDING invite past its expiry reads EXPIRED (flipped in the row on the next write). */
  status: i.status === 'PENDING' && i.expiresAt.getTime() <= now ? 'EXPIRED' : i.status,
  expiresAt: i.expiresAt.toISOString(),
  sentCount: i.sentCount,
  lastSentAt: i.lastSentAt.toISOString(),
  createdBy: i.createdBy,
  acceptedBy: i.acceptedBy,
  acceptedAt: iso(i.acceptedAt),
  revokedBy: i.revokedBy,
  revokedAt: iso(i.revokedAt),
  version: i.version,
  createdAt: i.createdAt.toISOString(),
});

/** What a submitted application must contain (paths match the applicant's form). */
const missingFields = (a: ApplicationRow, today: string) => {
  const issues: { path: string; message: string }[] = [];
  const need = (ok: boolean, path: string, message: string) => {
    if (!ok) issues.push({ path: `application.${path}`, message });
  };
  need(a.degrees.length > 0, 'degrees', 'add at least one degree');
  need(a.specialities.length > 0, 'specialities', 'choose at least one speciality');
  need(a.languages.length > 0, 'languages', 'choose at least one language');
  need(a.modes.length > 0, 'modes', 'choose at least one consult mode');
  need(a.registrationNo !== null, 'registrationNo', 'is required');
  need(a.council !== null, 'council', 'is required');
  need(a.registrationValidTill !== null, 'registrationValidTill', 'is required');
  if (a.registrationValidTill !== null)
    need(
      ymd(a.registrationValidTill) >= today,
      'registrationValidTill',
      'the registration has expired',
    );
  need(
    docsOf(a).some((d) => d.type === 'CERTIFICATE'),
    'documents',
    'attach your council registration certificate',
  );
  return issues;
};

/** The registration of a submitted application (the DB CHECK guarantees it). */
const registrationOf = (a: ApplicationRow) => {
  if (a.registrationNo === null || a.council === null || a.registrationValidTill === null)
    throw conflict('INCOMPLETE', 'This application has no complete registration');
  return { no: a.registrationNo, council: a.council, validTill: ymd(a.registrationValidTill) };
};

const DRAFT_KEYS = [
  'name',
  'email',
  'degrees',
  'title',
  'about',
  'specialities',
  'languages',
  'modes',
  'practiceSince',
  'clinicName',
  'clinicAddress',
  'serviceAreaNote',
  'photoUrl',
  'registrationNo',
  'council',
  'currentStep',
] as const satisfies readonly (keyof DraftInput)[];

/** The sent wizard fields (undefined = not sent, null = clear) in storage form. */
const draftData = (input: DraftInput) => {
  const out: Partial<Omit<DraftInput, 'registrationValidTill'>> & {
    registrationValidTill?: Date | null;
  } = {};
  for (const k of DRAFT_KEYS) if (input[k] !== undefined) Object.assign(out, { [k]: input[k] });
  if (input.registrationValidTill !== undefined)
    out.registrationValidTill =
      input.registrationValidTill === null ? null : toDate(input.registrationValidTill);
  return out;
};

const notEditable = (status: ApplicationStatus) =>
  conflict(
    'NOT_EDITABLE',
    status === 'SUBMITTED' || status === 'UNDER_REVIEW'
      ? 'Your application is with the FarmX team; you can edit it if they ask for changes'
      : `This application is ${status}`,
    { status },
  );

const noOpenApplication = () =>
  new NotFoundError('Open application', { details: { reason: 'NO_OPEN_APPLICATION' } });

const ifMatchRequired = () =>
  new AppError(
    ErrorCode.BAD_REQUEST,
    'If-Match header is required: the `version` of your application, e.g. If-Match: "3"',
    400,
  );

/** Unique violations of an invite insert → which live invite blocks it. */
const inviteConflict = (err: unknown): unknown => {
  if (!isUniqueViolation(err)) return err;
  const text = `${JSON.stringify((err as { meta?: unknown }).meta ?? {})} ${err instanceof Error ? err.message : ''}`;
  if (!text.includes('vet_invites')) return err;
  return text.includes('phone')
    ? conflict('PHONE_INVITED', 'This number already has a live invite; revoke it first')
    : conflict('INVITE_PENDING', 'This vet already has a live invite; resend or revoke it');
};

/**
 * Vet onboarding (D-63 phase 2, D-81). Vets apply in the FarmX Vet app with their VET account:
 * a DRAFT saved step by step (If-Match), documents as media receipts, then submit (declarations
 * accepted). Staff claim, request changes, approve (creates the vet profile linked to the
 * applicant's VET account; approver ≠ applicant) or reject. One open application per applicant
 * and per phone (partial uniques); a new one waits `reapplyWaitDays` after a rejection only.
 * Invites link an existing profile to the VET account that signs in with the invited phone.
 */
export class ApplicationsService {
  constructor(
    private readonly deps: {
      config: { SLA_HOLIDAYS?: string };
      applicationsRepository: ApplicationsRepository;
      runInTransaction: RunInTransaction;
      auditService: AuditService;
      optionsService: OptionsService;
      settingsService: SettingsService;
      vetsService: VetsService;
      authClient: AuthClient;
      mediaClient: MediaClient;
      poolVersion: PoolVersion;
    },
  ) {}

  private get repo() {
    return this.deps.applicationsRepository;
  }

  // ── FarmX Vet app (VET accounts) ──

  /** Lists and texts of the Apply wizard. */
  async options() {
    const { optionsService, settingsService } = this.deps;
    const [snap, settings] = await Promise.all([
      optionsService.snapshot(),
      settingsService.snapshot(),
    ]);
    const active = (list: typeof snap.SPECIALITY) =>
      list
        .filter((o) => o.active)
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .map((o) => ({ code: o.code, label: o.label }));
    return {
      specialities: active(snap.SPECIALITY),
      languages: active(snap.LANGUAGE),
      modes: [...CONSULT_MODES],
      documentTypes: ['CERTIFICATE', 'EDUCATION'],
      declarations: settings.applicantDeclarations,
      limits: APPLICATION_LIMITS,
      reapplyWaitDays: settings.reapplyWaitDays,
    };
  }

  /** My newest application (any status) with signed document URLs, or null. */
  async current(user: VetUser) {
    const a = await this.repo.latestOf(user.userId);
    if (a === null) return null;
    const [urls, settings] = await Promise.all([
      this.deps.mediaClient.signRead(docsOf(a).map((d) => d.key)),
      this.deps.settingsService.snapshot(),
    ]);
    return this.applicantView(a, urls, settings.reapplyWaitDays);
  }

  /**
   * Save the wizard. With an open DRAFT / NEEDS_CHANGES application: If-Match = its `version`.
   * Without one: starts a new DRAFT (If-Match absent or 0; `name` required).
   */
  async saveDraft(user: VetUser, ifMatch: number | undefined, input: DraftInput) {
    const { optionsService, settingsService, authClient, runInTransaction } = this.deps;
    if (
      input.registrationValidTill !== undefined &&
      input.registrationValidTill !== null &&
      input.registrationValidTill < todayIst()
    )
      throw invalid('body.registrationValidTill', 'the registration has expired');
    if (input.specialities !== undefined)
      await optionsService.requireCodes('SPECIALITY', input.specialities, 'body.specialities');
    if (input.languages !== undefined)
      await optionsService.requireCodes('LANGUAGE', input.languages, 'body.languages');
    const data = draftData(input);
    const settings = await settingsService.snapshot();
    const latest = await this.repo.latestOf(user.userId);

    if (latest !== null && OPEN_STATUSES.includes(latest.status)) {
      if (!EDITABLE_STATUSES.includes(latest.status)) throw notEditable(latest.status);
      if (ifMatch === undefined) throw ifMatchRequired();
      const row = await runInTransaction(async (tx) => {
        const ok = await this.repo.updateDraft(tx, latest.id, ifMatch, data);
        const after = await this.repo.byId(latest.id, tx);
        if (after === null) throw noOpenApplication();
        if (!ok)
          throw EDITABLE_STATUSES.includes(after.status)
            ? versionConflict(after.version)
            : notEditable(after.status);
        return after;
      });
      return this.applicantView(row, null, settings.reapplyWaitDays);
    }

    if (ifMatch !== undefined && ifMatch !== 0) throw versionConflict(0);
    if (latest?.status === 'APPROVED')
      throw conflict(
        'ALREADY_APPROVED',
        'Your application was approved; sign in again to continue',
      );
    const wait = latest === null ? null : reapplyAfter(latest, settings.reapplyWaitDays);
    if (wait !== null)
      throw conflict('REAPPLY_WAIT', `You can apply again from ${ymd(wait)}`, {
        reapplyAfter: wait.toISOString(),
      });
    const name = input.name;
    if (name === undefined) throw invalid('body.name', 'is required to start an application');
    const phone = await this.verifiedPhone(user, authClient);
    try {
      const row = await runInTransaction((tx) =>
        this.repo.create(tx, {
          ...data,
          applicantUserId: user.userId,
          source: 'VET_APP',
          status: 'DRAFT',
          phone,
          name,
          degrees: input.degrees ?? [],
          specialities: input.specialities ?? [],
          languages: input.languages ?? [],
          modes: input.modes ?? [],
          territoryCodes: [],
          documents: [],
        }),
      );
      return this.applicantView(row, null, settings.reapplyWaitDays);
    } catch (err) {
      if (isUniqueViolation(err))
        throw conflict('APPLICATION_OPEN', 'You already have an open application; reload it');
      throw err;
    }
  }

  /** Attach a certificate / degree file to my DRAFT / NEEDS_CHANGES application. */
  async addDocument(user: VetUser, input: DocumentInput) {
    const file = this.deps.mediaClient.verify(input.receipt, user.userId, 'body.receipt');
    const doc: StoredDocument = {
      id: uuidv7(),
      type: input.type,
      title: input.title,
      key: file.key,
      mime: file.mime,
      size: file.size,
    };
    await this.editDocuments(user, (docs) => {
      if (docs.length >= APPLICATION_LIMITS.documents)
        throw invalid('body', `at most ${String(APPLICATION_LIMITS.documents)} documents`);
      return [...docs, doc];
    });
    return documentView(doc, null);
  }

  async removeDocument(user: VetUser, documentId: string): Promise<void> {
    await this.editDocuments(user, (docs) => {
      if (!docs.some((d) => d.id === documentId)) throw new NotFoundError('Document');
      return docs.filter((d) => d.id !== documentId);
    });
  }

  /** Documents change under the row lock (parallel uploads never lose one). */
  private async editDocuments(
    user: VetUser,
    change: (docs: StoredDocument[]) => StoredDocument[],
  ): Promise<void> {
    const latest = await this.repo.latestOf(user.userId);
    if (latest === null || !OPEN_STATUSES.includes(latest.status)) throw noOpenApplication();
    await this.deps.runInTransaction(async (tx) => {
      await this.repo.lockForUpdate(tx, latest.id);
      const a = await this.repo.byId(latest.id, tx);
      if (a === null) throw noOpenApplication();
      if (!EDITABLE_STATUSES.includes(a.status)) throw notEditable(a.status);
      await this.repo.setDocuments(tx, a.id, change(docsOf(a)));
    });
  }

  /**
   * DRAFT / NEEDS_CHANGES → SUBMITTED with the declarations accepted. Idempotent: a repeat after
   * success answers the submitted application.
   */
  async submit(user: VetUser, input: SubmitInput) {
    const { settingsService, optionsService, runInTransaction, auditService } = this.deps;
    const a = await this.repo.latestOf(user.userId);
    if (a === null || !OPEN_STATUSES.includes(a.status)) throw noOpenApplication();
    const settings = await settingsService.snapshot();
    if (REVIEWABLE_STATUSES.includes(a.status))
      return this.applicantView(a, null, settings.reapplyWaitDays);
    const current = settings.applicantDeclarations.version;
    if (input.declarationsVersion !== current)
      throw conflict(
        'DECLARATIONS_OUTDATED',
        'The declarations changed; read and accept them again',
        { currentVersion: current },
      );
    const issues = missingFields(a, todayIst());
    if (issues.length > 0)
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Validation failed', 422, {
        details: { issues },
      });
    await optionsService.requireCodes('SPECIALITY', a.specialities, 'application.specialities');
    await optionsService.requireCodes('LANGUAGE', a.languages, 'application.languages');
    const resubmitted = a.status === 'NEEDS_CHANGES';
    const now = new Date();
    const row = await runInTransaction(async (tx) => {
      const moved = await this.repo.move(tx, a.id, EDITABLE_STATUSES, 'SUBMITTED', {
        submittedAt: now,
        declarationsVersion: current,
        declarationsAcceptedAt: now,
        reviewerId: null,
        claimedAt: null,
      });
      const after = await this.repo.byId(a.id, tx);
      if (after === null) throw noOpenApplication();
      if (!moved) {
        if (REVIEWABLE_STATUSES.includes(after.status)) return after;
        throw notEditable(after.status);
      }
      await emitVetEvent(
        tx,
        VET_EVENTS.applicationSubmitted,
        {
          applicationId: a.id,
          applicantUserId: a.applicantUserId,
          source: a.source,
          resubmitted,
        },
        `vet_application:${a.id}`,
      );
      await auditService.record(tx, vetUserActor(user), {
        action: resubmitted ? 'vet_application.resubmitted' : 'vet_application.submitted',
        targetType: 'vet_application',
        targetId: a.id,
        after: {
          registrationNo: after.registrationNo,
          council: after.council,
          documents: docsOf(after).length,
          declarationsVersion: current,
        },
      });
      return after;
    });
    return this.applicantView(row, null, settings.reapplyWaitDays);
  }

  /** Withdraw my open application (a new one may start at once). Idempotent. */
  async withdraw(user: VetUser) {
    const { runInTransaction, auditService, settingsService } = this.deps;
    const a = await this.repo.latestOf(user.userId);
    if (a === null) throw noOpenApplication();
    const settings = await settingsService.snapshot();
    if (a.status === 'WITHDRAWN') return this.applicantView(a, null, settings.reapplyWaitDays);
    if (!OPEN_STATUSES.includes(a.status)) throw noOpenApplication();
    const row = await runInTransaction(async (tx) => {
      const moved = await this.repo.move(tx, a.id, OPEN_STATUSES, 'WITHDRAWN', {
        withdrawnAt: new Date(),
      });
      const after = await this.repo.byId(a.id, tx);
      if (after === null) throw noOpenApplication();
      if (!moved) {
        if (after.status === 'WITHDRAWN') return after;
        throw conflict('NOT_OPEN', `This application is ${after.status}`, {
          status: after.status,
        });
      }
      await auditService.record(tx, vetUserActor(user), {
        action: 'vet_application.withdrawn',
        targetType: 'vet_application',
        targetId: a.id,
        before: { status: a.status },
      });
      return after;
    });
    return this.applicantView(row, null, settings.reapplyWaitDays);
  }

  /** The live invite for my phone (staff linked a vet profile to it), or null. */
  async myInvite(user: VetUser) {
    const phone = await this.verifiedPhone(user, this.deps.authClient);
    const invite = await this.repo.pendingInviteForPhone(phone, new Date());
    if (invite === null) return null;
    const vet = (await this.deps.vetsService.briefs([invite.vetId])).get(invite.vetId);
    return {
      id: invite.id,
      vet: vet === undefined ? null : { id: vet.id, name: vet.name, photoUrl: vet.photoUrl },
      expiresAt: invite.expiresAt.toISOString(),
    };
  }

  /** Accept an invite for my phone: the vet profile is linked to my VET account. */
  async acceptInvite(user: VetUser, inviteId: string) {
    const { runInTransaction, vetsService, auditService, poolVersion, authClient } = this.deps;
    const phone = await this.verifiedPhone(user, authClient);
    const invite = await this.repo.inviteById(inviteId);
    const now = new Date();
    // Another phone's invite answers exactly like a missing one.
    if (invite?.phone !== phone || invite.status !== 'PENDING' || invite.expiresAt <= now)
      throw new NotFoundError('Invite');
    try {
      await runInTransaction(async (tx) => {
        if (!(await this.repo.closeInvite(tx, invite.id, 'ACCEPTED', user.userId, now)))
          throw conflict('INVITE_USED', 'This invite is no longer valid');
        await vetsService.lockForUpdate(tx, invite.vetId);
        await vetsService.linkAccount(tx, invite.vetId, user.userId, 'VET');
        await auditService.record(tx, vetUserActor(user), {
          action: 'vet_invite.accepted',
          targetType: 'vet_invite',
          targetId: invite.id,
          after: { vetId: invite.vetId },
        });
      });
    } catch (err) {
      throw vetsService.uniqueConflict(err);
    }
    await poolVersion.bump();
    return { vetId: invite.vetId };
  }

  private async verifiedPhone(user: VetUser, authClient: AuthClient): Promise<string> {
    const contact = await authClient.contact(user.userId);
    if (contact?.phone === null || contact?.phone === undefined || !contact.phoneVerified)
      throw conflict('PHONE_NOT_VERIFIED', 'Verify your phone number first');
    return contact.phone;
  }

  /** auth `user.deleted.v1` (inbox transaction): withdraw open applications, drop contact data. */
  async onAccountDeleted(tx: Tx, data: UserDeletedV1): Promise<void> {
    const rows = await this.repo.redactApplicant(tx, data.userId, new Date());
    for (const a of rows)
      await this.deps.auditService.record(tx, SYSTEM, {
        action: 'vet_application.applicant_deleted',
        targetType: 'vet_application',
        targetId: a.id,
        before: { status: a.status },
        after: {
          status: OPEN_STATUSES.includes(a.status) ? 'WITHDRAWN' : a.status,
          redacted: true,
        },
        reason: 'Applicant account deleted',
      });
  }

  private applicantView(a: ApplicationRow, urls: Record<string, string> | null, waitDays: number) {
    const wait = reapplyAfter(a, waitDays);
    return {
      ...baseView(a, urls),
      phone: a.phone,
      /** The app's ApplicationState.reason: what to change, or why it was rejected. */
      reason:
        a.status === 'NEEDS_CHANGES'
          ? a.changesNote
          : a.status === 'REJECTED'
            ? a.rejectReason
            : null,
      reapplyAfter: wait?.toISOString() ?? null,
    };
  }

  // ── farmer app (D-63; applying moved to the FarmX Vet app) ──

  async mine(farmer: Farmer) {
    return (await this.repo.mine(farmer.userId)).map((a) => staffView(a, null));
  }

  // ── admin ──

  /** D-76 #74: vet applications waiting for staff (one working day). */
  reviewSla(range: StatsRange): Promise<ApprovalSla> {
    return approvalSlaOf(
      range,
      (gte, lt) => this.deps.applicationsRepository.slaRows(gte, lt),
      this.deps.config.SLA_HOLIDAYS,
    );
  }

  async list(q: {
    status?: ApplicationStatus;
    source?: ApplicationSource;
    cursor?: string;
    limit: number;
  }) {
    const rows = await this.repo.list({ ...q, take: q.limit + 1 });
    const items = rows.slice(0, q.limit).map((a) => staffView(a, null));
    return {
      items,
      nextCursor: rows.length > q.limit ? (items.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  async get(id: string) {
    const a = await this.visible(id);
    const urls = await this.deps.mediaClient.signRead(docsOf(a).map((d) => d.key));
    return staffView(a, urls);
  }

  /** Staff never see drafts (not submitted yet). */
  private async visible(id: string): Promise<ApplicationRow> {
    const a = await this.repo.byId(id);
    if (a === null || a.status === 'DRAFT') throw new NotFoundError('Application');
    return a;
  }

  /** Claim for review (SUBMITTED → UNDER_REVIEW), or take over another reviewer's claim. */
  async claim(staff: Staff, id: string) {
    const a = await this.visible(id);
    if (a.applicantUserId === staff.userId)
      throw conflict('MAKER_CHECKER', 'You cannot review your own application');
    if (a.status === 'UNDER_REVIEW' && a.reviewerId === staff.userId) return this.get(id);
    if (!REVIEWABLE_STATUSES.includes(a.status))
      throw conflict('NOT_REVIEWABLE', `This application is ${a.status}`, { status: a.status });
    await this.deps.runInTransaction(async (tx) => {
      const ok =
        a.status === 'UNDER_REVIEW' && a.reviewerId !== null
          ? await this.repo.takeOver(tx, id, a.reviewerId, staff.userId)
          : await this.repo.move(tx, id, ['SUBMITTED'], 'UNDER_REVIEW', {
              reviewerId: staff.userId,
              claimedAt: new Date(),
            });
      if (!ok) throw conflict('STATUS_CHANGED', 'This application changed meanwhile; reload it');
      await this.deps.auditService.record(tx, staffActor(staff), {
        action:
          a.status === 'UNDER_REVIEW'
            ? 'vet_application.claim_taken_over'
            : 'vet_application.claimed',
        targetType: 'vet_application',
        targetId: id,
        before: { status: a.status, reviewerId: a.reviewerId },
        after: { status: 'UNDER_REVIEW', reviewerId: staff.userId },
      });
    });
    return this.get(id);
  }

  /** Send a VET app application back to the applicant with what to change. */
  async requestChanges(staff: Staff, id: string, note: string) {
    const a = await this.visible(id);
    if (a.applicantUserId === staff.userId)
      throw conflict('MAKER_CHECKER', 'You cannot review your own application');
    if (a.source !== 'VET_APP')
      throw conflict(
        'NOT_EDITABLE_SOURCE',
        'A farmer-app application cannot be edited by its applicant; approve or reject it',
      );
    await this.deps.runInTransaction(async (tx) => {
      if (
        !(await this.repo.move(tx, id, REVIEWABLE_STATUSES, 'NEEDS_CHANGES', {
          changesNote: note,
          changesRequestedAt: new Date(),
        }))
      )
        throw conflict('NOT_REVIEWABLE', `This application is ${a.status}`, { status: a.status });
      await this.decided(tx, a, 'NEEDS_CHANGES', null);
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: 'vet_application.changes_requested',
        targetType: 'vet_application',
        targetId: id,
        before: { status: a.status },
        after: { status: 'NEEDS_CHANGES', changesNote: note },
      });
    });
    return this.get(id);
  }

  /**
   * Approve (maker ≠ checker): creates the verified vet profile in the same transaction. A VET
   * app application links the applicant's own account; a farmer-app one links a staff account
   * (`userId`) or invites a vet-app phone (`invitePhone`, never the applicant's farmer number).
   */
  async approve(staff: Staff, id: string, input: ApproveInput) {
    const { vetsService, optionsService, settingsService, authClient, runInTransaction } =
      this.deps;
    const a = await this.visible(id);
    if (!REVIEWABLE_STATUSES.includes(a.status))
      throw conflict('ALREADY_DECIDED', `This application is ${a.status}`, { status: a.status });
    if (a.applicantUserId === staff.userId || input.userId === staff.userId)
      throw conflict(
        'MAKER_CHECKER',
        'You cannot approve your own application or link your own account',
      );
    const nodeId = input.kind === 'FARMX' ? (input.nodeId ?? null) : null;
    vetsService.requireManage(staff, { kind: input.kind, nodeId });
    const reg = registrationOf(a);
    if (reg.validTill < todayIst())
      throw conflict('REGISTRATION_EXPIRED', 'The registration in this application has expired');

    let link: { userId: string; type: 'VET' | 'INTERNAL' } | null = null;
    if (a.source === 'VET_APP') {
      if (input.userId !== undefined || input.invitePhone !== undefined)
        throw invalid('body', 'a FarmX Vet app application is linked to its applicant');
      const applicant = await authClient.contact(a.applicantUserId);
      if (applicant?.userType !== 'VET' || applicant.status !== 'ACTIVE')
        throw conflict('APPLICANT_UNAVAILABLE', "The applicant's account is not active");
      link = { userId: a.applicantUserId, type: 'VET' };
    } else if (input.userId !== undefined) {
      await vetsService.requireStaffUser(input.userId);
      link = { userId: input.userId, type: 'INTERNAL' };
    } else if (input.invitePhone !== undefined) {
      await this.requireInvitablePhone(input.invitePhone, 'body.invitePhone');
    } else {
      throw invalid(
        'body.invitePhone',
        'give the vet-app phone to invite, or a staff account (userId)',
      );
    }

    await optionsService.requireCodes('SPECIALITY', a.specialities, 'application.specialities');
    await optionsService.requireCodes('LANGUAGE', a.languages, 'application.languages');
    const settings = await settingsService.snapshot();
    const fee = input.fee ?? Number(settings.defaultFee);
    const docs = docsOf(a);
    const now = new Date();
    const invitePhone = input.invitePhone;
    try {
      const vetId = await runInTransaction(async (tx) => {
        // Decide FIRST: a parallel approver blocks on this row, then gets 409.
        if (
          !(await this.repo.move(tx, id, REVIEWABLE_STATUSES, 'APPROVED', {
            decidedBy: staff.userId,
            decidedAt: now,
          }))
        )
          throw conflict('ALREADY_DECIDED', 'This application was decided by someone else');
        const vet = await vetsService.createFromApplication(tx, staff, {
          applicantUserId: a.applicantUserId,
          userId: link?.userId ?? null,
          linkedUserType: link?.type ?? null,
          kind: input.kind,
          nodeId,
          name: a.name,
          photoUrl: a.photoUrl,
          degrees: a.degrees,
          title: a.title,
          about: a.about,
          specialities: a.specialities,
          languages: a.languages,
          territoryCodes: input.territoryCodes ?? a.territoryCodes,
          serviceTypes: input.serviceTypes,
          modes: a.modes,
          clinicName: a.clinicName,
          clinicAddress: a.clinicAddress,
          practiceSince: a.practiceSince,
          registrationNo: reg.no,
          council: reg.council,
          registrationValidTill: reg.validTill,
          fee,
          documents: docs.map((d) => ({ type: d.type, title: d.title, key: d.key, mime: d.mime })),
        });
        await this.repo.setVetId(tx, id, vet.id);
        const invite =
          invitePhone === undefined
            ? null
            : await this.createInviteInTx(
                tx,
                staff,
                vet.id,
                invitePhone,
                settings.inviteTtlDays,
                now,
              );
        await this.decided(tx, a, 'APPROVED', vet.id);
        await this.deps.auditService.record(tx, staffActor(staff), {
          action: 'vet_application.approved',
          targetType: 'vet_application',
          targetId: id,
          after: {
            vetId: vet.id,
            kind: input.kind,
            nodeId,
            linkedUserId: link?.userId ?? null,
            linkedUserType: link?.type ?? null,
            inviteId: invite?.id ?? null,
          },
        });
        await this.deps.auditService.record(tx, staffActor(staff), {
          action: 'vet.created_from_application',
          targetType: 'vet',
          targetId: vet.id,
          after: { applicationId: id, registrationNo: reg.no, council: reg.council },
        });
        return vet.id;
      });
      await this.deps.poolVersion.bump();
      return { ...(await this.get(id)), vetId };
    } catch (err) {
      throw vetsService.uniqueConflict(inviteConflict(err));
    }
  }

  async reject(staff: Staff, id: string, reason: string) {
    const a = await this.visible(id);
    if (a.applicantUserId === staff.userId)
      throw conflict('MAKER_CHECKER', 'You cannot decide your own application');
    await this.deps.runInTransaction(async (tx) => {
      if (
        !(await this.repo.move(tx, id, [...REVIEWABLE_STATUSES, 'NEEDS_CHANGES'], 'REJECTED', {
          decidedBy: staff.userId,
          decidedAt: new Date(),
          rejectReason: reason,
        }))
      )
        throw conflict('ALREADY_DECIDED', `This application is ${a.status}`, { status: a.status });
      await this.decided(tx, a, 'REJECTED', null);
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: 'vet_application.rejected',
        targetType: 'vet_application',
        targetId: id,
        reason,
      });
    });
    return this.get(id);
  }

  /** Push to the applicant (ids and statuses only; notes stay here). */
  private decided(
    tx: Tx,
    a: ApplicationRow,
    status: 'APPROVED' | 'REJECTED' | 'NEEDS_CHANGES',
    vetId: string | null,
  ): Promise<void> {
    return emitVetEvent(
      tx,
      VET_EVENTS.applicationDecided,
      { applicationId: a.id, applicantUserId: a.applicantUserId, source: a.source, status, vetId },
      `vet_application:${a.id}`,
    );
  }

  // ── invites (admin) ──

  async listInvites(q: { vetId?: string; status?: InviteStatus; cursor?: string; limit: number }) {
    const rows = await this.repo.listInvites({ ...q, take: q.limit + 1 });
    const items = rows.slice(0, q.limit).map((i) => inviteView(i));
    return {
      items,
      nextCursor: rows.length > q.limit ? (items.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  /**
   * Invite a vet profile to the FarmX Vet app account of a phone (a new number, a vet created by
   * staff, a farmer-app applicant). Accepting moves the link to that account.
   */
  async invite(staff: Staff, input: InviteInput) {
    const { vetsService, settingsService, runInTransaction, auditService } = this.deps;
    const vet = await vetsService.visibleVet(staff, input.vetId, 'vets.manage');
    if (vet.status === 'INACTIVE')
      throw conflict('VET_INACTIVE', 'Reactivate this vet before inviting an account');
    const owner = await this.requireInvitablePhone(input.phone, 'body.phone');
    if (owner !== null && owner.id === vet.userId)
      throw conflict('ALREADY_LINKED', 'This number already signs in as this vet');
    const settings = await settingsService.snapshot();
    const now = new Date();
    try {
      const invite = await runInTransaction(async (tx) => {
        const row = await this.createInviteInTx(
          tx,
          staff,
          vet.id,
          input.phone,
          settings.inviteTtlDays,
          now,
        );
        await auditService.record(tx, staffActor(staff), {
          action: 'vet_invite.created',
          targetType: 'vet_invite',
          targetId: row.id,
          after: { vetId: vet.id, phone: maskPhone(input.phone) },
        });
        return row;
      });
      return inviteView(invite);
    } catch (err) {
      throw inviteConflict(err);
    }
  }

  /** Send again with a fresh expiry (capped by `inviteMaxSends`). */
  async resendInvite(staff: Staff, id: string) {
    const { settingsService, runInTransaction, auditService } = this.deps;
    const invite = await this.visibleInvite(staff, id);
    if (invite.status !== 'PENDING')
      throw conflict('INVITE_CLOSED', `This invite is ${invite.status}`, {
        status: invite.status,
      });
    const settings = await settingsService.snapshot();
    if (invite.sentCount >= settings.inviteMaxSends)
      throw conflict(
        'INVITE_SEND_LIMIT',
        'This invite was sent too many times; revoke it and invite again',
      );
    const expiresAt = new Date(Date.now() + settings.inviteTtlDays * DAY_MS);
    const row = await runInTransaction(async (tx) => {
      if (!(await this.repo.resendInvite(tx, id, settings.inviteMaxSends, expiresAt)))
        throw conflict('INVITE_CHANGED', 'This invite changed meanwhile; reload it');
      await auditService.record(tx, staffActor(staff), {
        action: 'vet_invite.resent',
        targetType: 'vet_invite',
        targetId: id,
        after: { sentCount: invite.sentCount + 1 },
      });
      return this.repo.inviteById(id, tx);
    });
    if (row === null) throw new NotFoundError('Invite');
    return inviteView(row);
  }

  async revokeInvite(staff: Staff, id: string, reason: string) {
    const invite = await this.visibleInvite(staff, id);
    const row = await this.deps.runInTransaction(async (tx) => {
      if (!(await this.repo.closeInvite(tx, id, 'REVOKED', staff.userId, new Date())))
        throw conflict('INVITE_CLOSED', `This invite is ${invite.status}`, {
          status: invite.status,
        });
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: 'vet_invite.revoked',
        targetType: 'vet_invite',
        targetId: id,
        reason,
      });
      return this.repo.inviteById(id, tx);
    });
    if (row === null) throw new NotFoundError('Invite');
    return inviteView(row);
  }

  /** An invite of a vet the caller may manage; else 404 / 403 (same scope as the vet). */
  private async visibleInvite(staff: Staff, id: string): Promise<InviteRow> {
    const invite = await this.repo.inviteById(id);
    if (invite === null) throw new NotFoundError('Invite');
    await this.deps.vetsService.visibleVet(staff, invite.vetId, 'vets.manage');
    return invite;
  }

  /** A phone may be invited unless it belongs to a non-VET account (users.phone is unique). */
  private async requireInvitablePhone(phone: string, path: string) {
    const owner = await this.deps.authClient.byPhone(phone);
    if (owner !== null && owner.userType !== 'VET')
      throw conflict(
        'PHONE_IN_USE',
        'This number belongs to a farmer or staff account; use another number for the FarmX Vet app',
        { path },
      );
    return owner;
  }

  private async createInviteInTx(
    tx: Tx,
    staff: Staff,
    vetId: string,
    phone: string,
    ttlDays: number,
    now: Date,
  ) {
    await this.repo.expireStale(tx, { phone, vetId }, now);
    return this.repo.createInvite(tx, {
      vetId,
      phone,
      expiresAt: new Date(now.getTime() + ttlDays * DAY_MS),
      createdBy: staff.userId,
    });
  }
}
