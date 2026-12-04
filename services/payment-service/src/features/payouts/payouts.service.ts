import {
  AppError,
  ConflictError,
  ErrorCode,
  NotFoundError,
  ServiceUnavailableError,
} from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import type { RunInTransaction, Tx } from '@farmx/database';

import { emitPaymentEvent } from '../../adapters/events.js';
import { GatewayError } from '../../adapters/gateway.js';
import type {
  PayoutAccount,
  PayoutProvider,
  ProviderPayout,
  ProviderValidation,
} from '../../adapters/payouts.js';
import type { FundAccountRow, PayoutRow, PayoutsRepository } from './payouts.repository.js';
import { type PayoutStatus, canMove, maskVpa, nameMatches, toStatus } from './payouts.rules.js';

interface Deps {
  payoutsRepository: PayoutsRepository;
  payoutProvider: PayoutProvider;
  runInTransaction: RunInTransaction;
  logger: Logger;
}

export interface FundAccountInput {
  ownerType: string;
  ownerId: string;
  account: PayoutAccount;
}

export interface PayoutInput {
  sourceType: string;
  sourceRef: string;
  fundAccountId: string;
  amountPaise: number;
  narration?: string;
}

const MAX_SEND_ATTEMPTS = 10;
const STALE_MS = 30 * 60_000;

const fundView = (f: FundAccountRow) => ({
  fundAccountId: f.id,
  ownerType: f.ownerType,
  ownerId: f.ownerId,
  accountType: f.accountType,
  nameOnAccount: f.nameOnAccount,
  ifsc: f.ifsc,
  last4: f.last4,
  vpaMasked: f.vpaMasked,
  status: f.status,
  nameMatch: f.nameMatch,
  failureReason: f.failureReason,
  validatedAt: f.validatedAt?.toISOString() ?? null,
});

const payoutView = (p: PayoutRow) => ({
  payoutId: p.id,
  sourceType: p.sourceType,
  sourceRef: p.sourceRef,
  fundAccountId: p.fundAccountId,
  amountPaise: p.amountPaise,
  mode: p.mode,
  status: p.status,
  statusReason: p.statusReason,
  utr: p.utr,
  attempts: p.attempts,
  processedAt: p.processedAt?.toISOString() ?? null,
  createdAt: p.createdAt.toISOString(),
});

const providerError = (err: unknown): never => {
  if (err instanceof AppError) throw err;
  if (err instanceof GatewayError && err.retryable)
    throw new ServiceUnavailableError('Payout provider is not reachable; try again shortly');
  throw new AppError(
    ErrorCode.VALIDATION_ERROR,
    err instanceof Error ? err.message : 'The payout provider refused the request',
    422,
    { details: { reason: 'PROVIDER_REJECTED' } },
  );
};

/**
 * Payouts (D-67 Phase 6): fund accounts with penny-drop validation and a name match, and payouts
 * keyed by the caller's `sourceRef` (one ever). Sends use the payout id as the provider idempotency
 * key, so a retry after a crash never pays twice. Status only moves forward (webhooks are late and
 * out of order); every move is published as `payout.status_changed.v1`.
 */
export class PayoutsService {
  constructor(private readonly deps: Deps) {}

  async createFundAccount(input: FundAccountInput) {
    const { account } = input;
    const provider = this.deps.payoutProvider;
    const created = await provider
      .createFundAccount(`${input.ownerType}:${input.ownerId}`, account)
      .catch(providerError);
    const row = await this.deps.payoutsRepository.createFundAccount({
      ownerType: input.ownerType,
      ownerId: input.ownerId,
      provider: provider.name,
      providerContactId: created.contactId,
      providerFundAccountId: created.fundAccountId,
      accountType: account.type,
      nameOnAccount: account.name,
      ifsc: account.type === 'BANK_ACCOUNT' ? account.ifsc : null,
      last4: account.type === 'BANK_ACCOUNT' ? account.accountNumber.slice(-4) : null,
      vpaMasked: account.type === 'VPA' ? maskVpa(account.vpa) : null,
      status: 'VALIDATING',
    });
    try {
      const v = await provider.validateFundAccount(created.fundAccountId, account);
      await this.deps.payoutsRepository.updateFundAccount(undefined, row.id, {
        providerValidationId: v.id,
      });
      if (v.status !== 'created') await this.applyValidation(v, 'create');
    } catch (err) {
      // The account exists; a failed validation start is reported, not retried silently.
      this.deps.logger.warn({ err, fundAccountId: row.id }, 'fund account validation not started');
      await this.deps.runInTransaction((tx) =>
        this.failFundAccount(tx, row, 'VALIDATION_FAILED', 'create'),
      );
    }
    return this.fundAccount(row.id);
  }

  async fundAccount(id: string) {
    const f = await this.deps.payoutsRepository.fundAccount(id);
    if (f === null) throw new NotFoundError('Fund account');
    return fundView(f);
  }

  ifsc(code: string) {
    return this.deps.payoutProvider.ifsc(code.toUpperCase()).catch(providerError);
  }

  /** Validation result (sync from create, or the webhook): VERIFIED only with a name match. */
  async applyValidation(v: ProviderValidation, correlationId: string): Promise<boolean> {
    return this.deps.runInTransaction(async (tx) => {
      const f =
        (await this.deps.payoutsRepository.lockFundAccountByProvider(tx, {
          providerValidationId: v.id,
        })) ??
        (v.fundAccountId === ''
          ? null
          : await this.deps.payoutsRepository.lockFundAccountByProvider(tx, {
              providerFundAccountId: v.fundAccountId,
            }));
      if (f?.status !== 'VALIDATING' || v.status === 'created') return false;
      if (v.status === 'failed')
        return this.failFundAccount(tx, f, 'VALIDATION_FAILED', correlationId);
      if (v.accountStatus !== 'active')
        return this.failFundAccount(tx, f, 'INVALID_ACCOUNT', correlationId);
      const match = v.registeredName !== null && nameMatches(f.nameOnAccount, v.registeredName);
      if (!match) return this.failFundAccount(tx, f, 'NAME_MISMATCH', correlationId, false);
      await this.deps.payoutsRepository.updateFundAccount(tx, f.id, {
        status: 'VERIFIED',
        nameMatch: true,
        validatedAt: new Date(),
        providerValidationId: v.id,
      });
      await this.emitFund(tx, f, 'VERIFIED', true, null, correlationId);
      return true;
    });
  }

  private async failFundAccount(
    tx: Tx,
    f: FundAccountRow,
    reason: string,
    correlationId: string,
    nameMatch: boolean | null = null,
  ): Promise<boolean> {
    await this.deps.payoutsRepository.updateFundAccount(tx, f.id, {
      status: 'FAILED',
      failureReason: reason,
      nameMatch,
      validatedAt: new Date(),
    });
    await this.emitFund(tx, f, 'FAILED', nameMatch, reason, correlationId);
    return true;
  }

  private emitFund(
    tx: Tx,
    f: FundAccountRow,
    status: 'VERIFIED' | 'FAILED',
    nameMatch: boolean | null,
    failureReason: string | null,
    correlationId: string,
  ) {
    return emitPaymentEvent(
      tx,
      'payout.fund_account_status_changed.v1',
      {
        fundAccountId: f.id,
        ownerType: f.ownerType,
        ownerId: f.ownerId,
        status,
        nameMatch,
        failureReason,
        at: new Date().toISOString(),
      },
      correlationId,
    );
  }

  /** One payout per sourceRef (a replay returns it); sent at once, else by the sync job. */
  async createPayout(input: PayoutInput) {
    const repo = this.deps.payoutsRepository;
    const f = await repo.fundAccount(input.fundAccountId);
    if (f === null) throw new NotFoundError('Fund account');
    if (f.status !== 'VERIFIED')
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'The fund account is not verified', 422, {
        details: { reason: 'FUND_ACCOUNT_NOT_VERIFIED' },
      });
    const row = await repo.createPayout({
      sourceType: input.sourceType,
      sourceRef: input.sourceRef,
      fundAccountId: f.id,
      amountPaise: input.amountPaise,
      mode: f.accountType === 'VPA' ? 'UPI' : 'IMPS',
      narration: (input.narration ?? 'FarmX payout').slice(0, 30),
      provider: this.deps.payoutProvider.name,
      status: 'CREATED',
    });
    if (row.amountPaise !== input.amountPaise || row.fundAccountId !== f.id)
      throw new ConflictError('This sourceRef was used for another payout', {
        details: { reason: 'SOURCE_REF_REUSED' },
      });
    if (row.status === 'CREATED') await this.send(row.id);
    return this.payout(row.id);
  }

  async payout(id: string) {
    const p = await this.deps.payoutsRepository.payout(id);
    if (p === null) throw new NotFoundError('Payout');
    return payoutView(p);
  }

  /** One send attempt (claimed; backoff 1, 2, 4 … 60 min). */
  private async send(id: string): Promise<void> {
    const repo = this.deps.payoutsRepository;
    const row = await repo.payout(id);
    if (row === null) return;
    const delayMin = Math.min(2 ** row.attempts, 60);
    if (!(await repo.claimSend(id, new Date(Date.now() + delayMin * 60_000)))) return;
    const f = await repo.fundAccount(row.fundAccountId);
    if (f === null) return;
    try {
      const p = await this.deps.payoutProvider.createPayout({
        fundAccountId: f.providerFundAccountId,
        amountPaise: row.amountPaise,
        mode: row.mode === 'UPI' ? 'UPI' : 'IMPS',
        referenceId: row.id,
        narration: row.narration,
        idempotencyKey: row.id,
      });
      await this.applyProvider(p, 'send', row.id);
    } catch (err) {
      const retryable = err instanceof GatewayError && err.retryable;
      this.deps.logger.warn({ err, payoutId: id, retryable }, 'payout send failed');
      if (retryable && row.attempts + 1 < MAX_SEND_ATTEMPTS) return;
      await this.move(row.id, 'FAILED', {
        reason: err instanceof Error ? err.message.slice(0, 200) : 'SEND_FAILED',
        utr: null,
        providerPayoutId: null,
        correlationId: 'send',
      });
    }
  }

  /** A provider payout (send result, refetch or webhook) → our row, forward only. */
  async applyProvider(p: ProviderPayout, correlationId: string, ourId?: string): Promise<boolean> {
    const repo = this.deps.payoutsRepository;
    const row =
      (ourId === undefined ? null : await repo.payout(ourId)) ??
      (await repo.byProvider(p.id)) ??
      (p.referenceId === null ? null : await repo.payout(p.referenceId).catch(() => null));
    if (row === null) return false;
    return this.move(row.id, toStatus(p.status), {
      reason: p.reason,
      utr: p.utr,
      providerPayoutId: p.id,
      correlationId,
    });
  }

  private move(
    id: string,
    to: PayoutStatus,
    o: {
      reason: string | null;
      utr: string | null;
      providerPayoutId: string | null;
      correlationId: string;
    },
  ): Promise<boolean> {
    return this.deps.runInTransaction(async (tx) => {
      const row = await this.deps.payoutsRepository.lockPayout(tx, id);
      if (row === null) return false;
      const status = row.status as PayoutStatus;
      if (!canMove(status, to)) {
        if (row.providerPayoutId === null && o.providerPayoutId !== null)
          await this.deps.payoutsRepository.updatePayout(tx, id, {
            providerPayoutId: o.providerPayoutId,
          });
        return false;
      }
      const now = new Date();
      await this.deps.payoutsRepository.updatePayout(tx, id, {
        status: to,
        statusReason: o.reason,
        utr: o.utr ?? row.utr,
        ...(o.providerPayoutId === null ? {} : { providerPayoutId: o.providerPayoutId }),
        ...(to === 'QUEUED' ? { queuedAt: now } : {}),
        ...(to === 'PROCESSED' ? { processedAt: now } : {}),
        ...(to === 'FAILED' || to === 'REVERSED' ? { failedAt: now } : {}),
      });
      if (to === 'QUEUED')
        this.deps.logger.warn(
          { payoutId: id, reason: o.reason, amountPaise: row.amountPaise },
          'payout queued by the provider (top up the RazorpayX balance)',
        );
      await emitPaymentEvent(
        tx,
        'payout.status_changed.v1',
        {
          payoutId: id,
          sourceType: row.sourceType,
          sourceRef: row.sourceRef,
          status: to as Exclude<PayoutStatus, 'CREATED'>,
          reason: o.reason,
          utr: o.utr ?? row.utr,
          amountPaise: row.amountPaise,
          at: now.toISOString(),
        },
        o.correlationId,
      );
      return true;
    });
  }

  /**
   * Job: send CREATED payouts that are due, refetch QUEUED / PROCESSING ones untouched for 30 min
   * (missed webhooks), and alert while payouts sit QUEUED (low balance).
   */
  async syncDue(): Promise<{ sent: number; refreshed: number; queued: number }> {
    const repo = this.deps.payoutsRepository;
    const due = await repo.dueSends(50);
    for (const p of due) await this.send(p.id);
    const stale = await repo.stale(new Date(Date.now() - STALE_MS), 50);
    let queued = 0;
    for (const p of stale) {
      if (p.status === 'QUEUED') queued += 1;
      try {
        await this.applyProvider(
          await this.deps.payoutProvider.fetchPayout(p.providerPayoutId ?? ''),
          'payout-sync',
          p.id,
        );
        // Touch it so the next refetch waits another 30 min.
        await repo.updatePayout(undefined, p.id, {});
      } catch (err) {
        this.deps.logger.warn({ err, payoutId: p.id }, 'payout refetch failed');
      }
    }
    if (queued > 0)
      this.deps.logger.error(
        { queued },
        'payouts QUEUED for over 30 minutes (low RazorpayX balance?)',
      );
    return { sent: due.length, refreshed: stale.length, queued };
  }
}
