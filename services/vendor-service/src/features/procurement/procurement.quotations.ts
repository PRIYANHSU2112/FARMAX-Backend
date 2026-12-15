import { ValidationError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { fromDateColumn, istDay, toDateColumn } from '../../adapters/clock.js';
import { emitVendorEvent } from '../../adapters/events.js';
import { UpstreamRefusal } from '../../adapters/internal-http.js';
import type { Caller, VendorCaller } from '../../middleware/guards.js';
import { type ActorRef, actorOf, atVersion, conflict, found } from '../../shared/helpers.js';
import { coversCategory } from '../profiles/index.js';

import type { QuotationHead, QuotationQuery, QuotationRow } from './procurement.repository.js';
import { type LineEdit, QUOTE_DAYS, VENDOR_EDITABLE, applyEdits, isKept, plusDays, rateInForce, rupees, toPaise } from './procurement.rules.js';

/** product-service `GET /internal/products/variants?ids=` row (the fields used here). */
export interface VariantFacts {
  variantId: string;
  sku: string;
  productName: string;
  variantName: string;
  packSize: string;
  packUnit: string;
  categoryId: string;
  isActive: boolean;
  gstRate: string;
  temperatureClass: string;
}
export interface RateLine {
  rateId: string;
  agreementId: string;
  agreementNo: string;
  variantId: string | null;
  sku: string | null;
  item: string;
  pack: string | null;
  rate: string;
  unit: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  inForce: boolean;
  quotable: boolean;
}
interface NewLine {
  quantity: number;
  saleOrReturn?: boolean;
  ladder?: string | null;
}

const PERMISSION = 'vendor_portal.procurement';
const vendorActor = (vc: VendorCaller): ActorRef => ({ userId: vc.userId, ip: vc.ip, requestId: vc.requestId });
const packOf = (f: VariantFacts) => `${String(Number(f.packSize))} ${f.packUnit}`;
const ymd = (d: Date | null) => (d === null ? null : fromDateColumn(d));

const row = (q: QuotationHead) => ({
  quotationId: q.id,
  number: q.quotationNo,
  vendorId: q.vendorId,
  source: q.source,
  status: q.status,
  lineCount: q.lineCount,
  value: rupees(Number(q.valuePaise)),
  validUntil: fromDateColumn(q.validUntil),
  warehouseId: q.warehouseId,
  requiredBy: ymd(q.requiredBy),
  createdAt: q.createdAt,
  submittedAt: q.submittedAt,
  decidedAt: q.decidedAt,
  poId: q.poId,
  poRequestNo: q.poRequestNo,
  poPending: q.status === 'ACCEPTED' && q.poId === null,
  version: q.version,
});

/**
 * D-79 P6 quotations (#57–62) + the staff desk. Rates come only from the vendor's rate card (rates
 * of its ACTIVE agreements, locked); an accepted quotation becomes a warehouse PO draft
 * (PROCUREMENT request, sourceRef `vq:<id>`), which then goes through the warehouse maker-checker.
 */
export class QuotationsService {
  constructor(private readonly deps: Pick<Cradle, 'procurementRepository' | 'liquidationService' | 'agreementsService' | 'profilesService' | 'upstreams' | 'runInTransaction' | 'auditService' | 'logger'>) {}

  private get repo() {
    return this.deps.procurementRepository;
  }

  /** Ladder names a line may carry (liquidation: STANDARD + approved ladder changes). */
  private ladders(vendorId: string): Promise<string[]> {
    return this.deps.liquidationService.ladderNames(vendorId);
  }

  // ── shared with purchase orders ──

  /** Product facts of the given SKUs (product-service, 200 a call). */
  async facts(ids: readonly string[]): Promise<Map<string, VariantFacts>> {
    const unique = [...new Set(ids)];
    const out = new Map<string, VariantFacts>();
    try {
      for (let i = 0; i < unique.length; i += 200) {
        const qs = unique
          .slice(i, i + 200)
          .map((id) => `ids=${id}`)
          .join('&');
        for (const f of await this.deps.upstreams.call<VariantFacts[]>('product', 'GET', `/internal/products/variants?${qs}`)) out.set(f.variantId, f);
      }
    } catch (err) {
      if (err instanceof UpstreamRefusal) throw err.toAppError();
      throw err;
    }
    return out;
  }

  /**
   * New quotations, POs and dispatches need an ACTIVE vendor whose licences cover the SKUs'
   * categories today (decision 4; stock already received stays sellable).
   */
  async assertCovered(vendorId: string, variantIds: readonly string[], facts?: Map<string, VariantFacts>): Promise<void> {
    const p = await this.deps.profilesService.require(vendorId);
    if (p.status !== 'ACTIVE') throw conflict('VENDOR_NOT_ACTIVE', 'Your vendor account is not active; contact FarmX');
    const f = facts ?? (await this.facts(variantIds));
    const coverage = (p.coverage ?? {}) as Record<string, string | null>;
    const today = istDay();
    const bad = variantIds.filter((id) => {
      const v = f.get(id);
      return v !== undefined && !coversCategory(coverage, v.categoryId, today);
    });
    if (bad.length > 0) throw conflict('LICENCE_NOT_COVERED', 'Your licence does not cover these products today; renew it in the Licence centre', { variantIds: bad });
  }

  // ── rate card (#57) ──

  /** Every rate of the vendor's ACTIVE agreements; quotable = in force today and tied to an active SKU. */
  async rateCard(vendorId: string): Promise<RateLine[]> {
    const rates = await this.deps.agreementsService.activeRates(vendorId);
    const facts = await this.facts(rates.flatMap((r) => (r.variantId ? [r.variantId] : [])));
    const today = istDay();
    return rates
      .map((r) => {
        const f = r.variantId ? facts.get(r.variantId) : undefined;
        const inForce = rateInForce(r, today);
        return {
          rateId: `${r.agreementNo}/${r.rateId}`,
          agreementId: r.agreementId,
          agreementNo: r.agreementNo,
          variantId: r.variantId ?? null,
          sku: f?.sku ?? null,
          item: r.item,
          pack: f === undefined ? null : packOf(f),
          rate: r.rate,
          unit: r.unit,
          effectiveFrom: r.effectiveFrom,
          effectiveTo: r.effectiveTo,
          inForce,
          quotable: inForce && f?.isActive === true,
        };
      })
      .sort((a, b) => a.item.localeCompare(b.item) || a.effectiveFrom.localeCompare(b.effectiveFrom));
  }

  // ── views ──

  private async detail(q: QuotationRow) {
    const facts = await this.facts(q.lines.map((l) => l.variantId)).catch((err: unknown) => {
      this.deps.logger.warn({ err }, 'product facts unavailable for a quotation');
      return new Map<string, VariantFacts>();
    });
    return {
      ...row(q),
      note: q.decisionNote,
      vendorNote: q.note,
      ladders: await this.ladders(q.vendorId),
      lines: q.lines.map((l) => {
        const f = facts.get(l.variantId);
        return {
          lineId: String(l.lineNo),
          variantId: l.variantId,
          sku: f?.sku ?? null,
          item: l.item,
          pack: f === undefined ? null : packOf(f),
          unit: l.unit,
          suggestedQty: l.suggestedQty,
          quantity: l.quantity,
          saleOrReturn: l.saleOrReturn,
          ladder: l.ladder,
          rate: rupees(Number(l.ratePaise)),
          amount: rupees(isKept(l.state) ? l.quantity * Number(l.ratePaise) : 0),
          state: l.state,
        };
      }),
    };
  }

  private async own(vendorId: string, id: string): Promise<QuotationRow> {
    const q = await this.repo.quotation(id);
    if (q?.vendorId !== vendorId) return found<QuotationRow>(null, 'Quotation');
    return q;
  }

  /** D-79 P10 vendor search (#15): own POs by quotation / PO request number. */
  async searchPos(vendorId: string, q: string) {
    const rows = await this.repo.searchPos(vendorId, q);
    return rows.map((r) => ({ kind: 'PO' as const, id: r.poId ?? '', title: r.poRequestNo ?? r.quotationNo, subtitle: `Quotation ${r.quotationNo}` }));
  }

  async list(q: QuotationQuery) {
    const rows = await this.repo.quotations(q);
    const more = rows.length > q.limit;
    const items = (more ? rows.slice(0, q.limit) : rows).map(row);
    return { items, nextCursor: more ? (items.at(-1)?.quotationId ?? null) : null, limit: q.limit };
  }

  async get(vendorId: string, id: string) {
    return this.detail(await this.own(vendorId, id));
  }

  async adminGet(id: string) {
    return this.detail(found(await this.repo.quotation(id), 'Quotation'));
  }

  // ── vendor (#59–62 + withdraw) ──

  /**
   * #59 Without lines: one SUGGESTED line per quotable SKU of the rate card the licence covers (the
   * newest rate wins). With lines: those rates, ACCEPTED (409 LICENCE_NOT_COVERED for an uncovered SKU).
   */
  async create(
    vc: VendorCaller,
    body: { source?: 'MANUAL' | 'FORECAST'; warehouseId?: string | null; validUntil?: string; note?: string | null; lines?: (NewLine & { rateId: string })[] },
  ) {
    const [rates, ladders] = await Promise.all([this.rateCard(vc.vendorId), this.ladders(vc.vendorId)]);
    const card = rates.filter((r) => r.quotable);
    const today = istDay();
    const validUntil = body.validUntil ?? plusDays(today, QUOTE_DAYS);
    if (validUntil < today) throw new ValidationError([{ path: 'validUntil', message: 'must be today or later' }]);
    let picked: { r: RateLine; quantity: number; saleOrReturn: boolean; ladder: string | null; state: string }[];
    if (body.lines !== undefined && body.lines.length > 0) {
      const problems: { path: string; message: string }[] = [];
      picked = body.lines.flatMap((l, i) => {
        const r = card.find((x) => x.rateId === l.rateId);
        if (r === undefined) problems.push({ path: `lines.${String(i)}.rateId`, message: 'is not a rate you can quote today' });
        if ((l.ladder ?? null) !== null && !ladders.includes(l.ladder ?? '')) problems.push({ path: `lines.${String(i)}.ladder`, message: 'is not an agreed ladder' });
        return r === undefined ? [] : [{ r, quantity: l.quantity, saleOrReturn: l.saleOrReturn ?? false, ladder: l.ladder ?? null, state: 'ACCEPTED' }];
      });
      if (new Set(picked.map((p) => p.r.variantId)).size !== picked.length) problems.push({ path: 'lines', message: 'each product only once' });
      if (problems.length > 0) throw new ValidationError(problems);
      await this.assertCovered(vc.vendorId, picked.map((p) => p.r.variantId ?? ''));
    } else {
      const p = await this.deps.profilesService.require(vc.vendorId);
      if (p.status !== 'ACTIVE') throw conflict('VENDOR_NOT_ACTIVE', 'Your vendor account is not active; contact FarmX');
      const facts = await this.facts(card.map((r) => r.variantId ?? ''));
      const coverage = (p.coverage ?? {}) as Record<string, string | null>;
      const newest = new Map<string, RateLine>();
      for (const r of card) {
        const cur = newest.get(r.variantId ?? '');
        if (cur === undefined || r.effectiveFrom > cur.effectiveFrom) newest.set(r.variantId ?? '', r);
      }
      picked = [...newest.values()]
        .filter((r) => {
          const f = facts.get(r.variantId ?? '');
          return f !== undefined && coversCategory(coverage, f.categoryId, today);
        })
        .map((r) => ({ r, quantity: 0, saleOrReturn: false, ladder: null, state: 'SUGGESTED' }));
      if (picked.length === 0) throw conflict('NO_RATES', 'Your rate card has no rate you can quote today');
    }
    const kept = picked.filter((p) => isKept(p.state));
    const q = await this.deps.runInTransaction(async (tx) => {
      const created = await this.repo.createQuotation(tx, {
        quotationNo: await this.repo.nextNo(tx, 'VQT'),
        vendorId: vc.vendorId,
        source: body.source ?? 'MANUAL',
        warehouseId: body.warehouseId ?? null,
        validUntil: toDateColumn(validUntil),
        note: body.note?.trim() ?? null,
        lineCount: kept.length,
        valuePaise: BigInt(kept.reduce((s, p) => s + p.quantity * toPaise(p.r.rate), 0)),
        createdBy: vc.userId,
        lines: {
          create: picked.map((p, i) => ({
            lineNo: i + 1,
            variantId: p.r.variantId ?? '',
            agreementId: p.r.agreementId,
            rateId: p.r.rateId.split('/').at(-1) ?? p.r.rateId,
            item: p.r.item,
            unit: p.r.unit,
            ratePaise: BigInt(toPaise(p.r.rate)),
            quantity: p.quantity,
            saleOrReturn: p.saleOrReturn,
            ladder: p.ladder,
            state: p.state,
          })),
        },
      });
      await this.deps.auditService.record(tx, vendorActor(vc), { action: 'procurement.quotation_created', targetType: 'quotation', targetId: created.id, after: { lines: picked.length, source: body.source ?? 'MANUAL' } });
      return created;
    });
    return this.detail(q);
  }

  /** #61 Edit lines (accept / amend / remove) and the header, while DRAFT or RETURNED. */
  async update(vc: VendorCaller, id: string, body: { lines?: LineEdit[]; warehouseId?: string | null; validUntil?: string; note?: string | null; expectedVersion?: number }) {
    await this.own(vc.vendorId, id);
    const ladders = await this.ladders(vc.vendorId);
    if (body.validUntil !== undefined && body.validUntil < istDay()) throw new ValidationError([{ path: 'validUntil', message: 'must be today or later' }]);
    const q = await this.deps.runInTransaction(async (tx) => {
      const cur = found(await this.repo.lockQuotation(tx, id), 'Quotation');
      if (body.expectedVersion !== undefined) atVersion(cur, body.expectedVersion, 'Quotation');
      if (!VENDOR_EDITABLE.includes(cur.status)) throw conflict('BAD_STATUS', `Not allowed while ${cur.status}`, { status: cur.status });
      const { lines, problems } = applyEdits(cur.lines, body.lines ?? [], ladders);
      if (problems.length > 0) throw new ValidationError(problems.map(([path, message]) => ({ path, message })));
      await this.repo.updateLines(tx, id, lines);
      const kept = lines.filter((l) => isKept(l.state));
      const updated = await this.repo.updateQuotation(tx, id, {
        ...(body.warehouseId === undefined ? {} : { warehouseId: body.warehouseId }),
        ...(body.validUntil === undefined ? {} : { validUntil: toDateColumn(body.validUntil) }),
        ...(body.note === undefined ? {} : { note: body.note?.trim() ?? null }),
        lineCount: kept.length,
        valuePaise: BigInt(kept.reduce((s, l) => s + l.quantity * Number(l.ratePaise), 0)),
      });
      await this.deps.auditService.record(tx, vendorActor(vc), { action: 'procurement.quotation_edited', targetType: 'quotation', targetId: id, after: { edits: body.lines?.length ?? 0 } });
      return updated;
    });
    return this.detail(q);
  }

  /** #62 DRAFT / RETURNED → SUBMITTED: every line decided, rates still in force at the same price, licence covers. */
  async submit(vc: VendorCaller, id: string) {
    const q0 = await this.own(vc.vendorId, id);
    const kept0 = q0.lines.filter((l) => isKept(l.state));
    const [card] = await Promise.all([this.rateCard(vc.vendorId), this.assertCovered(vc.vendorId, kept0.map((l) => l.variantId))]);
    const q = await this.deps.runInTransaction(async (tx) => {
      const cur = found(await this.repo.lockQuotation(tx, id), 'Quotation');
      if (!VENDOR_EDITABLE.includes(cur.status)) throw conflict('BAD_STATUS', `Not allowed while ${cur.status}`, { status: cur.status });
      if (cur.lines.some((l) => l.state === 'SUGGESTED')) throw conflict('LINES_UNDECIDED', 'Accept, amend or remove every suggested line first');
      const kept = cur.lines.filter((l) => isKept(l.state));
      if (kept.length === 0) throw conflict('NO_LINES', 'Keep at least one line');
      if (fromDateColumn(cur.validUntil) < istDay()) throw conflict('QUOTATION_EXPIRED', 'The validity date has passed; set a new one');
      const changed = kept.filter((l) => {
        const r = card.find((x) => x.agreementId === l.agreementId && x.rateId.endsWith(`/${l.rateId}`));
        return r === undefined || !r.quotable || toPaise(r.rate) !== Number(l.ratePaise);
      });
      if (changed.length > 0) throw conflict('RATE_CHANGED', 'A rate changed or ended since this line was made; remove the line and add it again', { lineIds: changed.map((l) => String(l.lineNo)) });
      const updated = await this.repo.updateQuotation(tx, id, { status: 'SUBMITTED', submittedBy: vc.userId, submittedAt: new Date(), decisionNote: null });
      await this.deps.auditService.record(tx, vendorActor(vc), { action: 'procurement.quotation_submitted', targetType: 'quotation', targetId: id, after: { lines: kept.length } });
      return updated;
    });
    return this.detail(q);
  }

  /** The vendor takes a quotation back before FarmX decides (DRAFT / SUBMITTED / RETURNED → WITHDRAWN). */
  async withdraw(vc: VendorCaller, id: string, reason: string) {
    await this.own(vc.vendorId, id);
    const q = await this.deps.runInTransaction(async (tx) => {
      const cur = found(await this.repo.lockQuotation(tx, id), 'Quotation');
      if (!['DRAFT', 'SUBMITTED', 'RETURNED'].includes(cur.status)) throw conflict('BAD_STATUS', `Not allowed while ${cur.status}`, { status: cur.status });
      const updated = await this.repo.updateQuotation(tx, id, { status: 'WITHDRAWN', decisionNote: reason });
      await this.deps.auditService.record(tx, vendorActor(vc), { action: 'procurement.quotation_withdrawn', targetType: 'quotation', targetId: id, before: { status: cur.status }, reason });
      return updated;
    });
    return this.detail(q);
  }

  // ── staff desk ──

  /**
   * SUBMITTED → ACCEPTED, then the warehouse PO draft (delivery node + date set here). The accepting
   * user is the PO maker, so someone else submits / approves it. A warehouse refusal undoes the
   * accept; an unreachable warehouse leaves it ACCEPTED with the PO pending (the sweeper retries).
   */
  async accept(caller: Caller, id: string, body: { destWarehouseId: string; requiredBy: string; note?: string | null; expectedVersion: number }) {
    const q0 = found(await this.repo.quotation(id), 'Quotation');
    if (body.requiredBy < istDay()) throw new ValidationError([{ path: 'requiredBy', message: 'must be today or later' }]);
    await this.assertCovered(q0.vendorId, q0.lines.filter((l) => isKept(l.state)).map((l) => l.variantId));
    await this.deps.runInTransaction(async (tx) => {
      const cur = atVersion(await this.repo.lockQuotation(tx, id), body.expectedVersion, 'Quotation');
      if (cur.status !== 'SUBMITTED') throw conflict('BAD_STATUS', `Not allowed while ${cur.status}`, { status: cur.status });
      if (fromDateColumn(cur.validUntil) < istDay()) throw conflict('QUOTATION_EXPIRED', 'The quotation is past its validity date');
      await this.repo.updateQuotation(tx, id, {
        status: 'ACCEPTED',
        decidedBy: caller.userId,
        decidedAt: new Date(),
        decisionNote: body.note?.trim() ?? null,
        warehouseId: body.destWarehouseId,
        requiredBy: toDateColumn(body.requiredBy),
      });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'procurement.quotation_accepted', targetType: 'quotation', targetId: id, after: { destWarehouseId: body.destWarehouseId, requiredBy: body.requiredBy }, reason: body.note ?? null });
    });
    return this.makePo(id, caller.requestId, true);
  }

  /** The warehouse PO draft of an ACCEPTED quotation (idempotent on sourceRef; sweeper-safe). */
  async makePo(id: string, requestId: string | null, throwRefusal = false) {
    const q = found(await this.repo.quotation(id), 'Quotation');
    if (q.status !== 'ACCEPTED' || q.poId !== null || q.warehouseId === null || q.requiredBy === null) return this.detail(q);
    try {
      const po = await this.deps.upstreams.call<{ id: string; requestNo: string }>('warehouse', 'PUT', `/internal/wms/vendor-pos/by-source/vq:${q.id}`, {
        vendorId: q.vendorId,
        destWarehouseId: q.warehouseId,
        requiredBy: fromDateColumn(q.requiredBy),
        notes: `From vendor quotation ${q.quotationNo}`,
        createdBy: q.decidedBy,
        lines: q.lines.filter((l) => isKept(l.state)).map((l) => ({ variantId: l.variantId, requestedQty: l.quantity, unitPrice: Number(rupees(Number(l.ratePaise))) })),
      });
      const done = await this.deps.runInTransaction(async (tx) => {
        const cur = found(await this.repo.lockQuotation(tx, id), 'Quotation');
        if (cur.status !== 'ACCEPTED' || cur.poId !== null) return cur;
        const updated = await this.repo.updateQuotation(tx, id, { poId: po.id, poRequestNo: po.requestNo });
        await this.notice(tx, cur, 'ACCEPTED', `FarmX accepted it; PO draft ${po.requestNo} goes for approval.`);
        return updated;
      });
      return await this.detail(done);
    } catch (err) {
      if (!(err instanceof UpstreamRefusal)) {
        this.deps.logger.warn({ err, quotationId: id, requestId }, 'warehouse PO draft not made yet; the sweeper retries');
        return this.detail(found(await this.repo.quotation(id), 'Quotation'));
      }
      await this.deps.runInTransaction(async (tx) => {
        const cur = found(await this.repo.lockQuotation(tx, id), 'Quotation');
        if (cur.status !== 'ACCEPTED' || cur.poId !== null) return;
        await this.repo.updateQuotation(tx, id, { status: 'SUBMITTED', decidedBy: null, decidedAt: null, decisionNote: null });
        await this.deps.auditService.record(tx, { userId: null, ip: null, requestId }, { action: 'procurement.quotation_accept_refused', targetType: 'quotation', targetId: id, after: { error: err.message.slice(0, 300) } });
      });
      if (throwRefusal) throw err.toAppError();
      return this.detail(found(await this.repo.quotation(id), 'Quotation'));
    }
  }

  /** SUBMITTED → RETURNED (the vendor edits and submits again) or REJECTED; the vendor is told. */
  async decide(caller: Caller, id: string, status: 'RETURNED' | 'REJECTED', body: { reason: string; expectedVersion: number }) {
    const q = await this.deps.runInTransaction(async (tx) => {
      const cur = atVersion(await this.repo.lockQuotation(tx, id), body.expectedVersion, 'Quotation');
      if (cur.status !== 'SUBMITTED') throw conflict('BAD_STATUS', `Not allowed while ${cur.status}`, { status: cur.status });
      const updated = await this.repo.updateQuotation(tx, id, { status, decidedBy: caller.userId, decidedAt: new Date(), decisionNote: body.reason });
      await this.deps.auditService.record(tx, actorOf(caller), { action: `procurement.quotation_${status.toLowerCase()}`, targetType: 'quotation', targetId: id, before: { status: cur.status }, after: { status }, reason: body.reason });
      await this.notice(tx, cur, status, body.reason);
      return updated;
    });
    return this.detail(q);
  }

  // ── jobs ──

  /** Daily: open quotations past validUntil → EXPIRED. */
  async expire(today: string = istDay()): Promise<number> {
    let n = 0;
    for (const q of await this.repo.expiredIds(toDateColumn(today)))
      await this.deps.runInTransaction(async (tx) => {
        const cur = await this.repo.lockQuotation(tx, q.id);
        if (cur === null || !['DRAFT', 'SUBMITTED', 'RETURNED'].includes(cur.status) || fromDateColumn(cur.validUntil) >= today) return;
        await this.repo.updateQuotation(tx, q.id, { status: 'EXPIRED' });
        await this.deps.auditService.record(tx, { userId: null, ip: null, requestId: null }, { action: 'procurement.quotation_expired', targetType: 'quotation', targetId: q.id, before: { status: cur.status } });
        n += 1;
      });
    return n;
  }

  /** Sweeper: PO drafts the warehouse could not take at accept time. */
  async retryPos(): Promise<void> {
    for (const q of await this.repo.acceptedWithoutPo()) await this.makePo(q.id, null);
  }

  private notice(tx: Tx, q: QuotationHead, status: string, text: string) {
    const word = status === 'ACCEPTED' ? 'accepted' : status === 'RETURNED' ? 'returned to you' : 'not accepted';
    return emitVendorEvent(
      tx,
      'vendor.notice.v1',
      {
        vendorId: q.vendorId,
        kind: 'quotation_decided',
        permission: PERMISSION,
        ref: q.id,
        key: `quotation:${q.id}:${status}:${String(q.version)}`,
        vars: { title: `Quotation ${q.quotationNo} ${word}`, body: text.slice(0, 500), link: `/purchasing?quotation=${q.id}`, high: status === 'ACCEPTED' ? 0 : 1 },
      },
      q.id,
    );
  }
}
