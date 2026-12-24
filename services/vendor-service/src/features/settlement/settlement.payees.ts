import { NotFoundError } from '@farmx/common/errors';
import { type Tx, isUniqueViolation } from '@farmx/database';
import { vendorKeys } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';

import { istAt, istDay } from '../../adapters/clock.js';
import { emitVendorEvent } from '../../adapters/events.js';
import type { Caller } from '../../middleware/guards.js';
import { SYSTEM_ACTOR } from '../audit/index.js';
import type { Page, PayeeChangeRow, PayeeRow } from './settlement.repository.js';
import type { Decide } from './settlement.runs.js';
import {
  actorOf,
  assertVendor,
  atVersion,
  conflict,
  found,
  inStatus,
  pageOf,
  samePerson,
} from './settlement.shared.js';

export interface PayeeInput {
  accountName: string;
  accountNumber: string;
  ifsc: string;
  bankName?: string | null;
  proofReceipt: string;
  reason: string;
}

/** Masked payee: the account number never leaves in a list or a plain read. */
const masked = (p: PayeeRow) => ({
  vendorId: p.vendorId,
  configured: true,
  accountName: p.accountName,
  accountMasked: `XXXXXX${p.last4}`,
  last4: p.last4,
  ifsc: p.ifsc,
  bankName: p.bankName,
  updatedBy: p.updatedBy,
  version: p.version,
  updatedAt: p.updatedAt,
});

/** A requested account: masked, without its proof key (the file has its own route). */
const changeView = (c: PayeeChangeRow) => ({
  id: c.id,
  vendorId: c.vendorId,
  accountName: c.accountName,
  accountMasked: `XXXXXX${c.last4}`,
  last4: c.last4,
  ifsc: c.ifsc,
  bankName: c.bankName,
  reason: c.reason,
  status: c.status,
  requestedBy: c.requestedBy,
  decidedBy: c.decidedBy,
  decidedAt: c.decidedAt,
  decisionNote: c.decisionNote,
  version: c.version,
  createdAt: c.createdAt,
  updatedAt: c.updatedAt,
});

const KPI_TTL_SECONDS = 30;

/**
 * Vendor payout accounts (D-77 bank rule exception: AES-256-GCM, last 4 + IFSC in clear) and the
 * settlement KPIs. The full account is read only for an APPROVED run, by finance who did not
 * approve it, and every read is audited. D-84: an account, the first one too, counts only after a
 * second person checked its proof and called the vendor on the number FarmX already had; the vendor's
 * payouts wait meanwhile (settlement.runs).
 */
export class SettlementPayees {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'settlementRepository'
      | 'runInTransaction'
      | 'auditService'
      | 'payeeCipher'
      | 'warehouseClient'
      | 'mediaFiles'
      | 'profilesService'
      | 'redis'
      | 'config'
      | 'logger'
    >,
  ) {}

  private get repo() {
    return this.deps.settlementRepository;
  }

  /**
   * Masked payee (`configured: false` = none yet), who checked it (null = set before two people were
   * needed) and the change that waits for its check.
   */
  async get(vendorId: string) {
    const [p, checked, pending] = await Promise.all([
      this.repo.payee(vendorId),
      this.repo.lastPayeeChange(vendorId, 'APPROVED'),
      this.repo.lastPayeeChange(vendorId, 'PENDING'),
    ]);
    const base =
      p === null
        ? {
            vendorId,
            configured: false,
            accountName: null,
            accountMasked: null,
            last4: null,
            ifsc: null,
            bankName: null,
            updatedBy: null,
            version: 0,
            updatedAt: null,
          }
        : masked(p);
    return {
      ...base,
      checkedBy: checked?.decidedBy ?? null,
      checkedAt: checked?.decidedAt ?? null,
      pendingChange: pending === null ? null : changeView(pending),
    };
  }

  // ── changes (D-84) ──

  async changes(q: Page & { status?: string; vendorId?: string }) {
    const p = pageOf(
      await this.repo.payeeChanges(
        { status: q.status === undefined ? undefined : [q.status], vendorId: q.vendorId },
        q,
      ),
      q.limit,
    );
    return { ...p, items: p.items.map((x) => changeView(x)) };
  }

  /** With the account in use and the contact FarmX already had: the number to call. */
  async change(id: string) {
    const ch = found(await this.repo.payeeChange(id), 'Bank account change');
    const [current, contact, history] = await Promise.all([
      this.repo.payee(ch.vendorId),
      this.deps.profilesService.contact(ch.vendorId),
      this.deps.auditService.history(id),
    ]);
    return {
      ...changeView(ch),
      current: current === null ? null : masked(current),
      contact,
      history,
    };
  }

  async changeFile(id: string) {
    const ch = found(await this.repo.payeeChange(id), 'Bank account change');
    return { name: `bank-proof-${ch.last4}`, ...(await this.deps.mediaFiles.read(ch.proofKey)) };
  }

  /** Asks for a first or a new account; nothing is paid to it until someone else approves it. */
  async request(c: Caller, vendorId: string, input: PayeeInput) {
    await assertVendor(this.deps.warehouseClient, vendorId);
    const proof = this.deps.mediaFiles.verify(
      input.proofReceipt,
      c.userId,
      'proofReceipt',
      'vendor_document',
    );
    const account = input.accountNumber.replaceAll(' ', '');
    const { cipher, kid } = this.deps.payeeCipher.encrypt(account);
    try {
      return await this.deps.runInTransaction(async (tx) => {
        const row = await this.repo.createPayeeChange(tx, {
          vendorId,
          accountName: input.accountName,
          accountCipher: cipher,
          kid,
          last4: account.slice(-4),
          ifsc: input.ifsc.toUpperCase(),
          bankName: input.bankName ?? null,
          proofKey: proof.key,
          reason: input.reason,
          requestedBy: c.userId,
        });
        await this.deps.auditService.record(tx, actorOf(c), {
          action: 'payee.change_requested',
          targetType: 'payee_change',
          targetId: row.id,
          after: { vendorId, last4: row.last4, ifsc: row.ifsc, accountName: row.accountName },
          reason: input.reason,
        });
        await this.notice(tx, row, {
          title: `New payout account ending ${row.last4}`,
          body: 'FarmX calls you to confirm it before any payout goes there; payouts wait until then. If you did not ask for this, tell FarmX at once.',
          high: 1,
        });
        return changeView(row);
      });
    } catch (err) {
      if (isUniqueViolation(err))
        throw conflict(
          'CHANGE_PENDING',
          'A bank account change of this vendor already waits for its check',
        );
      throw err;
    }
  }

  /** Another person saw the proof and called the vendor on the known number: the account is in use now. */
  approve(c: Caller, id: string, input: Decide & { note: string }) {
    return this.decide(c, id, input, 'APPROVED', async (tx, ch) => {
      if (ch.requestedBy === c.userId)
        throw samePerson('Someone other than the person who asked must check the account');
      const before = await this.repo.payee(ch.vendorId, tx);
      const row = await this.repo.upsertPayee(tx, ch.vendorId, {
        accountName: ch.accountName,
        accountCipher: ch.accountCipher,
        kid: ch.kid,
        last4: ch.last4,
        ifsc: ch.ifsc,
        bankName: ch.bankName,
        proofKey: ch.proofKey,
        updatedBy: ch.requestedBy,
      });
      await this.deps.auditService.record(tx, actorOf(c), {
        action: before === null ? 'payee.create' : 'payee.update',
        targetType: 'payee',
        targetId: ch.vendorId,
        before: before === null ? null : masked(before),
        after: masked(row),
        reason: input.note,
      });
      await this.notice(tx, ch, {
        title: `Payout account ending ${ch.last4} is checked`,
        body: 'FarmX pays your next payouts to this account.',
        high: 0,
      });
    });
  }

  reject(c: Caller, id: string, input: Decide & { note: string }) {
    return this.decide(c, id, input, 'REJECTED', (tx, ch) =>
      this.notice(tx, ch, {
        title: `Payout account ending ${ch.last4} was not accepted`,
        body: 'FarmX keeps paying to your present account. Contact FarmX finance if you did ask for the change.',
        high: 1,
      }),
    );
  }

  private decide(
    c: Caller,
    id: string,
    input: Decide & { note: string },
    status: 'APPROVED' | 'REJECTED',
    effect: (tx: Tx, change: PayeeChangeRow) => Promise<void>,
  ) {
    return this.deps.runInTransaction(async (tx) => {
      const locked = (await this.repo.lock(tx, 'payeeChange', id))
        ? await this.repo.payeeChange(id, tx)
        : null;
      const ch = inStatus(atVersion(locked, input.expectedVersion, 'Bank account change'), [
        'PENDING',
      ]);
      await effect(tx, ch);
      const row = await this.repo.updatePayeeChange(tx, id, {
        status,
        decidedBy: c.userId,
        decidedAt: new Date(),
        decisionNote: input.note,
      });
      await this.deps.auditService.record(tx, actorOf(c), {
        action: `payee.change_${status.toLowerCase()}`,
        targetType: 'payee_change',
        targetId: id,
        before: { status: ch.status },
        after: { status },
        reason: input.note,
      });
      return changeView(row);
    });
  }

  private notice(
    tx: Tx,
    ch: PayeeChangeRow,
    t: { title: string; body: string; high: 0 | 1 },
  ): Promise<void> {
    return emitVendorEvent(
      tx,
      'vendor.notice.v1',
      {
        vendorId: ch.vendorId,
        kind: 'payout_account',
        permission: 'vendor_finance.view',
        ref: ch.id,
        key: `payout-account:${ch.id}:${t.title}`.slice(0, 200),
        vars: { ...t, link: '/settlements' },
      },
      ch.id,
    );
  }

  /** The full account for paying an APPROVED run; refused to its approvers; audited. */
  async forRun(c: Caller, runId: string) {
    const run = inStatus(found(await this.repo.run(runId), 'Settlement run'), ['APPROVED']);
    if ([run.approvedBy, run.dualBy].includes(c.userId))
      throw samePerson('An approver of this run cannot read the bank account');
    if ((await this.repo.lastPayeeChange(run.vendorId, 'PENDING')) !== null)
      throw conflict(
        'BANK_CHANGE_PENDING',
        'A bank account change of this vendor waits for its check; decide it first',
      );
    const p = await this.repo.payee(run.vendorId);
    if (p === null) throw new NotFoundError('Payee');
    const accountNumber = this.deps.payeeCipher.decrypt(p.accountCipher, p.kid);
    await this.deps.runInTransaction((tx) =>
      this.deps.auditService.record(tx, actorOf(c), {
        action: 'payee.read',
        targetType: 'payee',
        targetId: run.vendorId,
        after: { runId, runNo: run.runNo },
      }),
    );
    return { runId, runNo: run.runNo, netPaise: Number(run.netPaise), ...masked(p), accountNumber };
  }

  /** Settlement KPIs (30 s cache; Redis down = computed every time). */
  async kpis() {
    const { redis, logger } = this.deps;
    const cached = await redis.get(vendorKeys.kpis()).catch(() => null);
    if (cached !== null)
      return JSON.parse(cached) as Awaited<ReturnType<SettlementPayees['computeKpis']>>;
    const k = await this.computeKpis();
    await redis
      .set(vendorKeys.kpis(), JSON.stringify(k), 'EX', KPI_TTL_SECONDS)
      .catch((err: unknown) => {
        logger.warn({ err }, 'kpi cache unavailable');
      });
    return k;
  }

  private async computeKpis() {
    const today = istDay();
    const from30 = istDay(new Date(Date.now() - 29 * 86_400_000));
    const [k, same] = await Promise.all([
      this.repo.kpis(istAt(today, '00:00')),
      this.repo.sameDay(from30, today),
    ]);
    const exposure = k.accrued + k.inRun + k.gstHeld;
    const ceiling = BigInt(this.deps.config.SETTLEMENT_EXPOSURE_CEILING_PAISE);
    return {
      asOf: new Date().toISOString(),
      pendingPricing: k.pendingPricing,
      payablesOnHold: k.onHold,
      accruedPaise: Number(k.accrued),
      notDuePaise: Number(k.notDue),
      inRunPaise: Number(k.inRun),
      gstHeldPaise: Number(k.gstHeld),
      vendorsDue: k.vendors,
      runsAwaitingApproval: k.awaitingApproval,
      runsAwaitingDual: k.awaitingDual,
      runsApprovedUnpaid: k.approvedUnpaid,
      paidTodayPaise: Number(k.paidToday),
      reversalsPending: k.reversalsPending,
      deductionsPending: k.deductionsPending,
      returnsPending: k.returnsPending,
      bankChangesPending: k.bankChangesPending,
      /** K2: runs of the last 30 IST days paid on their run day / runs paid. */
      sameDayPayoutPct: same.paid === 0 ? null : Math.round((same.sameDay * 1000) / same.paid) / 10,
      exposurePaise: Number(exposure),
      exposureCeilingPaise: Number(ceiling),
      exposureState: exposure >= ceiling ? 'ALERT' : 'OK',
    };
  }

  /** Sweep: exposure at or above the ceiling → `settlement.exposure_alert.v1`, once per IST day. */
  async exposureCheck(): Promise<boolean> {
    const k = await this.computeKpis();
    if (k.exposureState !== 'ALERT') return false;
    const day = istDay();
    return this.deps.runInTransaction(async (tx) => {
      await this.repo.alertLock(tx);
      if (await this.deps.auditService.exists(tx, `exposure:${day}`, 'exposure.alert'))
        return false;
      await this.deps.auditService.record(tx, SYSTEM_ACTOR, {
        action: 'exposure.alert',
        targetType: 'exposure',
        targetId: `exposure:${day}`,
        after: { exposurePaise: k.exposurePaise, ceilingPaise: k.exposureCeilingPaise },
      });
      await emitVendorEvent(
        tx,
        'settlement.exposure_alert.v1',
        {
          day,
          exposurePaise: String(k.exposurePaise),
          ceilingPaise: String(k.exposureCeilingPaise),
          vendors: k.vendorsDue,
        },
        `exposure:${day}`,
      );
      return true;
    });
  }
}
