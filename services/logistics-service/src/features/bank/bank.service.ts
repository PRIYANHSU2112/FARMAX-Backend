import { AppError, ErrorCode, NotFoundError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { type RunInTransaction, type Tx, isUniqueViolation } from '@farmx/database';

import { emitLogisticsEvent } from '../../adapters/events.js';
import type { MediaClient } from '../../adapters/media-client.js';
import type { BankInput, PaymentClient } from '../../adapters/payment-client.js';
import { type Caller, type Driver, actorOf, driverActorOf } from '../../middleware/guards.js';
import { conflict } from '../../middleware/http.js';
import type { AuditService } from '../audit/index.js';
import type { DriversService } from '../drivers/index.js';
import type { SettingsService } from '../settings/index.js';
import type { BankRepository, BankRow } from './bank.repository.js';

interface Deps {
  bankRepository: BankRepository;
  paymentClient: PaymentClient;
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

export type PayoutAccount =
  { fundAccountId: string } | { held: 'BANK_NOT_VERIFIED' | 'BANK_CHANGE_PENDING' };

const SYSTEM = (requestId: string) => ({ userId: null, type: 'SYSTEM' as const, requestId });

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
 * Driver bank account (D-67 §3.11). The number goes once to payment-service (RazorpayX fund
 * account + penny drop with a name match) and only the last 4 digits come back. The first account
 * is ACTIVE once verified; a CHANGE waits 48 h (cooling) and needs finance approval
 * (`logistics.bank_change_approve`), and payouts are held meanwhile. The passbook photo is deleted
 * once the account is decided (≤ 7 days).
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
    const r = await this.deps.paymentClient.ifsc(code);
    if (r === null) throw new NotFoundError('IFSC');
    return { ifsc: code, ...r };
  }

  async submit(d: Driver, input: BankSubmit) {
    const repo = this.deps.bankRepository;
    if ((await repo.inFlight(d.driverId)) !== null)
      throw conflict('BANK_CHANGE_IN_PROGRESS', 'A bank account change is already being checked');
    const branch =
      input.accountType === 'BANK_ACCOUNT'
        ? await this.deps.paymentClient.ifsc(input.ifsc ?? '')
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
    const account: BankInput =
      input.accountType === 'BANK_ACCOUNT'
        ? {
            type: 'BANK_ACCOUNT',
            name: input.accountName,
            ifsc: input.ifsc ?? '',
            accountNumber: input.accountNumber ?? '',
          }
        : { type: 'VPA', name: input.accountName, vpa: input.vpa ?? '' };
    const active = await repo.active(d.driverId);
    const fa = await this.deps.paymentClient.createFundAccount(d.driverId, account);
    const earnings = await this.deps.settingsService.get('earnings');
    let row: BankRow;
    try {
      row = await this.deps.runInTransaction(async (tx) => {
        const created = await repo.create(tx, {
          driverId: d.driverId,
          status: 'VALIDATING',
          isChange: active !== null,
          fundAccountId: fa.fundAccountId,
          accountType: input.accountType,
          accountName: input.accountName,
          bankName: branch?.bank ?? null,
          branch: branch?.branch ?? null,
          ifsc: fa.ifsc,
          last4: fa.last4,
          vpaMasked: fa.vpaMasked,
          passbookKey: passbook?.key ?? null,
          passbookDeleteBy:
            passbook === null ? null : new Date(Date.now() + earnings.passbookDays * 86_400_000),
        });
        await this.deps.auditService.record(tx, driverActorOf(d), {
          action: active === null ? 'bank_account.submitted' : 'bank_account.change_requested',
          targetType: 'bank_account',
          targetId: created.id,
          after: { ...view(created), accountNumber: undefined },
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
    if (fa.status !== 'VALIDATING')
      await this.deps.runInTransaction((tx) =>
        this.applyValidation(tx, fa.fundAccountId, fa.status, fa.failureReason, d.requestId),
      );
    this.deps.logger.info(
      { bankAccountId: row.id, driverId: d.driverId },
      'bank account submitted',
    );
    return this.mine(d);
  }

  /** payout.fund_account_status_changed.v1 (or the synchronous answer): VALIDATING → next state. */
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

  /** Finance approves a change after the cooling period: the old account is replaced. */
  async approve(caller: Caller, id: string) {
    await this.deps.runInTransaction(async (tx) => {
      const repo = this.deps.bankRepository;
      const b = await repo.lock(tx, { id });
      if (b === null) throw new NotFoundError('Bank account');
      if (b.status !== 'AWAITING_APPROVAL')
        throw conflict('INVALID_STATE', `The account is ${b.status}`);
      if (b.coolingUntil !== null && b.coolingUntil > new Date())
        throw conflict('COOLING_PERIOD', 'The change can be approved after the cooling period', {
          coolingUntil: b.coolingUntil.toISOString(),
        });
      await repo.replaceActive(tx, b.driverId);
      const next = {
        status: 'ACTIVE',
        decidedBy: caller.userId,
        decidedAt: new Date(),
        passbookDeleteBy: new Date(),
      };
      await repo.update(tx, b.id, next);
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'bank_account.change_approved',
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
      if (b.status !== 'AWAITING_APPROVAL' && b.status !== 'VALIDATING')
        throw conflict('INVALID_STATE', `The account is ${b.status}`);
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

  async detail(id: string) {
    const b = await this.deps.bankRepository.find(id);
    if (b === null) throw new NotFoundError('Bank account');
    return { ...view(b), driverId: b.driverId };
  }

  /** Statements: where today's payout may go (held while unverified or while a change is pending). */
  async payoutAccount(driverId: string): Promise<PayoutAccount> {
    const repo = this.deps.bankRepository;
    const [active, flight] = await Promise.all([repo.active(driverId), repo.inFlight(driverId)]);
    if (active === null) return { held: 'BANK_NOT_VERIFIED' };
    if (flight?.isChange === true) return { held: 'BANK_CHANGE_PENDING' };
    return { fundAccountId: active.fundAccountId };
  }

  /** Job: delete passbook photos once decided (or after 7 days at the latest). */
  async housekeeping(): Promise<{ passbooksDeleted: number }> {
    const due = await this.deps.bankRepository.passbooksDue(100);
    if (due.length === 0) return { passbooksDeleted: 0 };
    await this.deps.mediaClient.remove(
      due.flatMap((r) => (r.passbookKey === null ? [] : [r.passbookKey])),
    );
    await this.deps.bankRepository.clearPassbooks(due.map((r) => r.id));
    return { passbooksDeleted: due.length };
  }

  /** user.deleted.v1: passbooks go now; fund accounts stay until every approved statement is paid. */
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
