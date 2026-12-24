import { isSuperAdmin } from '@farmx/common/auth';
import { NotFoundError } from '@farmx/common/errors';
import { toPage } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Caller, VendorCaller } from '../../middleware/guards.js';
import { type ActorRef, actorOf, atVersion, conflict, found, samePerson } from '../../shared/helpers.js';
import type { Day180Row } from './liquidation.repository.js';
import { DAY180_WINDOW_DAYS, istEnd, plusDays, rupees } from './liquidation.rules.js';

type Choice = 'RETURN' | 'DESTROY';
interface Lot {
  lotKey: string;
  batchId: string;
  warehouseId: string;
  node: string;
  variantId: string;
  sku: string | null;
  item: string;
  batch: string;
  units: number;
  value: string;
  receivedAt: string;
  challanDate: string;
  returnBy: string;
  dueOn: string;
  rtvId: string | null;
}
interface Lots {
  storageRatePaise: number;
  graceDays: number;
  lots: Lot[];
}
interface Page {
  cursor?: string;
  limit: number;
}

const vendorActor = (vc: VendorCaller): ActorRef => ({ userId: vc.userId, ip: vc.ip, requestId: vc.requestId });

/**
 * D-79 P8 day-180 (#180–182): sale-or-return lots reaching the 6-month return date. The vendor
 * chooses RETURN / DESTROY; FarmX staff approve by hand, then run the return or the destruction in
 * the warehouse and record its document number here (execute). D-84: the six months count from the
 * vendor's challan and cannot be extended (GST law); an old EXTEND choice can only be replaced.
 */
export class Day180Service {
  constructor(private readonly deps: Pick<Cradle, 'liquidationRepository' | 'upstreams' | 'runInTransaction' | 'auditService' | 'liquidationService'>) {}

  private get repo() {
    return this.deps.liquidationRepository;
  }

  private lots(vendorId: string): Promise<Lots> {
    return this.deps.upstreams.call<Lots>('warehouse', 'GET', `/internal/wms/vendor-stock/${vendorId}/sor-lots?dueWithinDays=${String(DAY180_WINDOW_DAYS)}`);
  }

  private async decisionsFor(vendorId: string, lots: readonly Lot[]): Promise<Map<string, Day180Row>> {
    const keys = lots.map((l) => l.lotKey);
    const chunks = Array.from({ length: Math.ceil(keys.length / 100) }, (_, i) => keys.slice(i * 100, i * 100 + 100));
    const rows = (await Promise.all(chunks.map((c) => this.repo.decisions(vendorId, c)))).flat();
    return new Map(rows.map((d) => [d.lotKey, d]));
  }

  private row(l: Lot, graceDays: number, d: Day180Row | undefined) {
    return {
      lotId: l.lotKey,
      item: l.item,
      sku: l.sku,
      batch: l.batch,
      node: l.node,
      units: l.units,
      value: l.value,
      receivedAt: l.receivedAt,
      challanDate: l.challanDate,
      returnBy: l.returnBy,
      dueOn: l.dueOn,
      graceEndsAt: istEnd(plusDays(l.dueOn, graceDays)).toISOString(),
      decision: (d?.choice ?? null) as Choice | 'EXTEND' | null,
      decisionStatus: d?.status ?? null,
      rtvId: l.rtvId,
    };
  }

  /** #180 lots due within 30 days (or past due), earliest first, with the vendor's decision. */
  async list(vendorId: string, q: Page) {
    const { lots, graceDays } = await this.lots(vendorId);
    const decisions = await this.decisionsFor(vendorId, lots);
    const rows = lots.map((l) => this.row(l, graceDays, decisions.get(l.lotKey)));
    const start = Math.max(0, Number(q.cursor ?? 0) || 0);
    return { items: rows.slice(start, start + q.limit), nextCursor: start + q.limit < rows.length ? String(start + q.limit) : null, limit: q.limit };
  }

  private async lot(vendorId: string, lotKey: string) {
    const all = await this.lots(vendorId);
    const l = all.lots.find((x) => x.lotKey === lotKey);
    if (l === undefined) throw new NotFoundError('Lot');
    return { l, all };
  }

  /** #181 the options with what each costs the vendor, and the papers. */
  async detail(vendorId: string, lotKey: string) {
    const { l, all } = await this.lot(vendorId, lotKey);
    const [d] = await this.repo.decisions(vendorId, [lotKey]);
    const perDay = all.storageRatePaise * l.units;
    return {
      ...this.row(l, all.graceDays, d),
      storagePerDay: rupees(perDay),
      options: [
        { choice: 'RETURN' as const, fee: null, detail: 'FarmX returns the lot to you (delivery challan, e-way bill). Freight is quoted by the warehouse and recovered as a settlement deduction.' },
        { choice: 'DESTROY' as const, fee: null, detail: 'Certified destruction at an approved facility. The fee is quoted by FarmX and recovered as a settlement deduction.' },
      ],
      note: d?.note ?? null,
      reason: d?.reason ?? null,
      documentNo: d?.documentNo ?? null,
      // shortcut: papers are made in the warehouse RTV flow and not streamed here yet; the document number is shown once executed.
      documents: (['RETURN_PROPOSAL', 'CHALLAN', 'EWAY_BILL'] as const).map((kind) => ({ kind, url: null })),
      version: d?.version ?? null,
    };
  }

  /** #182 submit (or change, while not yet decided) the decision on a lot. */
  async decide(vc: VendorCaller, lotKey: string, body: { choice: Choice; note?: string | null }) {
    const { l } = await this.lot(vc.vendorId, lotKey);
    await this.deps.runInTransaction(async (tx) => {
      const cur = await this.repo.lockDecisionByLot(tx, vc.vendorId, lotKey);
      if (cur !== null && cur.choice !== 'EXTEND' && !['SUBMITTED', 'REJECTED'].includes(cur.status)) throw conflict('BAD_STATUS', `FarmX has already ${cur.status === 'EXECUTED' ? 'carried out' : 'approved'} the decision on this lot`, { status: cur.status });
      const fields = { choice: body.choice, extendDays: null, note: body.note?.trim() ?? null, status: 'SUBMITTED', requestedBy: vc.userId, units: l.units };
      const saved =
        cur === null
          ? await this.repo.createDecision(tx, { ...fields, vendorId: vc.vendorId, lotKey, batchId: l.batchId, warehouseId: l.warehouseId, variantId: l.variantId })
          : await this.repo.updateDecision(tx, cur.id, { ...fields, decidedBy: null, decidedAt: null, reason: null });
      await this.deps.auditService.record(tx, vendorActor(vc), { action: 'liquidation.day180_submitted', targetType: 'liquidation', targetId: saved.id, before: cur === null ? null : { choice: cur.choice, status: cur.status }, after: { choice: body.choice, lotKey } });
    });
    return this.detail(vc.vendorId, lotKey);
  }

  // ── staff ──

  private view(d: Day180Row) {
    return {
      decisionId: d.id,
      vendorId: d.vendorId,
      lotId: d.lotKey,
      batchId: d.batchId,
      warehouseId: d.warehouseId,
      variantId: d.variantId,
      units: d.units,
      choice: d.choice,
      extendDays: d.extendDays,
      note: d.note,
      status: d.status,
      requestedAt: d.createdAt,
      decidedAt: d.decidedAt,
      reason: d.reason,
      documentNo: d.documentNo,
      executedAt: d.executedAt,
      version: d.version,
    };
  }

  async queue(q: Page & { status?: string; vendorId?: string }) {
    const page = toPage(await this.repo.decisionQueue(q), q.limit);
    return { ...page, items: page.items.map((d) => this.view(d)) };
  }

  async get(id: string) {
    return this.view(found(await this.repo.decision(id), 'Day-180 decision'));
  }

  /** SUBMITTED → APPROVED / REJECTED by hand. */
  async decideStaff(caller: Caller, id: string, approve: boolean, body: { reason?: string | null; expectedVersion: number }) {
    const reason = body.reason?.trim() ?? null;
    const done = await this.deps.runInTransaction(async (tx) => {
      const d = atVersion(await this.repo.lockDecision(tx, id), body.expectedVersion, 'Day-180 decision');
      if (d.status !== 'SUBMITTED') throw conflict('BAD_STATUS', `Not allowed while ${d.status}`, { status: d.status });
      if (approve && d.choice === 'EXTEND') throw conflict('NO_EXTENSION', 'Goods on sale or return may not stay longer than six months: reject it, the vendor then chooses return or destruction');
      if (d.requestedBy === caller.userId && !isSuperAdmin(caller)) throw samePerson('Not by the person who asked for it');
      const updated = await this.repo.updateDecision(tx, id, { status: approve ? 'APPROVED' : 'REJECTED', decidedBy: caller.userId, decidedAt: new Date(), reason });
      await this.deps.auditService.record(tx, actorOf(caller), { action: approve ? 'liquidation.day180_approved' : 'liquidation.day180_rejected', targetType: 'liquidation', targetId: id, before: { status: d.status }, after: { status: updated.status, choice: d.choice }, reason });
      await this.deps.liquidationService.notice(tx, d.vendorId, id, `d180:${id}:${approve ? 'A' : 'R'}:${String(d.version)}`, `Day-180 decision ${approve ? 'approved' : 'not approved'}`, approve ? `Your ${d.choice.toLowerCase()} decision for ${String(d.units)} units is approved.` : (reason ?? ''));
      return updated;
    });
    return this.view(done);
  }

  /** APPROVED RETURN / DESTROY → EXECUTED once the warehouse has done it (RTV / destruction certificate number). Not the approver. */
  async execute(caller: Caller, id: string, body: { documentNo: string; reason?: string | null; expectedVersion: number }) {
    const done = await this.deps.runInTransaction(async (tx) => {
      const d = atVersion(await this.repo.lockDecision(tx, id), body.expectedVersion, 'Day-180 decision');
      if (d.status !== 'APPROVED') throw conflict('BAD_STATUS', `Not allowed while ${d.status}`, { status: d.status });
      if (d.choice === 'EXTEND') throw conflict('NOTHING_TO_EXECUTE', 'An extension has nothing to carry out');
      if (d.decidedBy === caller.userId && !isSuperAdmin(caller)) throw samePerson('The approver cannot also record the execution');
      const updated = await this.repo.updateDecision(tx, id, { status: 'EXECUTED', documentNo: body.documentNo.trim(), executedBy: caller.userId, executedAt: new Date() });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'liquidation.day180_executed', targetType: 'liquidation', targetId: id, before: { status: d.status }, after: { status: 'EXECUTED', documentNo: updated.documentNo }, reason: body.reason ?? null });
      await this.deps.liquidationService.notice(tx, d.vendorId, id, `d180:${id}:X`, d.choice === 'RETURN' ? 'Day-180 return dispatched' : 'Day-180 destruction done', `Document ${body.documentNo.trim()} for ${String(d.units)} units.`);
      return updated;
    });
    return this.view(done);
  }
}
