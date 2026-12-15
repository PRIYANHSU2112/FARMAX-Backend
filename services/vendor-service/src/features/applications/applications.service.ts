import { createHash } from 'node:crypto';

import { AppError, ForbiddenError, NotFoundError, RateLimitError, ServiceUnavailableError, ValidationError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import { hitRateLimit, vendorKeys } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';

import { istDay, toDateColumn } from '../../adapters/clock.js';
import { UpstreamRefusal } from '../../adapters/internal-http.js';
import { type ActorRef, conflict, found, inStatus } from '../../shared/helpers.js';
import type { ApplicationRow, DocumentRow } from './applications.repository.js';
import {
  type DocTypeLite,
  EDITABLE,
  displayMobile,
  maskEmail,
  maskPhone,
  missingTypes,
  requiredTypes,
  stagesOf,
  submitBlockers,
  toE164,
  trackStatus,
} from './applications.rules.js';
import { RESUME_SECONDS, TICKET_SECONDS, newJti, readResume, resumeToken, sessionToken, uploadTicket } from './applications.tokens.js';

/** The applicant acting (no account): the application of the session, from where. */
export interface Applicant {
  applicationId: string;
  ip: string | null;
  requestId: string;
}

export interface DraftInput {
  companyName: string;
  registeredAddress: string;
  companyEmail: string;
  gstin: string;
  contactName: string;
  contactEmail: string;
  mobile: string;
  categories: string[];
}

const PER_PHONE = { limit: 3, window: 600 };
const now = () => Math.floor(Date.now() / 1000);
const hash = (v: string) => createHash('sha256').update(v).digest('hex').slice(0, 32);
/** The uploaded name, or one made from the type when the client sent none. */
const nameOf = (f: { fileName: string | null; mime: string }, type: string) => f.fileName ?? `${type}.${f.mime === 'application/pdf' ? 'pdf' : 'jpg'}`;
const actor = (a: Applicant): ActorRef => ({ userId: null, ip: a.ip, requestId: a.requestId });

/**
 * D-79 public vendor onboarding (#21–34). The applicant session (30 min) names one application;
 * staff review lives in applications.review.ts. Every write locks the application row; nothing is
 * ever approved here. KYC data stays (no auto-delete), also for drafts that go ABANDONED.
 */
export class ApplicationsService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      'applicationsRepository' | 'runInTransaction' | 'auditService' | 'profilesService' | 'vendorMaster' | 'mediaFiles' | 'upstreams' | 'redis' | 'config' | 'logger' | 'tasksService'
    >,
  ) {}

  private get repo() {
    return this.deps.applicationsRepository;
  }

  /** A fresh session token (the routes send it in `X-Application-Token`). */
  session(applicationId: string, sessionNo: number): string {
    return sessionToken(this.deps.config.VENDOR_APPLICATION_SECRET, applicationId, sessionNo, now());
  }

  private async types(): Promise<DocTypeLite[]> {
    return (await this.deps.vendorMaster.allDocumentTypes());
  }

  /** The row under lock, in one of `allowed` (ABANDONED counts as DRAFT for the applicant). */
  private async locked(tx: Tx, id: string, allowed: readonly string[]): Promise<ApplicationRow> {
    if (!(await this.repo.lock(tx, id))) throw new NotFoundError('Application');
    const app = found(await this.repo.find(id, tx), 'Application');
    if (app.erasedAt !== null) throw new NotFoundError('Application');
    return inStatus(app, allowed);
  }

  private clean(input: DraftInput) {
    const mobile = toE164(input.mobile);
    if (mobile === null) throw new ValidationError([{ path: 'mobile', message: 'Enter a 10-digit Indian mobile number' }]);
    return {
      companyName: input.companyName.trim(),
      registeredAddress: input.registeredAddress.trim(),
      companyEmail: input.companyEmail.trim().toLowerCase(),
      gstin: input.gstin.trim().toUpperCase(),
      contactName: input.contactName.trim(),
      contactEmail: input.contactEmail.trim().toLowerCase(),
      mobile,
      categoryIds: [...new Set(input.categories)],
    };
  }

  // ── #21 / #22 / #23 ──

  async create(input: DraftInput, ip: string | null, requestId: string) {
    const data = this.clean(input);
    const app = await this.deps.runInTransaction(async (tx) => {
      const row = await this.repo.create(tx, { ...data, appNo: await this.repo.nextNo(tx) });
      await this.deps.auditService.record(tx, { userId: null, ip, requestId }, { action: 'application.created', targetType: 'application', targetId: row.id, after: { appNo: row.appNo } });
      return row;
    });
    return { token: this.session(app.id, app.sessionNo), view: await this.view(app) };
  }

  async update(a: Applicant, input: DraftInput & { expectedVersion?: number }) {
    const data = this.clean(input);
    const app = await this.deps.runInTransaction(async (tx) => {
      const cur = await this.locked(tx, a.applicationId, EDITABLE);
      if (input.expectedVersion !== undefined && cur.version !== input.expectedVersion)
        throw conflict('VERSION_CONFLICT', 'Changed in another tab; reload and try again', { currentVersion: cur.version });
      const mobileChanged = data.mobile !== cur.mobile;
      return this.repo.update(tx, cur.id, {
        ...data,
        ...(mobileChanged ? { mobileVerifiedAt: null } : {}),
        ...(cur.status === 'ABANDONED' ? { status: 'DRAFT' } : {}),
        lastActivityAt: new Date(),
      });
    });
    return this.view(app);
  }

  async get(a: Applicant) {
    const app = found(await this.repo.find(a.applicationId), 'Application');
    return this.view(app);
  }

  /** #25: a vendor already holds this GSTIN → sign in instead; an open application → wait for it. */
  async checkGstin(gstin: string) {
    const g = gstin.trim().toUpperCase();
    const [exists, open] = await Promise.all([this.deps.profilesService.gstinTaken(g), this.repo.openWithGstin(g, null)]);
    return { exists, inReview: open !== null };
  }

  // ── #26 / #27 mobile OTP (manual fallback for Aadhaar) ──

  private async phoneLimit(phone: string): Promise<void> {
    let r;
    try {
      r = await hitRateLimit(this.deps.redis, vendorKeys.rateLimit('application-otp', 'phone', hash(phone)), PER_PHONE.limit, PER_PHONE.window);
    } catch (err) {
      this.deps.logger.warn({ err }, 'otp phone limit unavailable; allowing');
      return;
    }
    if (!r.allowed) throw new RateLimitError(r.retryAfterSeconds);
  }

  /** Global cap of new-applicant OTPs per IST day (resume OTPs are not counted). */
  private async takeCap(): Promise<void> {
    const cap = this.deps.config.ONBOARDING_OTP_DAILY_CAP;
    const day = istDay();
    const key = `vendor:onboarding-otp:${day}`;
    let used: number;
    try {
      used = await this.deps.redis.incr(key);
      if (used === 1) await this.deps.redis.expire(key, 2 * 86_400);
    } catch (err) {
      this.deps.logger.warn({ err }, 'onboarding otp cap unavailable; allowing');
      return;
    }
    if (used > cap) {
      await this.deps.redis.decr(key).catch(() => undefined);
      throw new ServiceUnavailableError('We cannot send more verification codes today; please try again tomorrow', { details: { reason: 'OTP_CAP_REACHED' } });
    }
    if (used === Math.ceil(cap * 0.8)) {
      this.deps.logger.warn({ used, cap }, 'onboarding OTP daily cap at 80 %');
      await this.deps
        .runInTransaction((tx) =>
          this.deps.tasksService.open(tx, {
            kind: 'OTP_CAP_ALERT',
            dedupeKey: `OTP_CAP_ALERT:${day}`,
            title: `Vendor onboarding OTPs at 80 % of the daily cap (${String(used)} of ${String(cap)})`,
            payload: { day, used, cap },
          }),
        )
        .catch((err: unknown) => { this.deps.logger.warn({ err }, 'otp cap alert task failed'); });
    }
  }

  private async sendOtp(phone: string): Promise<{ expiresIn: number; resendAfter: number }> {
    try {
      return await this.deps.upstreams.call<{ expiresIn: number; resendAfter: number }>('auth', 'POST', '/internal/access/vendor-otp/send', { phone });
    } catch (err) {
      if (err instanceof UpstreamRefusal && err.status === 429) throw new RateLimitError(60);
      throw err;
    }
  }

  private async checkOtp(phone: string, code: string): Promise<void> {
    const { result } = await this.deps.upstreams.call<{ result: string }>('auth', 'POST', '/internal/access/vendor-otp/verify', { phone, code });
    if (result === 'ok') return;
    const message = result === 'expired' ? 'This code has expired; send a new one' : result === 'too_many_attempts' ? 'Too many wrong codes; send a new one' : 'The code is not correct';
    throw new ValidationError([{ path: 'otp', message }], message);
  }

  async otpSend(a: Applicant, body: { signatoryName: string; aadhaarLast4: string }) {
    const app = await this.deps.runInTransaction(async (tx) => {
      const cur = await this.locked(tx, a.applicationId, EDITABLE);
      if (cur.mobileVerifiedAt !== null) throw conflict('ALREADY_VERIFIED', 'This mobile number is already verified');
      return this.repo.update(tx, cur.id, { signatoryName: body.signatoryName.trim(), signatoryAadhaarLast4: body.aadhaarLast4, lastActivityAt: new Date() });
    });
    await this.phoneLimit(app.mobile);
    await this.takeCap();
    const sent = await this.sendOtp(app.mobile);
    return { sentTo: maskPhone(app.mobile), ...sent };
  }

  async otpVerify(a: Applicant, code: string) {
    const cur = found(await this.repo.find(a.applicationId), 'Application');
    await this.checkOtp(cur.mobile, code);
    const app = await this.deps.runInTransaction(async (tx) => {
      const row = await this.locked(tx, a.applicationId, EDITABLE);
      // The number changed while the code was in flight: the code proved the old one.
      if (row.mobile !== cur.mobile) throw conflict('MOBILE_CHANGED', 'The mobile number changed; send a new code');
      const out = await this.repo.update(tx, row.id, { mobileVerifiedAt: new Date(), lastActivityAt: new Date() });
      await this.deps.auditService.record(tx, actor(a), { action: 'application.mobile_verified', targetType: 'application', targetId: row.id });
      return out;
    });
    return this.view(app);
  }

  // ── #28–30 / #33 files ──

  /** media-service upload ticket (`X-Applicant-Ticket`, purpose vendor_kyc, 5 min). */
  async ticket(a: Applicant) {
    const token = this.deps.config.INTERNAL_SERVICE_TOKEN;
    if (token === undefined) throw new ServiceUnavailableError('Uploads are not configured');
    const app = found(await this.repo.find(a.applicationId), 'Application');
    inStatus(app, EDITABLE);
    return { ticket: uploadTicket(token, app.id, now()), expiresIn: TICKET_SECONDS, purpose: 'vendor_kyc' };
  }

  private file(a: Applicant, receipt: string) {
    return this.deps.mediaFiles.verify(receipt, a.applicationId, 'receipt', 'vendor_kyc');
  }

  async addDocument(a: Applicant, body: { type: string; receipt: string }) {
    const f = this.file(a, body.receipt);
    const type = (await this.types()).find((t) => t.key === body.type && t.active && t.kind === 'DOCUMENT');
    if (type === undefined) throw new ValidationError([{ path: 'type', message: 'Unknown document type' }]);
    return this.deps.runInTransaction(async (tx) => {
      const app = await this.locked(tx, a.applicationId, EDITABLE);
      // One live file per document type: an earlier, unreviewed upload is replaced.
      const old = (await this.repo.documents(app.id, tx)).filter((d) => d.type === type.key && d.status === 'UPLOADED');
      for (const d of old) await this.repo.setDocument(tx, d.id, ['UPLOADED'], { status: 'REPLACED' });
      const doc = await this.repo.addDocument(tx, {
        applicationId: app.id,
        kind: 'DOCUMENT',
        type: type.key,
        label: type.label,
        fileKey: f.key,
        fileName: nameOf(f, type.key),
        fileSha256: f.sha256,
        mime: f.mime,
        size: f.size,
        replacesId: old[0]?.id ?? null,
      });
      await this.repo.update(tx, app.id, { lastActivityAt: new Date(), ...(app.status === 'ABANDONED' ? { status: 'DRAFT' } : {}) });
      await this.deps.auditService.record(tx, actor(a), { action: 'application.document_added', targetType: 'application', targetId: app.id, after: { docId: doc.id, type: type.key } });
      return docView(doc);
    });
  }

  async addCertification(a: Applicant, body: { type: string; number?: string; label?: string; validUntil?: string; receipt: string }) {
    const f = this.file(a, body.receipt);
    const type = (await this.types()).find((t) => t.key === body.type && t.active && (t.kind === 'LICENCE' || t.kind === 'CERTIFICATION'));
    if (type === undefined) throw new ValidationError([{ path: 'type', message: 'Unknown licence / certification type' }]);
    if (type.requiresExpiry && body.validUntil === undefined) throw new ValidationError([{ path: 'validUntil', message: 'Enter the valid-until date' }]);
    if (body.validUntil !== undefined && body.validUntil < istDay()) throw new ValidationError([{ path: 'validUntil', message: 'This licence has already expired' }]);
    return this.deps.runInTransaction(async (tx) => {
      const app = await this.locked(tx, a.applicationId, EDITABLE);
      const doc = await this.repo.addDocument(tx, {
        applicationId: app.id,
        kind: 'CERTIFICATION',
        type: type.key,
        label: body.label?.trim() ?? type.label,
        number: body.number?.trim() ?? null,
        validUntil: body.validUntil === undefined ? null : toDateColumn(body.validUntil),
        fileKey: f.key,
        fileName: nameOf(f, type.key),
        fileSha256: f.sha256,
        mime: f.mime,
        size: f.size,
      });
      await this.repo.update(tx, app.id, { lastActivityAt: new Date(), ...(app.status === 'ABANDONED' ? { status: 'DRAFT' } : {}) });
      await this.deps.auditService.record(tx, actor(a), { action: 'application.certification_added', targetType: 'application', targetId: app.id, after: { docId: doc.id, type: type.key } });
      return certView(doc);
    });
  }

  /** #29: an unreviewed file leaves the application (the stored file is kept: KYC is never auto-deleted). */
  async removeDocument(a: Applicant, docId: string) {
    await this.deps.runInTransaction(async (tx) => {
      const app = await this.locked(tx, a.applicationId, EDITABLE);
      const doc = found(await this.repo.document(app.id, docId, tx), 'Document');
      if (!(await this.repo.setDocument(tx, doc.id, ['UPLOADED'], { status: 'REMOVED' })))
        throw conflict('BAD_STATUS', 'A reviewed document cannot be removed; re-upload it when it is returned', { status: doc.status });
      await this.repo.update(tx, app.id, { lastActivityAt: new Date() });
      await this.deps.auditService.record(tx, actor(a), { action: 'application.document_removed', targetType: 'application', targetId: app.id, after: { docId } });
    });
  }

  /** #33: replace a RETURNED file. The applicant resubmits (#31) once none is left. */
  async reupload(a: Applicant, docId: string, receipt: string) {
    const f = this.file(a, receipt);
    return this.deps.runInTransaction(async (tx) => {
      const app = await this.locked(tx, a.applicationId, ['RETURNED']);
      const old = found(await this.repo.document(app.id, docId, tx), 'Document');
      if (!(await this.repo.setDocument(tx, old.id, ['RETURNED'], { status: 'REPLACED' }))) throw conflict('BAD_STATUS', 'Only a returned document can be re-uploaded', { status: old.status });
      const doc = await this.repo.addDocument(tx, {
        applicationId: app.id,
        kind: old.kind,
        type: old.type,
        label: old.label,
        number: old.number,
        validUntil: old.validUntil,
        fileKey: f.key,
        fileName: nameOf(f, old.type),
        fileSha256: f.sha256,
        mime: f.mime,
        size: f.size,
        replacesId: old.id,
      });
      await this.repo.update(tx, app.id, { lastActivityAt: new Date() });
      await this.deps.auditService.record(tx, actor(a), { action: 'application.document_reuploaded', targetType: 'application', targetId: app.id, after: { docId: doc.id, replaces: old.id } });
      return doc.kind === 'DOCUMENT' ? docView(doc) : certView(doc);
    });
  }

  // ── #31 submit / #32 track / #34 reapply ──

  async submit(a: Applicant, body: { consent: true; expectedVersion?: number }) {
    const types = await this.types();
    const app = await this.deps.runInTransaction(async (tx) => {
      const cur = await this.locked(tx, a.applicationId, EDITABLE);
      if (body.expectedVersion !== undefined && cur.version !== body.expectedVersion)
        throw conflict('VERSION_CONFLICT', 'Changed in another tab; reload and try again', { currentVersion: cur.version });
      const docs = await this.repo.documents(cur.id, tx);
      const blockers = submitBlockers(cur, missingTypes(types, cur.categoryIds, docs), docs.filter((d) => d.status === 'RETURNED').length);
      if (blockers.length > 0) throw conflict('NOT_READY', 'The application is not complete yet', { missing: blockers });
      if (await this.deps.profilesService.gstinTaken(cur.gstin, tx)) throw conflict('GSTIN_REGISTERED', 'This GSTIN is already registered with FarmX; sign in instead');
      if ((await this.repo.openWithGstin(cur.gstin, cur.id, tx)) !== null) throw conflict('APPLICATION_OPEN', 'Another application with this GSTIN is already in review');
      const resubmit = cur.status === 'RETURNED';
      const out = await this.repo.update(tx, cur.id, {
        status: resubmit ? 'IN_REVIEW' : 'SUBMITTED',
        consentAt: new Date(),
        consentIp: a.ip,
        submittedAt: cur.submittedAt ?? new Date(),
        lastActivityAt: new Date(),
      });
      await this.deps.auditService.record(tx, actor(a), { action: resubmit ? 'application.resubmitted' : 'application.submitted', targetType: 'application', targetId: cur.id });
      return out;
    });
    await this.mail(app, `submitted:${app.id}:${String(app.version)}`, `FarmX vendor application ${app.appNo} received`, [
      `Hello ${app.contactName},`,
      '',
      `We have received application ${app.appNo} for ${app.companyName}. Our team checks the documents and registry records and writes to you here.`,
      '',
      'FarmX Vendor Onboarding',
    ]);
    return this.view(app);
  }

  async track(a: Applicant) {
    const app = found(await this.repo.find(a.applicationId), 'Application');
    const [docs, checks] = await Promise.all([this.repo.documents(app.id), this.repo.registryChecks(app.id)]);
    return {
      applicationId: app.id,
      applicationNo: app.appNo,
      status: trackStatus(app.status),
      rawStatus: app.status,
      stages: stagesOf(app, checks),
      registryChecks: checks.map((c) => ({ check: c.check, source: c.source, result: c.signedOffAt === null ? 'PENDING' : c.result, checkedAt: c.checkedAt })),
      returned: docs.filter((d) => d.status === 'RETURNED').map((d) => ({ docId: d.id, document: d.label ?? d.type, reason: d.returnReason ?? '' })),
      returnNote: app.status === 'RETURNED' ? app.returnNote : null,
      decisionReason: app.status === 'REJECTED' ? app.decisionReason : null,
    };
  }

  /** #34: a new DRAFT prefilled from a REJECTED application (data only; files are uploaded again). */
  async reapply(a: Applicant) {
    const next = await this.deps.runInTransaction(async (tx) => {
      const old = await this.locked(tx, a.applicationId, ['REJECTED']);
      const row = await this.repo.create(tx, {
        appNo: await this.repo.nextNo(tx),
        companyName: old.companyName,
        registeredAddress: old.registeredAddress,
        companyEmail: old.companyEmail,
        gstin: old.gstin,
        contactName: old.contactName,
        contactEmail: old.contactEmail,
        mobile: old.mobile,
        categoryIds: old.categoryIds,
        signatoryName: old.signatoryName,
        signatoryAadhaarLast4: old.signatoryAadhaarLast4,
        previousId: old.id,
      });
      await this.deps.auditService.record(tx, actor(a), { action: 'application.reapplied', targetType: 'application', targetId: row.id, after: { previousId: old.id } });
      return row;
    });
    return { token: this.session(next.id, next.sessionNo), view: await this.view(next) };
  }

  // ── resume (#24 + request / start / verify) ──

  /** Best-effort applicant email (auth internal sender, one send per key); false = not sent (logged). */
  async mail(app: Pick<ApplicationRow, 'contactEmail'>, key: string, subject: string, lines: string[]): Promise<boolean> {
    try {
      await this.deps.upstreams.call('auth', 'POST', '/internal/access/vendor-email', { key: key.slice(0, 120), to: app.contactEmail, subject, text: lines.join('\n') });
      return true;
    } catch (err) {
      this.deps.logger.warn({ err, key }, 'applicant email not sent');
      return false;
    }
  }

  /** A new resume link (replaces any older one) mailed to the contact email on file. */
  private async sendLink(applicationId: string): Promise<{ sentTo: string; expiresAt: string }> {
    const jti = newJti();
    const exp = now() + RESUME_SECONDS;
    const app = await this.deps.runInTransaction(async (tx) => {
      if (!(await this.repo.lock(tx, applicationId))) throw new NotFoundError('Application');
      return this.repo.update(tx, applicationId, { resumeJti: jti, resumeExpiresAt: new Date(exp * 1000) });
    });
    const link = `${this.deps.config.VENDOR_PORTAL_ORIGIN}/apply/status?t=${encodeURIComponent(resumeToken(this.deps.config.VENDOR_APPLICATION_SECRET, app.id, jti, exp))}`;
    const sent = await this.mail(app, `resume:${app.id}:${jti}`, `Continue your FarmX vendor application ${app.appNo}`, [
      `Hello ${app.contactName},`,
      '',
      `Open this link to continue application ${app.appNo} for ${app.companyName}. It works for 72 hours, and we send a code to the mobile number on the application:`,
      link,
      '',
      'Did not ask for it? Ignore this email: nobody can open the application without that code.',
    ]);
    if (!sent) throw new ServiceUnavailableError('The email could not be sent; try again in a minute');
    return { sentTo: maskEmail(app.contactEmail), expiresAt: new Date(exp * 1000).toISOString() };
  }

  /** #24 (in a session). */
  async resumeLink(a: Applicant) {
    const app = found(await this.repo.find(a.applicationId), 'Application');
    try {
      const r = await hitRateLimit(this.deps.redis, vendorKeys.rateLimit('application-link', 'app', app.id), 3, 3600);
      if (!r.allowed) throw new RateLimitError(r.retryAfterSeconds);
    } catch (err) {
      if (err instanceof AppError) throw err;
      this.deps.logger.warn({ err }, 'resume link limit unavailable; allowing');
    }
    return this.sendLink(app.id);
  }

  /**
   * Public request by mobile or email. The answer is the same whether an application exists or not,
   * and the work runs after the reply, so timing tells nothing either.
   */
  requestLink(by: { mobile?: string; email?: string }): { accepted: true } {
    const mobile = by.mobile === undefined ? undefined : (toE164(by.mobile) ?? undefined);
    const email = by.email?.trim().toLowerCase();
    if (mobile === undefined && email === undefined) return { accepted: true };
    setImmediate(() => {
      void (async () => {
        const id = mobile ?? email ?? '';
        const r = await hitRateLimit(this.deps.redis, vendorKeys.rateLimit('application-link', 'id', hash(id)), 3, 3600).catch(() => ({ allowed: true }));
        if (!r.allowed) return;
        const app = await this.repo.latestByContact(mobile === undefined ? { email: email ?? '' } : { mobile });
        if (app !== null) await this.sendLink(app.id);
      })().catch((err: unknown) => { this.deps.logger.warn({ err }, 'resume link request failed'); });
    });
    return { accepted: true };
  }

  /** The application a live resume link names (the newest link only). */
  private async linked(token: string): Promise<ApplicationRow> {
    const r = readResume(this.deps.config.VENDOR_APPLICATION_SECRET, token, now());
    const app = r === null ? null : await this.repo.find(r.applicationId);
    if (r === null || app?.erasedAt !== null || app.resumeJti !== r.jti || app.resumeExpiresAt === null || app.resumeExpiresAt.getTime() < Date.now())
      throw new ForbiddenError('This link has expired or a newer one was sent; ask for a new link', { details: { reason: 'LINK_EXPIRED' } });
    return app;
  }

  /** Step 1: a code to the mobile on file (the link is NOT used up; a missed SMS can be re-sent). */
  async resumeStart(token: string) {
    const app = await this.linked(token);
    await this.phoneLimit(app.mobile);
    const sent = await this.sendOtp(app.mobile);
    return { sentTo: maskPhone(app.mobile), applicationNo: app.appNo, ...sent };
  }

  /** Step 2: a verified code uses up the link and opens a new session (older sessions end). */
  async resumeVerify(token: string, code: string, ip: string | null, requestId: string) {
    const first = await this.linked(token);
    await this.checkOtp(first.mobile, code);
    const app = await this.deps.runInTransaction(async (tx) => {
      if (!(await this.repo.lock(tx, first.id))) throw new NotFoundError('Application');
      const cur = found(await this.repo.find(first.id, tx), 'Application');
      if (cur.resumeJti !== first.resumeJti) throw new ForbiddenError('This link was already used; ask for a new link', { details: { reason: 'LINK_EXPIRED' } });
      const out = await this.repo.update(tx, cur.id, {
        resumeJti: null,
        resumeExpiresAt: null,
        sessionNo: { increment: 1 },
        lastActivityAt: new Date(),
        ...(cur.status === 'ABANDONED' ? { status: 'DRAFT' } : {}),
      });
      await this.deps.auditService.record(tx, { userId: null, ip, requestId }, { action: 'application.resumed', targetType: 'application', targetId: cur.id });
      return out;
    });
    return { token: this.session(app.id, app.sessionNo), view: await this.view(app) };
  }

  // ── #35 acknowledgement (vendor portal user) ──

  async acknowledge(who: { vendorId: string; userId: string; ip: string | null }, body: { documentKey: string; documentVersion: string }) {
    const row = await this.repo.acknowledge({ ...who, ...body });
    return { documentKey: row.documentKey, documentVersion: row.documentVersion, acknowledgedAt: row.acknowledgedAt };
  }

  async acknowledgements(vendorId: string, userId: string) {
    return this.repo.acknowledgements(vendorId, userId);
  }

  // ── job ──

  /** Daily: DRAFTs idle APPLICATION_ABANDON_DAYS → ABANDONED (kept, resumable). */
  async abandonIdle(): Promise<number> {
    const n = await this.repo.abandonIdle(new Date(Date.now() - this.deps.config.APPLICATION_ABANDON_DAYS * 86_400_000));
    if (n > 0) this.deps.logger.info({ n }, 'vendor applications abandoned');
    return n;
  }

  // ── view ──

  async view(app: ApplicationRow) {
    const [docs, types] = await Promise.all([this.repo.documents(app.id), this.types()]);
    const missing = missingTypes(types, app.categoryIds, docs);
    const blockers = submitBlockers(app, missing, docs.filter((d) => d.status === 'RETURNED').length);
    return {
      applicationId: app.id,
      applicationNo: app.appNo,
      status: app.status,
      companyName: app.companyName,
      registeredAddress: app.registeredAddress,
      companyEmail: app.companyEmail,
      gstin: app.gstin,
      contactName: app.contactName,
      contactEmail: app.contactEmail,
      mobile: displayMobile(app.mobile),
      categories: app.categoryIds,
      signatoryName: app.signatoryName,
      aadhaarMasked: app.signatoryAadhaarLast4 === null ? null : `XXXX XXXX ${app.signatoryAadhaarLast4}`,
      mobileVerified: app.mobileVerifiedAt !== null,
      mobileVerifiedAt: app.mobileVerifiedAt,
      documents: docs.filter((d) => d.kind === 'DOCUMENT').map(docView),
      certifications: docs.filter((d) => d.kind !== 'DOCUMENT').map(certView),
      required: requiredTypes(types, app.categoryIds).map((t) => ({ key: t.key, label: t.label, kind: t.kind, requiresExpiry: t.requiresExpiry })),
      missing: blockers,
      canSubmit: blockers.length === 0 && (EDITABLE as readonly string[]).includes(app.status),
      returnNote: app.status === 'RETURNED' ? app.returnNote : null,
      submittedAt: app.submittedAt,
      previousId: app.previousId,
      version: app.version,
    };
  }
}

export const docView = (d: DocumentRow) => ({
  docId: d.id,
  type: d.type,
  label: d.label,
  fileName: d.fileName,
  status: d.status,
  problem: d.problem,
  returnReason: d.returnReason,
  uploadedAt: d.createdAt,
});

export const certView = (d: DocumentRow) => ({
  certId: d.id,
  type: d.type,
  label: d.label ?? d.type,
  number: d.number,
  fileName: d.fileName,
  validUntil: d.validUntil === null ? null : d.validUntil.toISOString().slice(0, 10),
  verified: d.status === 'ACCEPTED',
  status: d.status,
  returnReason: d.returnReason,
});
