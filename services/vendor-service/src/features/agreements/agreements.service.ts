import { isSuperAdmin } from '@farmx/common/auth';
import { randomUUID } from 'node:crypto';

import { ForbiddenError, NotFoundError, RateLimitError, ValidationError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { fromDateColumn, istDay, toDateColumn } from '../../adapters/clock.js';
import { emitVendorEvent } from '../../adapters/events.js';
import { UpstreamRefusal } from '../../adapters/internal-http.js';
import type { Caller, VendorCaller } from '../../middleware/guards.js';
import { type ActorRef, actorOf, atVersion, conflict, found, inStatus, pageOf } from '../../shared/helpers.js';

import { renderAgreementPdf } from './agreements.pdf.js';
import type { AgreementQuery, AgreementRow } from './agreements.repository.js';
import { type Clause, type Rate, addDays, contentHash, datesProblem, reminderDue, renewalDue, withIds } from './agreements.rules.js';

type Deps = Pick<Cradle, 'agreementsRepository' | 'runInTransaction' | 'auditService' | 'profilesService' | 'tasksService' | 'upstreams' | 'redis' | 'config' | 'logger'>;

export interface AgreementInput {
  vendorId: string;
  kind: string;
  title: string;
  termStart: string;
  termEnd: string;
  renewalDate?: string | null;
  clauses: { heading: string; text: string; risk: boolean }[];
  rates: { item: string; rate: string; unit: string; effectiveFrom: string; effectiveTo?: string | null }[];
  supersedesId?: string | null;
  reason: string;
}

const TXN_SECONDS = 600;
const txnKey = (txnId: string) => `vendor:agreement-otp:${txnId}`;
const vendorActor = (vc: VendorCaller): ActorRef => ({ userId: vc.userId, ip: vc.ip, requestId: vc.requestId });
const dayOrNull = (d: Date | null) => (d === null ? null : fromDateColumn(d));

/**
 * D-79 P4 agreements (#37–41). Staff draft, send, withdraw, countersign and terminate; the vendor
 * accepts by OTP-confirmed acceptance (code to the accepting user's own verified mobile) or declines.
 * Every step is manual, audited and versioned. SoD: the drafter never countersigns or terminates.
 */
export class AgreementsService {
  constructor(private readonly deps: Deps) {}

  private get repo() {
    return this.deps.agreementsRepository;
  }

  // ── views ──

  private card(a: AgreementRow, today: string) {
    const termEnd = fromDateColumn(a.termEnd);
    const renewalDate = dayOrNull(a.renewalDate);
    return {
      agreementId: a.id,
      agreementNo: a.agreementNo,
      kind: a.kind,
      title: a.title,
      status: a.status,
      termStart: fromDateColumn(a.termStart),
      termEnd,
      renewalDate,
      renewalDue: renewalDue({ status: a.status, termEnd, renewalDate }, today),
      acceptBy: dayOrNull(a.acceptBy),
    };
  }

  private detail(a: AgreementRow, today: string) {
    return {
      ...this.card(a, today),
      clauses: a.clauses as unknown as Clause[],
      rates: a.rates as unknown as Rate[],
      contentSha256: a.contentSha256,
      acceptedAt: a.acceptedAt,
      acceptedName: a.acceptedName,
      acceptedPhone: a.acceptedPhone,
      countersignedAt: a.countersignedAt,
      declineReason: a.declineReason,
      terminationReason: a.terminationReason,
    };
  }

  private staffView(a: AgreementRow) {
    return {
      ...this.detail(a, istDay()),
      id: a.id,
      vendorId: a.vendorId,
      supersedesId: a.supersedesId,
      createdBy: a.createdBy,
      sentBy: a.sentBy,
      sentAt: a.sentAt,
      acceptedBy: a.acceptedBy,
      acceptedIp: a.acceptedIp,
      declinedAt: a.declinedAt,
      withdrawnBy: a.withdrawnBy,
      withdrawnAt: a.withdrawnAt,
      withdrawReason: a.withdrawReason,
      countersignedBy: a.countersignedBy,
      terminatedBy: a.terminatedBy,
      terminatedAt: a.terminatedAt,
      endedAt: a.endedAt,
      version: a.version,
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
    };
  }

  private notice(tx: Tx, a: AgreementRow, kind: string, title: string, body: string) {
    return emitVendorEvent(
      tx,
      'vendor.notice.v1',
      {
        vendorId: a.vendorId,
        kind: `agreement_${kind}`,
        permission: 'vendor_portal.agreements',
        ref: a.id,
        key: `agreement:${a.id}:${kind}:${String(a.version)}`,
        vars: { title, body: body.slice(0, 500), link: `/agreements?id=${a.id}`, high: kind === 'sent' || kind === 'terminated' ? 1 : 0 },
      },
      a.id,
    );
  }

  private async locked(tx: Tx, id: string, version: number | null, allowed: readonly string[]): Promise<AgreementRow> {
    const row = await this.repo.lock(tx, id);
    const cur = version === null ? found(row, 'Agreement') : atVersion(row, version, 'Agreement');
    return inStatus(cur, allowed);
  }

  // ── staff ──

  async list(q: AgreementQuery) {
    const p = pageOf(await this.repo.list(q), q.limit);
    const today = istDay();
    return { ...p, items: p.items.map((a) => ({ ...this.card(a as AgreementRow, today), id: a.id, vendorId: a.vendorId, createdBy: a.createdBy, sentAt: a.sentAt, acceptedAt: a.acceptedAt, countersignedAt: a.countersignedAt, version: a.version, createdAt: a.createdAt })) };
  }

  async get(id: string) {
    return this.staffView(found(await this.repo.find(id), 'Agreement'));
  }

  private async content(tx: Tx, input: AgreementInput, exceptId: string | null) {
    const profile = await this.deps.profilesService.require(input.vendorId, tx);
    if (profile.status === 'INACTIVE') throw conflict('VENDOR_INACTIVE', 'This vendor is closed');
    const { clauses, rates } = withIds(input.clauses, input.rates);
    const problem = datesProblem(input.termStart, input.termEnd, rates);
    if (problem !== null) throw new ValidationError([{ path: 'termEnd', message: problem }], problem);
    if (input.supersedesId !== undefined && input.supersedesId !== null) {
      const old = await this.repo.find(input.supersedesId, tx);
      if (old?.vendorId !== input.vendorId || old.status !== 'ACTIVE' || old.id === exceptId)
        throw conflict('BAD_SUPERSEDES', 'Only an ACTIVE agreement of the same vendor can be replaced');
    }
    return {
      vendorId: input.vendorId,
      kind: input.kind,
      title: input.title,
      termStart: toDateColumn(input.termStart),
      termEnd: toDateColumn(input.termEnd),
      renewalDate: input.renewalDate === undefined || input.renewalDate === null ? null : toDateColumn(input.renewalDate),
      clauses: clauses as unknown as object,
      rates: rates as unknown as object,
      supersedesId: input.supersedesId ?? null,
    };
  }

  async create(caller: Caller, input: AgreementInput) {
    const row = await this.deps.runInTransaction(async (tx) => {
      const data = await this.content(tx, input, null);
      const a = await this.repo.create(tx, { ...data, agreementNo: await this.repo.nextNo(tx), createdBy: caller.userId });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'agreement.drafted', targetType: 'agreement', targetId: a.id, after: { agreementNo: a.agreementNo, vendorId: a.vendorId, kind: a.kind }, reason: input.reason });
      return a;
    });
    return this.staffView(row);
  }

  async updateDraft(caller: Caller, id: string, input: AgreementInput & { expectedVersion: number }) {
    const row = await this.deps.runInTransaction(async (tx) => {
      const cur = await this.locked(tx, id, input.expectedVersion, ['DRAFT']);
      if (cur.vendorId !== input.vendorId) throw conflict('BAD_STATUS', 'The vendor of a draft cannot change; draft a new agreement');
      const a = await this.repo.update(tx, id, await this.content(tx, input, id));
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'agreement.draft_updated', targetType: 'agreement', targetId: id, reason: input.reason });
      return a;
    });
    return this.staffView(row);
  }

  /** DRAFT → SENT: the content is frozen (SHA-256) and the acceptance window starts. */
  async send(caller: Caller, id: string, body: { expectedVersion: number; reason: string }) {
    const row = await this.deps.runInTransaction(async (tx) => {
      const cur = await this.locked(tx, id, body.expectedVersion, ['DRAFT']);
      const today = istDay();
      if (fromDateColumn(cur.termEnd) < today) throw conflict('BAD_STATUS', 'The term has already ended; change the dates first');
      const sha = contentHash({
        agreementNo: cur.agreementNo,
        vendorId: cur.vendorId,
        kind: cur.kind,
        title: cur.title,
        termStart: fromDateColumn(cur.termStart),
        termEnd: fromDateColumn(cur.termEnd),
        renewalDate: dayOrNull(cur.renewalDate),
        clauses: cur.clauses as unknown as Clause[],
        rates: cur.rates as unknown as Rate[],
      });
      const a = await this.repo.update(tx, id, {
        status: 'SENT',
        contentSha256: sha,
        sentBy: caller.userId,
        sentAt: new Date(),
        acceptBy: toDateColumn(addDays(today, this.deps.config.AGREEMENT_ACCEPT_DAYS)),
      });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'agreement.sent', targetType: 'agreement', targetId: id, after: { contentSha256: sha }, reason: body.reason });
      await this.notice(tx, a, 'sent', `Agreement ${a.agreementNo} is ready`, `Read "${a.title}" and accept it by ${fromDateColumn(a.acceptBy ?? a.termEnd)}.`);
      return a;
    });
    return this.staffView(row);
  }

  async withdraw(caller: Caller, id: string, body: { expectedVersion: number; reason: string }) {
    const row = await this.deps.runInTransaction(async (tx) => {
      await this.locked(tx, id, body.expectedVersion, ['SENT']);
      const a = await this.repo.update(tx, id, { status: 'WITHDRAWN', withdrawnBy: caller.userId, withdrawnAt: new Date(), withdrawReason: body.reason });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'agreement.withdrawn', targetType: 'agreement', targetId: id, reason: body.reason });
      return a;
    });
    return this.staffView(row);
  }

  /** ACCEPTED → ACTIVE (FarmX countersign). The one it replaces turns SUPERSEDED in the same transaction. */
  async countersign(caller: Caller, id: string, body: { expectedVersion: number; reason: string }) {
    const row = await this.deps.runInTransaction(async (tx) => {
      const cur = await this.locked(tx, id, body.expectedVersion, ['ACCEPTED']);
      if (!isSuperAdmin(caller) && (cur.createdBy === caller.userId || cur.sentBy === caller.userId))
        throw conflict('SOD_VIOLATION', 'You drafted or sent this agreement; another person countersigns it');
      const now = new Date();
      if (cur.supersedesId !== null) {
        const old = await this.repo.lock(tx, cur.supersedesId);
        if (old?.status === 'ACTIVE') {
          await this.repo.update(tx, old.id, { status: 'SUPERSEDED', endedAt: now });
          await this.deps.auditService.record(tx, actorOf(caller), { action: 'agreement.superseded', targetType: 'agreement', targetId: old.id, after: { by: cur.id } });
        }
      }
      const a = await this.repo.update(tx, id, { status: 'ACTIVE', countersignedBy: caller.userId, countersignedAt: now });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'agreement.countersigned', targetType: 'agreement', targetId: id, reason: body.reason });
      await this.notice(tx, a, 'countersigned', `Agreement ${a.agreementNo} is active`, 'FarmX countersigned it. Download the signed copy from Agreements.');
      return a;
    });
    return this.staffView(row);
  }

  async terminate(caller: Caller, id: string, body: { expectedVersion: number; reason: string }) {
    const row = await this.deps.runInTransaction(async (tx) => {
      const cur = await this.locked(tx, id, body.expectedVersion, ['ACTIVE']);
      if (cur.createdBy === caller.userId && !isSuperAdmin(caller)) throw conflict('SOD_VIOLATION', 'You drafted this agreement; another person terminates it');
      const now = new Date();
      const a = await this.repo.update(tx, id, { status: 'TERMINATED', terminatedBy: caller.userId, terminatedAt: now, terminationReason: body.reason, endedAt: now });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'agreement.terminated', targetType: 'agreement', targetId: id, reason: body.reason });
      await this.notice(tx, a, 'terminated', `Agreement ${a.agreementNo} was terminated`, body.reason);
      return a;
    });
    return this.staffView(row);
  }

  async pdf(id: string) {
    return this.render(found(await this.repo.find(id), 'Agreement'));
  }

  private async render(a: AgreementRow) {
    const body = await renderAgreementPdf({
      agreementNo: a.agreementNo,
      kind: a.kind,
      title: a.title,
      status: a.status,
      termStart: fromDateColumn(a.termStart),
      termEnd: fromDateColumn(a.termEnd),
      renewalDate: dayOrNull(a.renewalDate),
      clauses: a.clauses as unknown as Clause[],
      rates: a.rates as unknown as Rate[],
      contentSha256: a.contentSha256,
      issuedAt: a.sentAt ?? a.createdAt,
      accepted: a.acceptedAt === null ? null : { name: a.acceptedName, at: a.acceptedAt, phone: a.acceptedPhone },
      countersignedAt: a.countersignedAt,
    });
    return { name: `farmx-agreement-${a.agreementNo}.pdf`, mime: 'application/pdf', body };
  }

  // ── vendor (#37–41) ──

  /** D-79 P6: every rate of the vendor's ACTIVE agreements (the rate card source). */
  async activeRates(vendorId: string): Promise<({ agreementId: string; agreementNo: string } & Rate)[]> {
    return (await this.repo.activeRates(vendorId)).flatMap((a) =>
      (a.rates as Rate[]).map((r) => ({ ...r, agreementId: a.id, agreementNo: a.agreementNo })),
    );
  }

  async vendorList(vc: VendorCaller) {
    const today = istDay();
    return (await this.repo.vendorList(vc.vendorId)).map((a) => this.card(a, today));
  }

  private async own(vc: VendorCaller, id: string): Promise<AgreementRow> {
    const a = await this.repo.findForVendor(id, vc.vendorId);
    if (a === null) throw new NotFoundError('Agreement');
    return a;
  }

  async vendorGet(vc: VendorCaller, id: string) {
    return this.detail(await this.own(vc, id), istDay());
  }

  async vendorPdf(vc: VendorCaller, id: string) {
    return this.render(await this.own(vc, id));
  }

  /** #39: risk clauses ticked → a code to the user's own verified mobile; returns the txn for #40. */
  async initiate(vc: VendorCaller, id: string, body: { riskClausesAcknowledged: boolean }) {
    if (!body.riskClausesAcknowledged)
      throw new ValidationError([{ path: 'riskClausesAcknowledged', message: 'Tick that you read the risk clauses' }], 'Tick that you read the risk clauses');
    const a = inStatus(await this.own(vc, id), ['SENT']);
    if (a.acceptBy !== null && fromDateColumn(a.acceptBy) < istDay()) throw conflict('ACCEPT_WINDOW_OVER', 'The acceptance window is over; FarmX will send it again');
    let sent: { sentTo: string };
    try {
      sent = await this.deps.upstreams.call<{ sentTo: string }>('auth', 'POST', '/internal/access/user-otp/send', { userId: vc.userId, purpose: 'vendor_agreement' });
    } catch (err) {
      if (err instanceof UpstreamRefusal && err.status === 429) throw new RateLimitError(30);
      if (err instanceof UpstreamRefusal) throw err.toAppError();
      throw err;
    }
    const txnId = randomUUID();
    await this.deps.redis.set(txnKey(txnId), JSON.stringify({ agreementId: a.id, vendorId: vc.vendorId, userId: vc.userId, sha: a.contentSha256 }), 'EX', TXN_SECONDS);
    return { txnId, sentTo: sent.sentTo, expiresIn: TXN_SECONDS };
  }

  /** #40: the code verifies → ACCEPTED with who, name, IP, time, masked mobile and the content hash. */
  async complete(vc: VendorCaller, id: string, body: { txnId: string; otp: string }) {
    const raw = await this.deps.redis.get(txnKey(body.txnId));
    const txn = raw === null ? null : (JSON.parse(raw) as { agreementId: string; vendorId: string; userId: string; sha: string | null });
    if (txn?.agreementId !== id || txn.vendorId !== vc.vendorId || txn.userId !== vc.userId)
      throw new ForbiddenError('Start the acceptance again', { details: { reason: 'TXN_EXPIRED' } });
    const v = await this.deps.upstreams.call<{ result: string; fullName?: string; phoneMasked?: string }>('auth', 'POST', '/internal/access/user-otp/verify', {
      userId: vc.userId,
      purpose: 'vendor_agreement',
      code: body.otp,
    });
    if (v.result !== 'ok') {
      const message = v.result === 'expired' ? 'The code expired; start again' : v.result === 'too_many_attempts' ? 'Too many wrong codes; start again' : 'Wrong code';
      throw new ValidationError([{ path: 'otp', message }], message);
    }
    await this.deps.redis.del(txnKey(body.txnId));
    const row = await this.deps.runInTransaction(async (tx) => {
      const cur = await this.locked(tx, id, null, ['SENT']);
      if (cur.vendorId !== vc.vendorId) throw new NotFoundError('Agreement');
      if (cur.contentSha256 !== txn.sha) throw conflict('CONTENT_CHANGED', 'The agreement changed; read it again');
      const a = await this.repo.update(tx, id, {
        status: 'ACCEPTED',
        acceptedBy: vc.userId,
        acceptedName: (v.fullName ?? '').slice(0, 120) || null,
        acceptedIp: vc.ip?.slice(0, 64) ?? null,
        acceptedAt: new Date(),
        acceptedPhone: v.phoneMasked ?? null,
      });
      await this.deps.auditService.record(tx, vendorActor(vc), { action: 'agreement.accepted', targetType: 'agreement', targetId: id, after: { contentSha256: cur.contentSha256, method: 'OTP' } });
      await this.deps.tasksService.open(tx, {
        kind: 'AGREEMENT_COUNTERSIGN',
        vendorId: a.vendorId,
        refId: a.id,
        dedupeKey: `AGREEMENT_COUNTERSIGN:${a.id}`,
        title: `Countersign agreement ${a.agreementNo}: ${a.title}`,
      });
      return a;
    });
    return this.detail(row, istDay());
  }

  async decline(vc: VendorCaller, id: string, body: { reason: string }) {
    await this.own(vc, id);
    const row = await this.deps.runInTransaction(async (tx) => {
      await this.locked(tx, id, null, ['SENT']);
      const a = await this.repo.update(tx, id, { status: 'DECLINED', declinedBy: vc.userId, declinedAt: new Date(), declineReason: body.reason });
      await this.deps.auditService.record(tx, vendorActor(vc), { action: 'agreement.declined', targetType: 'agreement', targetId: id, reason: body.reason });
      await this.deps.tasksService.open(tx, {
        kind: 'AGREEMENT_DECLINED',
        vendorId: a.vendorId,
        refId: a.id,
        dedupeKey: `AGREEMENT_DECLINED:${a.id}`,
        title: `Vendor declined agreement ${a.agreementNo}`,
        payload: { reason: body.reason },
      });
      return a;
    });
    return this.detail(row, istDay());
  }

  // ── daily job (00:05 IST) ──

  /** SENT past the window and ACTIVE past the term → EXPIRED; term-end reminders at 60 / 30 days. */
  async daily(today: string = istDay()): Promise<number> {
    const due = await this.repo.due(toDateColumn(today));
    let n = 0;
    for (const [ids, from] of [
      [due.acceptExpired, 'SENT'],
      [due.termEnded, 'ACTIVE'],
    ] as const)
      for (const id of ids)
        n += await this.deps.runInTransaction(async (tx) => {
          const cur = await this.repo.lock(tx, id);
          if (cur?.status !== from) return 0;
          const a = await this.repo.update(tx, id, { status: 'EXPIRED', endedAt: new Date() });
          await this.deps.auditService.record(tx, { userId: null, ip: null, requestId: null }, { action: 'agreement.expired', targetType: 'agreement', targetId: id, after: { from } });
          if (from === 'ACTIVE') await this.notice(tx, a, 'expired', `Agreement ${a.agreementNo} has ended`, 'Its term is over. FarmX will contact you about new terms.');
          return 1;
        });
    for (const a of await this.repo.endingBy(toDateColumn(addDays(today, 60)))) {
      const band = reminderDue(fromDateColumn(a.termEnd), today, a.remindedDays);
      if (band === null) continue;
      await this.deps.runInTransaction(async (tx) => {
        if (!(await this.repo.markReminded(tx, a.id, band))) return;
        await emitVendorEvent(
          tx,
          'vendor.notice.v1',
          {
            vendorId: a.vendorId,
            kind: 'agreement_expiring',
            permission: 'vendor_portal.agreements',
            ref: a.id,
            key: `agreement:${a.id}:expiring:${String(band)}`,
            vars: { title: `Agreement ${a.agreementNo} ends in ${String(band)} days or less`, body: `"${a.title}" ends on ${fromDateColumn(a.termEnd)}.`, link: `/agreements?id=${a.id}`, high: band === 30 ? 1 : 0 },
          },
          a.id,
        );
      });
    }
    return n;
  }
}
