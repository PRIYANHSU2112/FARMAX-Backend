import { isSuperAdmin } from '@farmx/common/auth';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import { actorOf, atVersion, conflict, found, inStatus } from '../../shared/helpers.js';
import type { ApplicationRow, QueueQuery } from './applications.repository.js';
import { type DocTypeLite, displayMobile, kycActors, maskEmail, maskPhone, requiredTypes } from './applications.rules.js';
import { certView, docView } from './applications.service.js';

export interface KycInput {
  expectedVersion: number;
  legalName: string;
  pan: string;
  cin?: string | null;
  kycGstin: string;
  stateCode: string;
  address: object;
  note?: string | null;
  reason: string;
}

const sod = (caller: Caller, app: ApplicationRow) => {
  if (kycActors(app).includes(caller.userId) && !isSuperAdmin(caller))
    throw conflict('SOD_VIOLATION', 'You typed or verified the KYC of this application; another person must decide it');
};

/**
 * D-79 staff side of onboarding (`/admin/vendors/applications`). Staff A (vendors.kyc_review)
 * opens the review, types the KYC from the documents (no OCR), confirms the identity, reviews each
 * file and records registry checks; staff B (vendors.approve) signs the checks off and decides.
 * Every action has a reason and an audit row; the decision is never made by staff A (SOD_VIOLATION).
 */
export class ApplicationsReview {
  constructor(
    private readonly deps: Pick<Cradle, 'applicationsRepository' | 'applicationsService' | 'runInTransaction' | 'auditService' | 'vendorMaster' | 'profilesService' | 'sagasService' | 'mediaFiles' | 'tasksService' | 'logger'>,
  ) {}

  private get repo() {
    return this.deps.applicationsRepository;
  }

  private async locked(tx: Tx, id: string, expected: number | null, allowed: readonly string[]): Promise<ApplicationRow> {
    await this.repo.lock(tx, id);
    const row = found(await this.repo.find(id, tx), 'Application');
    if (row.erasedAt !== null) throw conflict('ERASED', 'This application was erased');
    return inStatus(expected === null ? row : atVersion(row, expected, 'Application'), allowed);
  }

  async queue(q: QueueQuery) {
    return this.repo.queue(q);
  }

  /** Detail; KYC fields (PAN, CIN, Aadhaar last 4, mobile, emails) only with vendors.kyc_view, audited. */
  async detail(caller: Caller, id: string) {
    const app = found(await this.repo.find(id), 'Application');
    const kyc = await caller.has('vendors.kyc_view');
    const [docs, checks, types] = await Promise.all([this.repo.allDocuments(id), this.repo.registryChecks(id), this.deps.vendorMaster.allDocumentTypes() as Promise<DocTypeLite[]>]);
    if (kyc)
      await this.deps.runInTransaction((tx) => this.deps.auditService.record(tx, actorOf(caller), { action: 'application.kyc_viewed', targetType: 'application', targetId: id }));
    const hide = <T>(v: T, masked: T): T => (kyc ? v : masked);
    return {
      id: app.id,
      appNo: app.appNo,
      status: app.status,
      companyName: app.companyName,
      registeredAddress: hide(app.registeredAddress, '••••'),
      companyEmail: hide(app.companyEmail, maskEmail(app.companyEmail)),
      gstin: app.gstin,
      contactName: app.contactName,
      contactEmail: hide(app.contactEmail, maskEmail(app.contactEmail)),
      mobile: hide(displayMobile(app.mobile), maskPhone(app.mobile)),
      categoryIds: app.categoryIds,
      signatoryName: app.signatoryName,
      signatoryAadhaarLast4: hide(app.signatoryAadhaarLast4, app.signatoryAadhaarLast4 === null ? null : '••••'),
      mobileVerifiedAt: app.mobileVerifiedAt,
      kyc: {
        legalName: app.legalName,
        pan: hide(app.pan, app.pan === null ? null : `••••••${app.pan.slice(-4)}`),
        cin: app.cin,
        gstin: app.kycGstin,
        stateCode: app.stateCode,
        address: hide(app.address, app.address === null ? null : { masked: true }),
        note: app.kycNote,
        enteredBy: app.kycEnteredBy,
        enteredAt: app.kycEnteredAt,
        identityConfirmedBy: app.identityConfirmedBy,
        identityConfirmedAt: app.identityConfirmedAt,
      },
      required: requiredTypes(types, app.categoryIds).map((t) => ({ key: t.key, label: t.label, kind: t.kind })),
      documents: docs.filter((d) => d.kind === 'DOCUMENT').map((d) => ({ ...docView(d), reviewedBy: d.reviewedBy, reviewedAt: d.reviewedAt, replacesId: d.replacesId, sha256: d.fileSha256 })),
      certifications: docs.filter((d) => d.kind !== 'DOCUMENT').map((d) => ({ ...certView(d), reviewedBy: d.reviewedBy, reviewedAt: d.reviewedAt, replacesId: d.replacesId })),
      registryChecks: checks,
      consentAt: app.consentAt,
      submittedAt: app.submittedAt,
      reviewStartedBy: app.reviewStartedBy,
      reviewStartedAt: app.reviewStartedAt,
      returnedAt: app.returnedAt,
      returnNote: app.returnNote,
      decidedBy: app.decidedBy,
      decidedAt: app.decidedAt,
      decisionReason: app.decisionReason,
      previousId: app.previousId,
      vendorId: app.vendorId,
      sagaId: app.sagaId,
      erasureRequestedBy: app.erasureRequestedBy,
      erasureRequestedAt: app.erasureRequestedAt,
      erasedAt: app.erasedAt,
      version: app.version,
    };
  }

  /** A stored file (vendors.kyc_view), audited; streamed, never a bare storage URL. */
  async file(caller: Caller, id: string, docId: string) {
    const doc = found(await this.repo.document(id, docId), 'Document');
    if (doc.status === 'ERASED') throw conflict('ERASED', 'This file was erased');
    await this.deps.runInTransaction((tx) =>
      this.deps.auditService.record(tx, actorOf(caller), { action: 'application.file_viewed', targetType: 'application', targetId: id, after: { docId } }),
    );
    const f = await this.deps.mediaFiles.read(doc.fileKey);
    return { ...f, fileName: doc.fileName };
  }

  async startReview(caller: Caller, id: string, body: { expectedVersion: number; reason: string }) {
    await this.deps.runInTransaction(async (tx) => {
      const app = await this.locked(tx, id, body.expectedVersion, ['SUBMITTED']);
      await this.repo.update(tx, app.id, { status: 'IN_REVIEW', reviewStartedBy: caller.userId, reviewStartedAt: new Date() });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'application.review_started', targetType: 'application', targetId: id, reason: body.reason });
    });
    return this.detail(caller, id);
  }

  /** Staff A types the KYC from the documents (makes them a KYC actor: they cannot decide). */
  async enterKyc(caller: Caller, id: string, body: KycInput) {
    await this.deps.runInTransaction(async (tx) => {
      const app = await this.locked(tx, id, body.expectedVersion, ['IN_REVIEW']);
      if (app.decidedBy === caller.userId && !isSuperAdmin(caller)) throw conflict('SOD_VIOLATION', 'You decided this application before; another person types the KYC');
      const data = {
        legalName: body.legalName.trim(),
        pan: body.pan.toUpperCase(),
        cin: body.cin?.toUpperCase() ?? null,
        kycGstin: body.kycGstin.toUpperCase(),
        stateCode: body.stateCode,
        address: body.address,
        kycNote: body.note ?? null,
      };
      await this.repo.update(tx, app.id, { ...data, kycEnteredBy: caller.userId, kycEnteredAt: new Date() });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'application.kyc_entered',
        targetType: 'application',
        targetId: id,
        // Audit keeps that it changed, not the numbers.
        after: { legalName: data.legalName, gstinMatches: data.kycGstin === app.gstin, stateCode: data.stateCode },
        reason: body.reason,
      });
    });
    return this.detail(caller, id);
  }

  async confirmIdentity(caller: Caller, id: string, body: { expectedVersion: number; reason: string }) {
    await this.deps.runInTransaction(async (tx) => {
      const app = await this.locked(tx, id, body.expectedVersion, ['IN_REVIEW']);
      if (app.mobileVerifiedAt === null || app.signatoryName === null) throw conflict('NOT_READY', 'The signatory mobile is not OTP-verified');
      await this.repo.update(tx, app.id, { identityConfirmedBy: caller.userId, identityConfirmedAt: new Date() });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'application.identity_confirmed', targetType: 'application', targetId: id, reason: body.reason });
    });
    return this.detail(caller, id);
  }

  /** Accept a file, or return it with a reason (the applicant re-uploads it, #33). `problem` = missing pages etc. */
  async reviewDocument(caller: Caller, id: string, docId: string, body: { decision: 'ACCEPT' | 'RETURN'; problem?: string | null; reason: string }) {
    await this.deps.runInTransaction(async (tx) => {
      await this.locked(tx, id, null, ['IN_REVIEW']);
      const doc = found(await this.repo.document(id, docId, tx), 'Document');
      const to = body.decision === 'ACCEPT' ? 'ACCEPTED' : 'RETURNED';
      const ok = await this.repo.setDocument(tx, doc.id, ['UPLOADED', 'ACCEPTED', 'RETURNED'], {
        status: to,
        problem: body.problem ?? null,
        returnReason: to === 'RETURNED' ? body.reason : null,
        reviewedBy: caller.userId,
        reviewedAt: new Date(),
      });
      if (!ok) throw conflict('BAD_STATUS', 'This file is no longer on the application', { status: doc.status });
      await this.deps.auditService.record(tx, actorOf(caller), { action: `application.document_${to.toLowerCase()}`, targetType: 'application', targetId: id, after: { docId }, reason: body.reason });
    });
    return this.detail(caller, id);
  }

  async addRegistryCheck(caller: Caller, id: string, body: { check: string; source: string; result: string; checkedAt: string; note?: string | null }) {
    await this.deps.runInTransaction(async (tx) => {
      await this.locked(tx, id, null, ['IN_REVIEW']);
      const row = await this.repo.addRegistryCheck(tx, {
        applicationId: id,
        check: body.check,
        source: body.source,
        result: body.result,
        note: body.note ?? null,
        checkedAt: new Date(body.checkedAt),
        enteredBy: caller.userId,
      });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'application.registry_checked', targetType: 'application', targetId: id, after: { checkId: row.id, check: body.check, result: body.result } });
    });
    return this.detail(caller, id);
  }

  /** Registry entry ≠ sign-off (SOD_VIOLATION). */
  async signOffRegistryCheck(caller: Caller, id: string, checkId: string, reason: string) {
    await this.deps.runInTransaction(async (tx) => {
      await this.locked(tx, id, null, ['IN_REVIEW']);
      const check = found(await this.repo.registryCheck(checkId, tx), 'Registry check');
      if (check.applicationId !== id) throw conflict('BAD_STATUS', 'This check belongs to another application');
      if (check.enteredBy === caller.userId && !isSuperAdmin(caller)) throw conflict('SOD_VIOLATION', 'You recorded this check; another person signs it off');
      if (!(await this.repo.signOffRegistryCheck(tx, checkId, caller.userId))) throw conflict('BAD_STATUS', 'Already signed off');
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'application.registry_signed_off', targetType: 'application', targetId: id, after: { checkId }, reason });
    });
    return this.detail(caller, id);
  }

  /** Back to the applicant: the returned files and the note show on the tracker (#32). */
  async returnToApplicant(caller: Caller, id: string, body: { expectedVersion: number; note: string }) {
    const app = await this.deps.runInTransaction(async (tx) => {
      const cur = await this.locked(tx, id, body.expectedVersion, ['IN_REVIEW']);
      sod(caller, cur);
      const out = await this.repo.update(tx, cur.id, { status: 'RETURNED', returnedAt: new Date(), returnNote: body.note });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'application.returned', targetType: 'application', targetId: id, reason: body.note });
      return out;
    });
    await this.deps.applicationsService.mail(app, `returned:${app.id}:${String(app.version)}`, `FarmX vendor application ${app.appNo}: action needed`, [
      `Hello ${app.contactName},`,
      '',
      `Our team needs a few changes to application ${app.appNo}:`,
      body.note,
      '',
      'Ask for a resume link on the FarmX vendor site, fix the items and submit again.',
    ]);
    return this.detail(caller, id);
  }

  async reject(caller: Caller, id: string, body: { expectedVersion: number; reason: string }) {
    const app = await this.deps.runInTransaction(async (tx) => {
      const cur = await this.locked(tx, id, body.expectedVersion, ['SUBMITTED', 'IN_REVIEW']);
      sod(caller, cur);
      const out = await this.repo.update(tx, cur.id, { status: 'REJECTED', decidedBy: caller.userId, decidedAt: new Date(), decisionReason: body.reason });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'application.rejected', targetType: 'application', targetId: id, reason: body.reason });
      return out;
    });
    await this.deps.applicationsService.mail(app, `rejected:${app.id}`, `FarmX vendor application ${app.appNo}: decision`, [
      `Hello ${app.contactName},`,
      '',
      `We could not approve application ${app.appNo} for ${app.companyName}:`,
      body.reason,
      '',
      'You can apply again from the status page (your details are filled in for you).',
    ]);
    return this.detail(caller, id);
  }

  /** Why approval is refused (empty = ready). Exported through the detail for the admin screen. */
  private async approvalBlockers(tx: Tx, app: ApplicationRow): Promise<string[]> {
    const [docs, checks, types] = await Promise.all([
      this.repo.documents(app.id, tx),
      this.repo.registryChecks(app.id, tx),
      this.deps.vendorMaster.allDocumentTypes() as Promise<DocTypeLite[]>,
    ]);
    const accepted = new Set(docs.filter((d) => d.status === 'ACCEPTED').map((d) => d.type));
    return [
      ...(app.kycEnteredAt === null || app.legalName === null || app.stateCode === null || app.address === null ? ['KYC not typed yet'] : []),
      ...(app.identityConfirmedAt === null ? ['Identity not confirmed'] : []),
      ...requiredTypes(types, app.categoryIds)
        .filter((t) => !accepted.has(t.key))
        .map((t) => `Not accepted: ${t.label}`),
      ...(docs.some((d) => d.status === 'UPLOADED' || d.status === 'RETURNED') ? ['Some files are not reviewed'] : []),
      ...(checks.some((c) => c.check === 'GSTIN' && c.result === 'PASS' && c.signedOffAt !== null) ? [] : ['GSTIN registry check not passed and signed off']),
      ...(checks.some((c) => c.signedOffAt === null) ? ['Some registry checks are not signed off'] : []),
      ...(checks.some((c) => c.result === 'FAIL' && c.signedOffAt !== null) ? ['A registry check failed'] : []),
    ];
  }

  /** Staff B approves: APPROVING + the APPLICATION saga (warehouse → profile → ads → invite). */
  async approve(caller: Caller, id: string, body: { expectedVersion: number; reason: string }) {
    const sagaId = await this.deps.runInTransaction(async (tx) => {
      const app = await this.locked(tx, id, body.expectedVersion, ['IN_REVIEW']);
      sod(caller, app);
      const blockers = await this.approvalBlockers(tx, app);
      if (blockers.length > 0) throw conflict('NOT_READY', 'The application is not ready for approval', { missing: blockers });
      if (await this.deps.profilesService.gstinTaken(app.kycGstin ?? app.gstin, tx)) throw conflict('GSTIN_REGISTERED', 'A vendor with this GSTIN already exists');
      const saga = await this.deps.sagasService.start(tx, 'APPLICATION', app.id, { reason: body.reason }, caller.userId);
      await this.repo.update(tx, app.id, { status: 'APPROVING', decidedBy: caller.userId, decidedAt: new Date(), decisionReason: body.reason, sagaId: saga.id });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'application.approve_started', targetType: 'application', targetId: id, after: { sagaId: saga.id }, reason: body.reason });
      return saga.id;
    });
    this.deps.sagasService.kick(sagaId);
    return this.detail(caller, id);
  }

  /** Records the applicant's written erasure request (staff A). Approved vendors keep statutory records. */
  async requestErasure(caller: Caller, id: string, body: { expectedVersion: number; requestRef: string; reason: string }) {
    await this.deps.runInTransaction(async (tx) => {
      const app = await this.locked(tx, id, body.expectedVersion, ['DRAFT', 'ABANDONED', 'SUBMITTED', 'IN_REVIEW', 'RETURNED', 'REJECTED']);
      await this.repo.update(tx, app.id, { erasureRequestedBy: caller.userId, erasureRequestedAt: new Date(), erasureRef: body.requestRef });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'application.erasure_requested', targetType: 'application', targetId: id, after: { requestRef: body.requestRef }, reason: body.reason });
    });
    return this.detail(caller, id);
  }

  /**
   * Staff B (vendors.kyc_delete, not the requester) erases: personal fields blanked, files deleted, the
   * row kept (company name + GSTIN stay for duplicate checks). An open application ends REJECTED.
   */
  async erase(caller: Caller, id: string, body: { expectedVersion: number; reason: string }) {
    const keys = await this.deps.runInTransaction(async (tx) => {
      const app = await this.locked(tx, id, body.expectedVersion, ['DRAFT', 'ABANDONED', 'SUBMITTED', 'IN_REVIEW', 'RETURNED', 'REJECTED']);
      if (app.erasureRequestedBy === null) throw conflict('NOT_READY', 'Record the written erasure request first');
      if (app.erasureRequestedBy === caller.userId && !isSuperAdmin(caller)) throw conflict('SOD_VIOLATION', 'You recorded the request; another person erases');
      const fileKeys = await this.repo.eraseDocuments(tx, app.id);
      await this.repo.erase(tx, app.id, {
        status: app.status === 'REJECTED' || app.status === 'DRAFT' || app.status === 'ABANDONED' ? app.status : 'REJECTED',
        registeredAddress: 'erased',
        companyEmail: 'erased@invalid',
        contactName: 'erased',
        contactEmail: 'erased@invalid',
        mobile: '+0',
        signatoryName: null,
        signatoryAadhaarLast4: null,
        pan: null,
        cin: null,
        legalName: null,
        kycNote: null,
        consentIp: null,
        resumeJti: null,
        resumeExpiresAt: null,
        sessionNo: { increment: 1 },
        erasedAt: new Date(),
        erasedBy: caller.userId,
        ...(app.status === 'REJECTED' ? {} : { decisionReason: 'Erased on the applicant’s written request' }),
      });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'application.erased', targetType: 'application', targetId: id, after: { files: fileKeys.length, requestRef: app.erasureRef }, reason: body.reason });
      return fileKeys;
    });
    try {
      await this.deps.mediaFiles.remove(keys);
    } catch (err) {
      this.deps.logger.error({ err, applicationId: id }, 'erased application files not deleted');
      await this.deps.runInTransaction((tx) =>
        this.deps.tasksService.open(tx, {
          kind: 'ERASURE_FILES',
          refId: id,
          dedupeKey: `ERASURE_FILES:${id}`,
          title: `Delete ${String(keys.length)} file(s) of an erased vendor application (media-service was unavailable)`,
          payload: { applicationId: id, keys },
        }),
      );
    }
    return this.detail(caller, id);
  }
}
