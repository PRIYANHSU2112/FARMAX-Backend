import { isSuperAdmin } from '@farmx/common/auth';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import { type Paging, decodeCursor, encodeCursor } from '../../middleware/paging.js';
import { toPaise } from '../receiving/index.js';
import type { CostedReceipt, PeriodRow, SnapshotInsert, SnapshotRow } from './valuation.repository.js';

const conflict = (reason: string, message: string, details: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...details } });
const rupees = (p: bigint | null) => (p === null ? null : Number(p) / 100);
/** Integer division rounded half up (paise). */
const div = (a: bigint, b: bigint) => (a * 2n + b) / (2n * b);

export const istMonth = (d = new Date()) => new Date(d.getTime() + 19_800_000).toISOString().slice(0, 7);
/** First instant (UTC) of the IST month after `period`. */
export const periodEnd = (period: string) => {
  const [y, m] = period.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1) - 19_800_000);
};

export interface UnitCost {
  rupees: string;
  basis: 'WAC' | 'PO_PRICE';
}

/**
 * One SKU at one warehouse for a month (pure). WAC (periodic): previous month's WAC carried on its
 * quantity plus this month's costed receipts; first run = average of every costed receipt so far.
 * FIFO: the newest costed receipts cover the closing quantity; uncovered units at the WAC. No cost
 * at all → the last PO price (basis PO_PRICE), else NONE and the whole quantity lacks a basis.
 */
export const valueOne = (
  closingQty: number,
  receipts: readonly Pick<CostedReceipt, 'at' | 'qty' | 'valuePaise'>[],
  periodStart: Date,
  prev: { qty: number; wacUnitPaise: bigint | null } | null,
  poUnitPaise: bigint | null,
): Pick<SnapshotInsert, 'qty' | 'inQty' | 'inValuePaise' | 'wacUnitPaise' | 'wacValuePaise' | 'fifoValuePaise' | 'basisMissingQty' | 'costBasis'> => {
  const inMonth = receipts.filter((r) => r.at >= periodStart);
  const inQty = inMonth.reduce((n, r) => n + r.qty, 0);
  const inValue = inMonth.reduce((n, r) => n + r.valuePaise, 0n);
  let unit: bigint | null = null;
  if (prev?.wacUnitPaise != null) {
    const q = BigInt(prev.qty + inQty);
    unit = q > 0n ? div(BigInt(prev.qty) * prev.wacUnitPaise + inValue, q) : prev.wacUnitPaise;
  } else {
    const q = receipts.reduce((n, r) => n + r.qty, 0);
    if (q > 0) unit = div(receipts.reduce((n, r) => n + r.valuePaise, 0n), BigInt(q));
  }
  const basis = unit !== null ? 'WAC' : poUnitPaise !== null ? 'PO_PRICE' : 'NONE';
  const each = unit ?? poUnitPaise;
  let left = closingQty;
  let fifo = 0n;
  for (const r of [...receipts].sort((a, b) => b.at.getTime() - a.at.getTime())) {
    if (left <= 0) break;
    const take = Math.min(left, r.qty);
    fifo += div(r.valuePaise * BigInt(take), BigInt(r.qty));
    left -= take;
  }
  return {
    qty: closingQty,
    inQty,
    inValuePaise: inValue,
    wacUnitPaise: each,
    wacValuePaise: each === null ? null : each * BigInt(closingQty),
    // No unit cost means no costed receipt either: nothing to value.
    fifoValuePaise: each === null ? null : fifo + each * BigInt(left),
    basisMissingQty: each === null ? closingQty : 0,
    costBasis: basis,
  };
};

const view = (s: SnapshotRow & { sku?: string | null; name?: string | null }) => ({
  period: s.period,
  warehouseId: s.warehouseId,
  variantId: s.variantId,
  sku: s.sku ?? null,
  name: s.name ?? null,
  qty: s.qty,
  inQty: s.inQty,
  inValue: rupees(s.inValuePaise),
  wacUnit: rupees(s.wacUnitPaise),
  wacValue: rupees(s.wacValuePaise),
  fifoValue: rupees(s.fifoValuePaise),
  basisMissingQty: s.basisMissingQty,
  costBasis: s.costBasis,
});

/**
 * D-77 W21.09 valuation of FarmX-owned stock, and THE cost of a unit (`unitCosts`): latest WAC,
 * else the last accepted PO price. Write-offs, RTV debit notes, transfer documents and K5 (#50)
 * all read it, so every screen shows the same ₹.
 */
export class ValuationService {
  constructor(
    private readonly deps: Pick<Cradle, 'valuationRepository' | 'restockService' | 'auditService' | 'runInTransaction'>,
  ) {}

  private get repo() {
    return this.deps.valuationRepository;
  }

  /** Unit cost per `warehouseId:variantId` (rupees as text): latest WAC, else the last PO price. */
  async unitCosts(warehouseIds: readonly string[], variantIds: readonly string[]): Promise<Map<string, UnitCost>> {
    const [wac, po] = await Promise.all([
      this.repo.latestWac(warehouseIds, variantIds),
      this.deps.restockService.lastCosts(warehouseIds, variantIds),
    ]);
    const out = new Map<string, UnitCost>();
    for (const [k, v] of po) out.set(k, { rupees: v, basis: 'PO_PRICE' });
    for (const [k, v] of wac) out.set(k, { rupees: (Number(v) / 100).toFixed(2), basis: 'WAC' });
    return out;
  }

  /** Same, rupees only (drop-in for maps of price text). */
  async unitCostMap(warehouseIds: readonly string[], variantIds: readonly string[]): Promise<Map<string, string>> {
    return new Map([...(await this.unitCosts(warehouseIds, variantIds))].map(([k, v]) => [k, v.rupees]));
  }

  /** Month snapshot (re-runnable until LOCKED). Inputs are read before the period lock. */
  async run(actor: { userId: string | null; ip: string | null; requestId: string }, period: string, method: 'WAC' | 'FIFO' = 'WAC') {
    if (period > istMonth()) throw new ValidationError([{ path: 'body.period', message: 'cannot value a future month' }]);
    const end = periodEnd(period);
    const start = new Date(`${period}-01T00:00:00+05:30`);
    const prevPeriod = await this.repo.previousPeriod(period);
    const [closing, receipts, prev] = await Promise.all([
      this.repo.closing(),
      this.repo.costedReceipts(end),
      prevPeriod === null ? Promise.resolve([]) : this.repo.snapshotsOf(prevPeriod),
    ]);
    const po = await this.deps.restockService.lastCosts(
      [...new Set(closing.map((c) => c.warehouseId))],
      [...new Set(closing.map((c) => c.variantId))],
    );
    const byKey = new Map<string, CostedReceipt[]>();
    for (const r of receipts) {
      const k = `${r.warehouseId}:${r.variantId}`;
      byKey.set(k, [...(byKey.get(k) ?? []), r]);
    }
    const prevBy = new Map(prev.map((s) => [`${s.warehouseId}:${s.variantId}`, s]));
    const rows: SnapshotInsert[] = closing.map((c) => {
      const k = `${c.warehouseId}:${c.variantId}`;
      const p = po.get(k);
      return {
        period,
        warehouseId: c.warehouseId,
        variantId: c.variantId,
        ...valueOne(c.qty, byKey.get(k) ?? [], start, prevBy.get(k) ?? null, p === undefined ? null : BigInt(toPaise(p))),
      };
    });
    await this.deps.runInTransaction(async (tx) => {
      const before = await this.repo.lockPeriod(tx, period);
      if (before.status === 'LOCKED') throw conflict('PERIOD_LOCKED', `${period} is locked`);
      await this.repo.replaceSnapshots(tx, period, rows);
      await this.repo.updatePeriod(tx, period, {
        status: 'DRAFT',
        method,
        runAt: new Date(),
        runBy: actor.userId,
        reviewedBy: null,
        reviewedAt: null,
        reviewNote: null,
      });
      await this.deps.auditService.record(tx, actor, {
        action: 'valuation.run',
        targetType: 'valuation_period',
        targetId: uuidFor(period),
        before: { status: before.status },
        after: { period, method, skus: rows.length },
      });
    });
    return this.summary('ALL', period);
  }

  /** Daily 04:00 IST job: on the 1st, value the month that just ended. */
  async monthly() {
    const today = new Date(Date.now() + 19_800_000).toISOString().slice(0, 10);
    if (!today.endsWith('-01')) return { skipped: true };
    const prev = istMonth(new Date(Date.now() - 2 * 86_400_000));
    const p = await this.repo.period(prev);
    if (p?.status === 'LOCKED') return { skipped: true, period: prev };
    await this.run({ userId: null, ip: null, requestId: uuidv7() }, prev, (p?.method as 'WAC' | 'FIFO' | undefined) ?? 'WAC');
    return { period: prev };
  }

  async summary(scope: 'ALL' | readonly string[], period: string, warehouseId?: string) {
    const [p, totals] = await Promise.all([this.repo.period(period), this.repo.totals(scope, period, warehouseId)]);
    if (p === null) throw new NotFoundError('Valuation period');
    const sum = (f: (t: (typeof totals)[number]) => number) => totals.reduce((n, t) => n + f(t), 0);
    const qty = sum((t) => t.qty);
    const missing = sum((t) => t.missing);
    const wac = sum((t) => Number(t.wac)) / 100;
    const fifo = sum((t) => Number(t.fifo)) / 100;
    return {
      period,
      status: p.status,
      method: p.method,
      version: p.version,
      runAt: p.runAt,
      reviewedBy: p.reviewedBy,
      reviewedAt: p.reviewedAt,
      lockedBy: p.lockedBy,
      lockedAt: p.lockedAt,
      headline: p.method === 'FIFO' ? fifo : wac,
      wacValue: wac,
      fifoValue: fifo,
      units: qty,
      basisCoveragePct: qty === 0 ? 100 : Math.round(((qty - missing) / qty) * 1000) / 10,
      unitsWithoutCost: missing,
      byWarehouse: totals.map((t) => ({
        warehouseId: t.warehouseId,
        skus: t.skus,
        units: t.qty,
        wacValue: Number(t.wac) / 100,
        fifoValue: Number(t.fifo) / 100,
        unitsWithoutCost: t.missing,
        poPricedSkus: t.poPriced,
      })),
      basis: 'FarmX-owned stock only. PO price excl. GST + landed charges; closing quantity = on hand at the run.',
    };
  }

  async snapshots(caller: Caller, f: { period: string; warehouseId?: string; q?: string; missing?: boolean }, p: Paging) {
    if (f.warehouseId !== undefined) caller.access.require('inventory.view', f.warehouseId);
    const after = decodeCursor(p.cursor) as [string, string] | null;
    const rows = await this.repo.snapshots(caller.access.scope('inventory.view'), f, p.limit, after);
    const page = rows.slice(0, p.limit);
    const last = page.at(-1);
    return {
      items: page.map(view),
      nextCursor: rows.length > p.limit && last !== undefined ? encodeCursor([last.warehouseId, last.variantId]) : null,
      limit: p.limit,
    };
  }

  periods() {
    return this.repo.periods(24);
  }

  /** DRAFT → REVIEWED (finance, GLOBAL settlements.approve). */
  async review(caller: Caller, period: string, input: { expectedVersion: number; note?: string | null }) {
    this.requireFinance(caller);
    await this.step(caller, period, input.expectedVersion, 'DRAFT', 'valuation.reviewed', () => ({
      status: 'REVIEWED',
      reviewedBy: caller.userId,
      reviewedAt: new Date(),
      reviewNote: input.note ?? null,
    }));
    return this.summary('ALL', period);
  }

  /** REVIEWED → LOCKED by a second finance user (never the reviewer). */
  async lock(caller: Caller, period: string, input: { expectedVersion: number }) {
    this.requireFinance(caller);
    await this.step(caller, period, input.expectedVersion, 'REVIEWED', 'valuation.locked', (p) => {
      if (p.reviewedBy === caller.userId && !isSuperAdmin(caller))
        throw new ForbiddenError('Another person must lock the month you reviewed (segregation of duties)');
      return { status: 'LOCKED', lockedBy: caller.userId, lockedAt: new Date() };
    });
    return this.summary('ALL', period);
  }

  // ── landed charges ──

  async charges(caller: Caller, receivingId: string) {
    const r = await this.visibleReceiving(caller, receivingId, 'inventory.view');
    const rows = await this.repo.charges(r.id);
    return rows.map((c) => ({ ...c, amount: Number(c.amountPaise) / 100 }));
  }

  async addCharge(caller: Caller, receivingId: string, input: { kind: string; amountPaise: number; note?: string | null }) {
    const r = await this.visibleReceiving(caller, receivingId, 'inventory.receive');
    await this.deps.runInTransaction(async (tx) => {
      const locked = await this.repo.lockReceiving(tx, r.id);
      if (locked === null) throw new NotFoundError('Receiving');
      if (['GRN_POSTED', 'CANCELLED', 'VOID'].includes(locked.status))
        throw conflict('RECEIVING_CLOSED', `Charges go in before the GRN is posted (this receiving is ${locked.status})`);
      const c = await this.repo.addCharge(tx, {
        receivingId: r.id,
        kind: input.kind,
        amountPaise: BigInt(input.amountPaise),
        note: input.note ?? null,
        createdBy: caller.userId,
      });
      await this.deps.auditService.record(tx, { userId: caller.userId, ip: caller.ip, requestId: caller.requestId }, {
        action: 'receiving.charge_added',
        targetType: 'receiving',
        targetId: r.id,
        after: { chargeId: c.id, kind: input.kind, amountPaise: input.amountPaise },
      });
    });
    return this.charges(caller, receivingId);
  }

  private async visibleReceiving(caller: Caller, id: string, key: string) {
    const r = await this.repo.receiving(id);
    if (r === null || !caller.access.can(key, r.warehouseId)) throw new NotFoundError('Receiving');
    return r;
  }

  private requireFinance(caller: Caller) {
    if (!caller.access.isGlobal('settlements.approve'))
      throw new ForbiddenError('Valuation review and lock need the GLOBAL settlements.approve permission');
  }

  private async step(
    caller: Caller,
    period: string,
    expectedVersion: number,
    from: string,
    action: string,
    data: (p: PeriodRow) => Parameters<Cradle['valuationRepository']['updatePeriod']>[2],
  ) {
    await this.deps.runInTransaction(async (tx) => {
      if ((await this.repo.period(period, tx)) === null) throw new NotFoundError('Valuation period');
      const p = await this.repo.lockPeriod(tx, period);
      if (p.version !== expectedVersion)
        throw conflict('VERSION_CONFLICT', 'The month changed; reload it', { currentVersion: p.version });
      if (p.status !== from) throw conflict('INVALID_STATE', `${period} is ${p.status}`);
      await this.repo.updatePeriod(tx, period, data(p));
      await this.deps.auditService.record(tx, { userId: caller.userId, ip: caller.ip, requestId: caller.requestId }, {
        action,
        targetType: 'valuation_period',
        targetId: uuidFor(period),
        before: { status: p.status },
      });
    });
  }
}

/** Audit target ids are uuids: a stable one per month (YYYY-MM → 00000000-0000-0000-0000-0000YYYYMM00). */
const uuidFor = (period: string) => `00000000-0000-0000-0000-0000${period.replace('-', '')}00`;
