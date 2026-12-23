import { isSuperAdmin } from '@farmx/common/auth';
import { NotFoundError } from '@farmx/common/errors';
import { vendorKeys } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';

import { istAt, istDay } from '../../adapters/clock.js';
import { emitVendorEvent } from '../../adapters/events.js';
import type { Caller } from '../../middleware/guards.js';
import { SYSTEM_ACTOR } from '../audit/index.js';
import type { PayeeRow } from './settlement.repository.js';
import {
  actorOf,
  assertVendor,
  conflict,
  found,
  inStatus,
  samePerson,
} from './settlement.shared.js';

export interface PayeeInput {
  expectedVersion?: number;
  accountName: string;
  accountNumber: string;
  ifsc: string;
  bankName?: string | null;
  proofKey?: string | null;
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
  proofKey: p.proofKey,
  updatedBy: p.updatedBy,
  version: p.version,
  updatedAt: p.updatedAt,
});

const KPI_TTL_SECONDS = 30;

/**
 * Vendor payout accounts (D-77 bank rule exception: AES-256-GCM, last 4 + IFSC in clear) and the
 * settlement KPIs. The full account is read only for an APPROVED run, by finance who did not
 * approve it, and every read is audited. A change is refused while a run is awaiting approval or
 * payment (no account swap between approval and transfer).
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
      | 'redis'
      | 'config'
      | 'logger'
    >,
  ) {}

  private get repo() {
    return this.deps.settlementRepository;
  }

  /** Masked payee; a vendor without one answers `configured: false` (version 0) so it can be set. */
  async get(vendorId: string) {
    const p = await this.repo.payee(vendorId);
    if (p !== null) return masked(p);
    return {
      vendorId,
      configured: false,
      accountName: null,
      accountMasked: null,
      last4: null,
      ifsc: null,
      bankName: null,
      proofKey: null,
      updatedBy: null,
      version: 0,
      updatedAt: null,
    };
  }

  async put(c: Caller, vendorId: string, input: PayeeInput) {
    await assertVendor(this.deps.warehouseClient, vendorId);
    const account = input.accountNumber.replaceAll(' ', '');
    const { cipher, kid } = this.deps.payeeCipher.encrypt(account);
    return this.deps.runInTransaction(async (tx) => {
      const exists = await this.repo.lock(tx, 'payee', vendorId);
      const before = exists ? await this.repo.payee(vendorId, tx) : null;
      if (before !== null && before.version !== input.expectedVersion)
        throw conflict('VERSION_CONFLICT', 'Changed by someone else; reload and try again', {
          currentVersion: before.version,
        });
      if (await this.repo.runInFlight(tx, vendorId))
        throw conflict(
          'RUN_IN_FLIGHT',
          'A run of this vendor awaits approval or payment; finish or hold it first',
        );
      const row = await this.repo.upsertPayee(tx, vendorId, {
        accountName: input.accountName,
        accountCipher: cipher,
        kid,
        last4: account.slice(-4),
        ifsc: input.ifsc.toUpperCase(),
        bankName: input.bankName ?? null,
        proofKey: input.proofKey ?? null,
        updatedBy: c.userId,
      });
      await this.deps.auditService.record(tx, actorOf(c), {
        action: before === null ? 'payee.create' : 'payee.update',
        targetType: 'payee',
        targetId: vendorId,
        before: before === null ? null : masked(before),
        after: masked(row),
        reason: input.reason,
      });
      return masked(row);
    });
  }

  /** The full account for paying an APPROVED run; refused to its approvers; audited. */
  async forRun(c: Caller, runId: string) {
    const run = inStatus(found(await this.repo.run(runId), 'Settlement run'), ['APPROVED']);
    if ([run.approvedBy, run.dualBy].includes(c.userId) && !isSuperAdmin(c))
      throw samePerson('An approver of this run cannot read the bank account');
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
    const exposure = k.accrued + k.inRun;
    const ceiling = BigInt(this.deps.config.SETTLEMENT_EXPOSURE_CEILING_PAISE);
    return {
      asOf: new Date().toISOString(),
      pendingPricing: k.pendingPricing,
      payablesOnHold: k.onHold,
      accruedPaise: Number(k.accrued),
      notDuePaise: Number(k.notDue),
      inRunPaise: Number(k.inRun),
      vendorsDue: k.vendors,
      runsAwaitingApproval: k.awaitingApproval,
      runsAwaitingDual: k.awaitingDual,
      runsApprovedUnpaid: k.approvedUnpaid,
      paidTodayPaise: Number(k.paidToday),
      reversalsPending: k.reversalsPending,
      deductionsPending: k.deductionsPending,
      /** K2: runs of the last 30 IST days paid on their run day / runs paid. */
      sameDayPayoutPct: same.paid === 0 ? null : Math.round((same.sameDay * 1000) / same.paid) / 10,
      exposurePaise: Number(exposure),
      exposureCeilingPaise: Number(ceiling),
      exposureState: exposure >= ceiling ? 'ALERT' : 'OK',
      /** TDS 194Q / TCS 52: waits for CA sign-off (D-77 Future). */
      tds: 'NOT_AVAILABLE',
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
