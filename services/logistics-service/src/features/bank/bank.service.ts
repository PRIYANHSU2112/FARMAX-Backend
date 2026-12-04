import { AppError, ErrorCode, NotFoundError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { type RunInTransaction, type Tx, isUniqueViolation } from '@farmx/database';

import { emitLogisticsEvent } from '../../adapters/events.js';
import type { IfscClient } from '../../adapters/ifsc-client.js';
import type { MediaClient } from '../../adapters/media-client.js';
import type { BankInput, PaymentClient } from '../../adapters/payment-client.js';
import type { PiiCrypto } from '../../adapters/pii-crypto.js';
import { type Caller, type Driver, actorOf, driverActorOf } from '../../middleware/guards.js';
import { conflict } from '../../middleware/http.js';
import type { AuditService } from '../audit/index.js';
import type { DriversService } from '../drivers/index.js';
import type { SettingsService } from '../settings/index.js';
import type { BankRepository, BankRow } from './bank.repository.js';

interface Deps {
  bankRepository: BankRepository;
  paymentClient: PaymentClient;
  ifscClient: IfscClient;
  piiCrypto: PiiCrypto;
  mediaClient: MediaClient;
  settingsService: SettingsService;
  auditService: AuditService;
  driversService: DriversService;
  runInTransaction: RunInTransaction;
  logger: Logger;
}

export interface BankSubmit {
  accountType: 'BANK_ACCOUNT' | 'VPA';
  accountName: string;
  ifsc?: string;
  accountNumber?: string;
  vpa?: string;
  passbookReceipt?: string;
}

export type PayoutHold = 'BANK_NOT_VERIFIED' | 'BANK_CHANGE_PENDING' | 'BANK_NOT_LINKED';
export type PayoutAccount =
  { bankAccountId: string; fundAccountId: string | null } | { held: PayoutHold };

/** Where a releaser sends the money (decrypted; every read is audited by the caller). */
export interface Payee {
  bankAccountId: string;
  accountType: string;
  accountName: string;
  bankName: string | null;
  branch: string | null;
  ifsc: string | null;
  accountNumber: string | null;
  vpa: string | null;
}

const SYSTEM = (requestId: string) => ({ userId: null, type: 'SYSTEM' as const, requestId });
const UNDECIDED = new Set(['VALIDATING', 'AWAITING_APPROVAL']);

const maskVpa = (vpa: string): string => {
  const [user = '', host = ''] = vpa.split('@');
  return `${user.slice(0, 2)}${'*'.repeat(Math.max(user.length - 2, 2))}@${host}`;
};

const view = (b: BankRow) => ({
  bankAccountId: b.id,
  status: b.status,
  isChange: b.isChange,
  accountType: b.accountType,
  accountName: b.accountName,
  bankName: b.bankName,
  branch: b.branch,
  ifsc: b.ifsc,
  last4: b.last4,
  vpaMasked: b.vpaMasked,
  failureReason: b.failureReason,
  verifiedAt: b.verifiedAt?.toISOString() ?? null,
  coolingUntil: b.coolingUntil?.toISOString() ?? null,
  rejectReason: b.rejectReason,
  passbookOnFile: b.passbookKey !== null,
  createdAt: b.createdAt.toISOString(),
});

/**
 * Driver bank account (D-67 §3.11 + amendment 2026-12-04).
 *
 * MANUAL payouts (default): the account number / UPI id is stored encrypted (LOGISTICS_PII_*) for
 * the warehouse that pays by hand; the driver must add a passbook / cheque photo and finance checks
 * it (`logistics.bank_change_approve`). Full numbers are shown only to finance (while undecided)
 * and to releasers, every view audited.
 *
 * RAZORPAYX payouts: the number goes once to payment-service (fund account + penny drop with a
 * name match) and only the last 4 digits are kept.
 *
 * Either way a CHANGE waits 48 h and needs finance approval; payouts are held meanwhile. The
 * passbook photo is deleted once the account is decided.
 */
export class BankService {
  constructor(private readonly deps: Deps) {}

  async mine(d: Driver) {
    const rows = await this.deps.bankRepository.latest(d.driverId, 5);
    const active = rows.find((r) => r.status === 'ACTIVE') ?? null;
    const change = rows.find((r) => r.status !== 'ACTIVE' && r.status !== 'REPLACED') ?? null;
    const shown =
      change !== null && (active === null || change.createdAt > active.createdAt) ? change : null;
    const hold = await this.payoutAccount(d.driverId);
    return {
      account: active === null ? null : view(active),
      change: shown === null ? null : view(shown),
      payoutsHeld: 'held' in hold ? hold.held : null,
    };
  }

  async ifsc(code: string) {
    const r = await this.deps.ifscClient.lookup(code);
    if (r === null) throw new NotFoundError('IFSC');
    return { ifsc: code, ...r };
  }

  async submit(d: Driver, input: BankSubmit) {
    const repo = this.deps.bankRepository;
    if ((await repo.inFlight(d.driverId)) !== null)
      throw conflict('BANK_CHANGE_IN_PROGRESS', 'A bank account change is already being checked');
    const earnings = await this.deps.settingsService.get('earnings');
    const manual = earnings.payoutMode === 'MANUAL';
    if (manual && input.passbookReceipt === undefined)
      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        'Add a photo of your passbook or cheque',
        422,
        {
          details: { reason: 'PASSBOOK_REQUIRED' },
        },
      );
    const branch =
      input.accountType === 'BANK_ACCOUNT'
        ? await this.deps.ifscClient.lookup(input.ifsc ?? '')
        : null;
    if (input.accountType === 'BANK_ACCOUNT' && branch === null)
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Unknown IFSC', 422, {
        details: { reason: 'IFSC_NOT_FOUND' },
      });
    const passbook =
      input.passbookReceipt === undefined
        ? null
        : this.deps.mediaClient.verify(
            input.passbookReceipt,
            d.userId,
            'body.passbookReceipt',
            'bank_proof',
          );
    const payee =
      input.accountType === 'BANK_ACCOUNT' ? (input.accountNumber ?? '') : (input.vpa ?? '');
    const active = await repo.active(d.driverId);
    const now = Date.now();
    // RAZORPAYX: the provider keeps the number and checks it; MANUAL: finance checks the passbook.
    const fa = manual
      ? null
      : await this.deps.paymentClient.createFundAccount(d.driverId, this.bankInput(input));
    let row: BankRow;
    try {
      row = await this.deps.runInTransaction(async (tx) => {
        const created = await repo.create(tx, {
          driverId: d.driverId,
          status: 'VALIDATING',
          isChange: active !== null,
          fundAccountId: fa?.fundAccountId ?? null,
          payeeCipher: manual ? new Uint8Array(this.deps.piiCrypto.encrypt(payee)) : null,
          payeeKeyId: manual ? this.deps.piiCrypto.keyId : null,
          accountType: input.accountType,
          accountName: input.accountName,
          bankName: branch?.bank ?? null,
          branch: branch?.branch ?? null,
          ifsc: input.accountType === 'BANK_ACCOUNT' ? (input.ifsc ?? null) : null,
          last4: input.accountType === 'BANK_ACCOUNT' ? payee.slice(-4) : null,
          vpaMasked: input.accountType === 'VPA' ? maskVpa(payee) : null,
          // Manual: the change can be approved 48 h after the request.
          coolingUntil:
            manual && active !== null
              ? new Date(now + earnings.bankCoolingHours * 3_600_000)
              : null,
          passbookKey: passbook?.key ?? null,
          // Manual: kept until finance decides (then deleted); RazorpayX: ≤ passbookDays.
          passbookDeleteBy:
            passbook === null || manual ? null : new Date(now + earnings.passbookDays * 86_400_000),
        });
        await this.deps.auditService.record(tx, driverActorOf(d), {
          action: active === null ? 'bank_account.submitted' : 'bank_account.change_requested',
          targetType: 'bank_account',
          targetId: created.id,
          after: view(created),
        });
        await this.emit(tx, created, d.requestId);
        return created;
      });
    } catch (err) {
      if (isUniqueViolation(err))
        throw conflict('BANK_CHANGE_IN_PROGRESS', 'A bank account change is already being checked');
      throw err;
    }
    // The mock (and a fast penny drop) answer at once; the event path does the same later.
    if (fa !== null && fa.status !== 'VALIDATING')
      await this.deps.runInTransaction((tx) =>
        this.applyValidation(tx, fa.fundAccountId, fa.status, fa.failureReason, d.requestId),
      );
    this.deps.logger.info(
      { bankAccountId: row.id, driverId: d.driverId, manual },
      'bank account submitted',
    );
    return this.mine(d);
  }

  private bankInput(input: BankSubmit): BankInput {
    return input.accountType === 'BANK_ACCOUNT'
      ? {
          type: 'BANK_ACCOUNT',
          name: input.accountName,
          ifsc: input.ifsc ?? '',
          accountNumber: input.accountNumber ?? '',
        }
      : { type: 'VPA', name: input.accountName, vpa: input.vpa ?? '' };
  }

  /** RAZORPAYX mode: payout.fund_account_status_changed.v1 (or the synchronous answer). */
  async applyValidation(
    tx: Tx,
    fundAccountId: string,
    status: string,
    failureReason: string | null,
    correlationId: string,
  ): Promise<boolean> {
    const repo = this.deps.bankRepository;
    const b = await repo.lock(tx, { fundAccountId });
    if (b?.status !== 'VALIDATING') return false;
    const now = new Date();
    const earnings = await this.deps.settingsService.get('earnings');
    const next =
      status !== 'VERIFIED'
        ? {
            status: 'FAILED',
            failureReason: failureReason ?? 'VALIDATION_FAILED',
            passbookDeleteBy: now,
          }
        : b.isChange
          ? {
              status: 'AWAITING_APPROVAL',
              verifiedAt: now,
              coolingUntil: new Date(now.getTime() + earnings.bankCoolingHours * 3_600_000),
            }
          : { status: 'ACTIVE', verifiedAt: now, passbookDeleteBy: now };
    await repo.update(tx, b.id, next);
    await this.deps.auditService.record(tx, SYSTEM(correlationId), {
      action: 'bank_account.validated',
      targetType: 'bank_account',
      targetId: b.id,
      before: { status: b.status },
      after: next,
    });
    await this.emit(tx, { ...b, ...next }, correlationId);
    return true;
  }

  async list(q: { status?: string; driverId?: string; cursor?: string; limit: number }) {
    const rows = await this.deps.bankRepository.list(
      {
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.driverId === undefined ? {} : { driverId: q.driverId }),
      },
      q.cursor,
      q.limit + 1,
    );
    const page = rows.slice(0, q.limit);
    return {
      items: page.map((r) => ({ ...view(r), driverId: r.driverId })),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  /**
   * Finance decides: a manual account after checking the passbook (VALIDATING), or a RazorpayX
   * change after its penny drop (AWAITING_APPROVAL). A change only after the cooling period; the
   * old account is replaced.
   */
  async approve(caller: Caller, id: string) {
    await this.deps.runInTransaction(async (tx) => {
      const repo = this.deps.bankRepository;
      const b = await repo.lock(tx, { id });
      if (b === null) throw new NotFoundError('Bank account');
      const manualCheck = b.status === 'VALIDATING' && b.fundAccountId === null;
      if (b.status !== 'AWAITING_APPROVAL' && !manualCheck)
        throw conflict('INVALID_STATE', `The account is ${b.status}`);
      if (b.coolingUntil !== null && b.coolingUntil > new Date())
        throw conflict('COOLING_PERIOD', 'The change can be approved after the cooling period', {
          coolingUntil: b.coolingUntil.toISOString(),
        });
      await repo.replaceActive(tx, b.driverId);
      const now = new Date();
      const next = {
        status: 'ACTIVE',
        decidedBy: caller.userId,
        decidedAt: now,
        passbookDeleteBy: now,
        ...(manualCheck ? { verifiedAt: now } : {}),
      };
      await repo.update(tx, b.id, next);
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: b.isChange ? 'bank_account.change_approved' : 'bank_account.approved',
        targetType: 'bank_account',
        targetId: b.id,
        before: { status: b.status },
        after: { status: 'ACTIVE' },
      });
      await this.emit(tx, { ...b, ...next }, caller.requestId);
    });
    return this.detail(id);
  }

  async reject(caller: Caller, id: string, reason: string) {
    await this.deps.runInTransaction(async (tx) => {
      const repo = this.deps.bankRepository;
      const b = await repo.lock(tx, { id });
      if (b === null) throw new NotFoundError('Bank account');
      if (!UNDECIDED.has(b.status)) throw conflict('INVALID_STATE', `The account is ${b.status}`);
      const next = {
        status: 'REJECTED',
        decidedBy: caller.userId,
        decidedAt: new Date(),
        rejectReason: reason,
        passbookDeleteBy: new Date(),
      };
      await repo.update(tx, b.id, next);
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'bank_account.rejected',
        targetType: 'bank_account',
        targetId: b.id,
        reason,
        before: { status: b.status },
        after: { status: 'REJECTED' },
      });
      await this.emit(tx, { ...b, ...next }, caller.requestId);
    });
    return this.detail(id);
  }

  /**
   * Account detail. With `caller` (finance check) and while undecided: the passbook link and the
   * full number to compare with it — that read is audited.
   */
  async detail(id: string, caller?: Caller) {
    const b = await this.deps.bankRepository.find(id);
    if (b === null) throw new NotFoundError('Bank account');
    const base = {
      ...view(b),
      driverId: b.driverId,
      passbookUrl: null as string | null,
      accountNumber: null as string | null,
      vpa: null as string | null,
    };
    if (caller === undefined || !UNDECIDED.has(b.status)) return base;
    const plain = this.plain(b);
    const urls =
      b.passbookKey === null ? {} : await this.deps.mediaClient.signRead([b.passbookKey]);
    await this.deps.runInTransaction((tx) =>
      this.deps.auditService.record(tx, actorOf(caller), {
        action: 'bank_account.viewed',
        targetType: 'bank_account',
        targetId: b.id,
        after: { purpose: 'finance check' },
      }),
    );
    return {
      ...base,
      passbookUrl: b.passbookKey === null ? null : (urls[b.passbookKey] ?? null),
      accountNumber: b.accountType === 'BANK_ACCOUNT' ? plain : null,
      vpa: b.accountType === 'VPA' ? plain : null,
    };
  }

  /** Statements: where a payout may go (held while unverified or while a change is pending). */
  async payoutAccount(driverId: string): Promise<PayoutAccount> {
    const repo = this.deps.bankRepository;
    const [active, flight] = await Promise.all([repo.active(driverId), repo.inFlight(driverId)]);
    if (active === null) return { held: 'BANK_NOT_VERIFIED' };
    if (flight?.isChange === true) return { held: 'BANK_CHANGE_PENDING' };
    return { bankAccountId: active.id, fundAccountId: active.fundAccountId };
  }

  /** Manual payouts: the ACTIVE account in clear for the releaser (the caller audits the read). */
  async payee(driverId: string): Promise<Payee | { held: PayoutHold }> {
    const account = await this.payoutAccount(driverId);
    if ('held' in account) return account;
    const b = await this.deps.bankRepository.find(account.bankAccountId);
    if (b === null) return { held: 'BANK_NOT_VERIFIED' };
    const plain = this.plain(b);
    if (plain === null) return { held: 'BANK_NOT_LINKED' };
    return {
      bankAccountId: b.id,
      accountType: b.accountType,
      accountName: b.accountName,
      bankName: b.bankName,
      branch: b.branch,
      ifsc: b.ifsc,
      accountNumber: b.accountType === 'BANK_ACCOUNT' ? plain : null,
      vpa: b.accountType === 'VPA' ? plain : null,
    };
  }

  private plain(b: BankRow): string | null {
    return b.payeeCipher === null ? null : this.deps.piiCrypto.decrypt(b.payeeCipher);
  }

  /** Job: delete passbook photos once decided. */
  async housekeeping(): Promise<{ passbooksDeleted: number }> {
    const due = await this.deps.bankRepository.passbooksDue(100);
    if (due.length === 0) return { passbooksDeleted: 0 };
    await this.deps.mediaClient.remove(
      due.flatMap((r) => (r.passbookKey === null ? [] : [r.passbookKey])),
    );
    await this.deps.bankRepository.clearPassbooks(due.map((r) => r.id));
    return { passbooksDeleted: due.length };
  }

  /** user.deleted.v1: passbooks go now; accounts stay until every approved statement is paid. */
  forgetDriver(tx: Tx, driverId: string): Promise<void> {
    return this.deps.bankRepository.expirePassbooks(tx, driverId);
  }

  private async emit(
    tx: Tx,
    b: Pick<BankRow, 'id' | 'driverId' | 'status' | 'isChange'>,
    correlationId: string,
  ) {
    await emitLogisticsEvent(
      tx,
      'logistics.bank_account_status_changed.v1',
      {
        bankAccountId: b.id,
        driverId: b.driverId,
        userId: await this.deps.driversService.userIdOf(b.driverId, tx),
        status: b.status,
        isChange: b.isChange,
        at: new Date().toISOString(),
      },
      correlationId,
    );
  }
}
