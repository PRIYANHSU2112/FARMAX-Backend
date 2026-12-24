import { NotFoundError, ValidationError } from '@farmx/common/errors';
import { type FeedPosition, feedCursor, feedJson, feedPosition } from '@farmx/common/feeds';
import { SheetError, readSheet } from '@farmx/common/sheets';
import { advisoryXactLock } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { GatewaySettlement, GatewaySettlementLine } from '../../adapters/gateway.js';
import { MockGateway } from '../../adapters/mock-gateway.js';
import { ReportError, type ReportedSettlement, readReport } from './settlements.report.js';
import type { LineInput, SettlementInput } from './settlements.repository.js';

const DAY_MS = 86_400_000;
const istDay = (at: Date) => new Date(at.getTime() + 330 * 60_000).toISOString().slice(0, 10);
/** Razorpay settles in two working days; with a weekend and a holiday it is still done after five. */
const LATE_DAYS = 5;
/** A settlement can change (in the bank, failed) or be listed late: read a little again. */
const OVERLAP_MS = 3 * DAY_MS;
const FIRST: FeedPosition = feedPosition(undefined);

const netOf = (l: Pick<GatewaySettlementLine, 'grossPaise' | 'feePaise' | 'taxPaise'>) =>
  l.grossPaise - l.feePaise - l.taxPaise;
const total = (lines: readonly GatewaySettlementLine[], of: (l: GatewaySettlementLine) => number) =>
  lines.reduce((n, l) => n + of(l), 0);
const inRupees = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN')}`;
/** Same content = nothing to write, so readers of the feed see only real changes. */
const fingerprint = (value: object): string =>
  JSON.stringify(value, (_, v: unknown) => (typeof v === 'bigint' ? Number(v) : v));

/**
 * What the gateway paid into the bank account (D-84). The gateway's own report is the source: pulled
 * every 6 hours, or uploaded as a file when the API cannot be used. Reading it again changes nothing.
 */
export class SettlementsService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'gateway'
      | 'logger'
      | 'runInTransaction'
      | 'settlementsRepository'
      | 'paymentsRepository'
      | 'refundsRepository'
      | 'jobsRuntime'
    >,
  ) {}

  private get repo() {
    return this.deps.settlementsRepository;
  }

  /** New settlements since the last known one, or everything between two moments again. */
  async pull(range?: { from: Date; to: Date }): Promise<{ saved: number }> {
    const { gateway, logger } = this.deps;
    if (gateway instanceof MockGateway) return { saved: await this.payOutMock(gateway) };
    const from = range?.from ?? (await this.since());
    if (from === null) return { saved: 0 };
    const heads = await gateway.settlements(from, range?.to ?? new Date());
    const finished =
      range === undefined ? await this.repo.finished(heads.map((h) => h.id)) : new Set<string>();
    const open = heads.filter((h) => !finished.has(h.id));
    let saved = 0;
    for (const day of new Set(open.map((h) => istDay(h.at)))) {
      const lines = await gateway.settlementLines(day);
      for (const h of open)
        if (istDay(h.at) === day && (await this.save(h, lines.get(h.id) ?? [], 'API'))) saved += 1;
    }
    if (saved > 0) logger.info({ saved }, 'gateway settlements read');
    return { saved };
  }

  /** Reads a range soon (at once when jobs are off). */
  async pullSoon(range: { from: Date; to: Date }): Promise<{ queued: boolean }> {
    const queued = await this.deps.jobsRuntime.pullSettlements(range);
    if (!queued) await this.pull(range);
    return { queued };
  }

  private async since(): Promise<Date | null> {
    const until = await this.repo.pulledUntil();
    if (until !== null) return new Date(until.getTime() - OVERLAP_MS);
    const [first] = await this.deps.paymentsRepository.unsettled(FIRST, 1);
    return first?.at ?? null;
  }

  /** Dev and test: what is older than two days arrives in one transfer. */
  private async payOutMock(gateway: MockGateway): Promise<number> {
    const before = new Date(Date.now() - 2 * DAY_MS);
    const [paid, refunded] = await Promise.all([
      this.deps.paymentsRepository.unsettled(FIRST, 500, before),
      this.deps.refundsRepository.unsettled(FIRST, 500, before),
    ]);
    const { head, lines } = gateway.settle(
      [
        ...paid.map((p) => ({ ...p, grossPaise: Number(p.amountPaise) })),
        ...refunded.map((r) => ({ ...r, grossPaise: -Number(r.amountPaise) })),
      ].filter((e) => e.provider === 'MOCK'),
    );
    return head.amountPaise > 0 && (await this.save(head, lines, 'API')) ? 1 : 0;
  }

  /** The report finance downloaded from the Razorpay dashboard: all of it, or nothing. */
  async import(content: Buffer): Promise<{ settlements: number; saved: number }> {
    const reported = this.readFile(content);
    const known = await this.repo.amounts(reported.map((r) => r.head.id));
    const heads = reported.map((r) => {
      const paise = total(r.lines, netOf);
      return { ...r, paise, amountPaise: r.amountPaise ?? known.get(r.head.id) ?? paise };
    });
    const wrong = heads.filter((h) => h.paise !== h.amountPaise);
    if (wrong.length > 0)
      throw new ValidationError(
        wrong.slice(0, 20).map((h) => ({
          path: 'content',
          message: `Settlement ${h.head.id}: its rows add up to ${inRupees(h.paise)}, but ${inRupees(h.amountPaise)} was paid. Download the report for whole days.`,
        })),
      );
    let saved = 0;
    for (const h of heads)
      if (await this.save({ ...h.head, amountPaise: h.amountPaise }, h.lines, 'FILE')) saved += 1;
    return { settlements: heads.length, saved };
  }

  private readFile(content: Buffer): ReportedSettlement[] {
    try {
      const reported = readReport(readSheet(content));
      if (reported.length > 0) return reported;
      throw new ReportError('The report has no settled payments');
    } catch (err) {
      if (err instanceof SheetError || err instanceof ReportError)
        throw new ValidationError([{ path: 'content', message: err.message }]);
      throw err;
    }
  }

  /** One settlement with its lines, tied to our payments and refunds. False = nothing changed. */
  private save(
    head: GatewaySettlement,
    given: readonly GatewaySettlementLine[],
    source: 'API' | 'FILE',
  ): Promise<boolean> {
    const { runInTransaction, paymentsRepository, refundsRepository, gateway } = this.deps;
    return runInTransaction(async (tx) => {
      await advisoryXactLock(tx, `settlement:${head.id}`);
      const before = await this.repo.byProviderId(tx, head.id);
      // The gateway moves the payments of a failed transfer to the next one: a report cannot undo that.
      if (before?.status === 'FAILED' && source === 'FILE') return false;
      const had = before === null ? [] : await this.repo.linesOf(tx, before.id);
      const lines =
        given.length > 0
          ? given
          : had.map((l) => ({
              ...l,
              grossPaise: Number(l.grossPaise),
              feePaise: Number(l.feePaise),
              taxPaise: Number(l.taxPaise),
              at: l.happenedAt,
            }));
      const idsOf = (type: string) => lines.filter((l) => l.type === type).map((l) => l.entityId);
      const payments = await paymentsRepository.byProviderIds(tx, idsOf('payment'));
      const refunds = await refundsRepository.byProviderIds(tx, idsOf('refund'));
      const ours = new Map([
        ...payments.map(
          (p) => [p.providerPaymentId, { id: p.id, paise: p.capturedPaise }] as const,
        ),
        ...refunds.map((r) => [r.providerRefundId, { id: r.id, paise: -r.amountPaise }] as const),
      ]);
      const rows = lines
        .map(
          (l) =>
            ({
              entityId: l.entityId,
              type: l.type.slice(0, 20),
              grossPaise: BigInt(l.grossPaise),
              feePaise: BigInt(l.feePaise),
              taxPaise: BigInt(l.taxPaise),
              netPaise: BigInt(netOf(l)),
              happenedAt: l.at,
              method: l.method?.slice(0, 20) ?? null,
              description: l.description?.slice(0, 300) ?? null,
              disputeId: l.disputeId,
              refId: ours.get(l.entityId)?.id ?? null,
              expectedPaise: ours.get(l.entityId)?.paise ?? null,
            }) satisfies LineInput,
        )
        .sort((a, b) => a.entityId.localeCompare(b.entityId));
      const part = (kind: (l: GatewaySettlementLine) => boolean) => {
        const of = lines.filter(kind);
        return { paise: BigInt(total(of, (l) => l.grossPaise)), count: of.length };
      };
      const [paid, back, other] = [
        part((l) => l.type === 'payment'),
        part((l) => l.type === 'refund'),
        part((l) => l.type !== 'payment' && l.type !== 'refund'),
      ];
      const input: SettlementInput = {
        provider: gateway.name,
        providerSettlementId: head.id,
        status: head.status,
        amountPaise: BigInt(head.amountPaise),
        utr: head.utr ?? before?.utr ?? null,
        settledAt: head.at,
        paymentsPaise: paid.paise,
        paymentsCount: paid.count,
        refundsPaise: back.paise,
        refundsCount: back.count,
        otherPaise: other.paise,
        otherCount: other.count,
        feePaise: BigInt(total(lines, (l) => l.feePaise)),
        taxPaise: BigInt(total(lines, (l) => l.taxPaise)),
        source: before?.source ?? source,
      };
      const pick = (row: object, like: object) =>
        fingerprint(
          Object.fromEntries(
            Object.keys(like).map((k) => [k, (row as Record<string, unknown>)[k]]),
          ),
        );
      const [firstRow] = rows;
      if (
        before !== null &&
        pick(before, input) === pick(input, input) &&
        rows.length === had.length &&
        (firstRow === undefined ||
          fingerprint(rows.map((r) => pick(r, firstRow))) ===
            fingerprint(
              had
                .sort((a, b) => a.entityId.localeCompare(b.entityId))
                .map((l) => pick(l, firstRow)),
            ))
      )
        return false;
      const { id } = await this.repo.put(tx, input, rows);
      const inBank = head.status !== 'FAILED';
      await paymentsRepository.setSettlement(
        tx,
        payments.map((p) => p.id),
        id,
        inBank,
      );
      await refundsRepository.setSettlement(
        tx,
        refunds.map((r) => r.id),
        id,
        inBank,
      );
      return true;
    });
  }

  // ── for accounting-service ──

  /** Where the customers' money is, and what we still have to give back. */
  async summary() {
    const lateBefore = new Date(Date.now() - LATE_DAYS * DAY_MS);
    const { paymentsRepository, refundsRepository, gateway } = this.deps;
    const [payments, refunds, onTheWay, refundsOwed] = await Promise.all([
      paymentsRepository.unsettledTotal(lateBefore),
      refundsRepository.unsettledTotal(lateBefore),
      this.repo.onTheWay(),
      refundsRepository.owed(),
    ]);
    const [out] = feedJson([
      {
        provider: gateway.name,
        lateAfterDays: LATE_DAYS,
        payments,
        refunds,
        onTheWay,
        refundsOwed,
      },
    ]);
    return out;
  }

  /** What only a person can explain: unknown lines, other amounts, transfers the bank refused. */
  async attention() {
    const [unmatched, failed] = await Promise.all([
      this.repo.unmatched(500),
      this.repo.failed(new Date(Date.now() - 30 * DAY_MS)),
    ]);
    return { unmatched: feedJson(unmatched), failed: feedJson(failed) };
  }

  /** Payments or refunds not settled yet, the longest waiting first. */
  async waiting(type: 'payment' | 'refund', after: string | undefined, limit: number) {
    const repo = type === 'payment' ? this.deps.paymentsRepository : this.deps.refundsRepository;
    const rows = await repo.unsettled(feedPosition(after), limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: feedJson(page),
      nextCursor:
        rows.length > limit && last !== undefined ? feedCursor({ at: last.at, id: last.id }) : null,
    };
  }

  async lines(id: string, after: string | undefined, limit: number) {
    if ((await this.repo.find(id)) === null) throw new NotFoundError('Settlement');
    const rows = await this.repo.lines(id, after, limit + 1);
    const page = rows.slice(0, limit);
    return {
      items: feedJson(page),
      nextCursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
    };
  }
}
