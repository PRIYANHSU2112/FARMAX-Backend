import { isSuperAdmin } from '@farmx/common/auth';
import { ForbiddenError, NotFoundError, ValidationError } from '@farmx/common/errors';
import { type Tx, toPage } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { fromDateColumn, toDateColumn } from '../../adapters/clock.js';
import { emitVendorEvent } from '../../adapters/events.js';
import { UpstreamRefusal } from '../../adapters/internal-http.js';
import type { Caller, VendorCaller } from '../../middleware/guards.js';
import { type ActorRef, actorOf, atVersion, conflict, found, samePerson } from '../../shared/helpers.js';
import type { JsonInput, JsonValue, LadderChangeRow, ProgrammeRow } from './liquidation.repository.js';
import {
  GUARDRAILS,
  STACKING_CAP_PCT,
  type Tier,
  type Tool,
  daysBetween,
  isDeep,
  istEnd,
  istStart,
  istToday,
  ladderIssues,
  nextTierOn,
  plusDays,
  programmeState,
  recommendedTool,
  rupees,
  simulate,
  tierFor,
  toPaise,
  withGuardrails,
  yearEndPeriods,
} from './liquidation.rules.js';

/** One batch × node of the vendor as warehouse-service reports it (`/internal/wms/vendor-stock`). */
export interface WhBatch {
  batchId: string;
  warehouseId: string;
  node: string;
  variantId: string;
  categoryId: string | null;
  sku: string | null;
  item: string;
  pack: string | null;
  batch: string;
  units: number;
  available: number;
  held: number;
  expired: number;
  expiresOn: string | null;
  receivedAt: string;
  daysToExpiry: number | null;
  tier: string | null;
  weeklyOfftake: number;
  writeOffUnits: number;
  price: string;
}
export interface SimulateBody {
  tool: Tool;
  batchId?: string;
  discountPct?: number;
  buy?: number;
  free?: number;
  items?: { batchId?: string; sku?: string; qty: number }[];
  comboPrice?: number;
}
interface Page {
  cursor?: string;
  limit: number;
}
/** A batch × node offered in a programme; `pct` = its discount, `price` = list ₹ per unit. */
interface Line {
  batchId: string;
  warehouseId: string;
  variantId: string;
  sku: string | null;
  item: string;
  batch: string;
  units: number;
  price: string;
  pct: number;
}
/** One order-service promotion of a programme (variants sharing one discount). */
interface Group {
  ref: string;
  pct: number;
  variants: string[];
  listPaise: number;
}
type Usage = Map<string, { units: number; discount: string }>;

const PORTAL = 'vendor_portal.liquidation';
const MAX_DAYS = 60;
const MAX_TARGETS = 50;
const LIST_MAX = 5_000;
const keyOf = (b: { batchId: string; warehouseId: string }) => `${b.batchId}:${b.warehouseId}`;
const vendorActor = (vc: VendorCaller): ActorRef => ({ userId: vc.userId, ip: vc.ip, requestId: vc.requestId });
const tiersOf = (json: JsonValue | null): Tier[] | null => (Array.isArray(json) ? (json as unknown as Tier[]) : null);
const linesOf = (json: JsonValue): Line[] => (Array.isArray(json) ? (json as unknown as Line[]) : []);
const bare = (tiers: readonly Tier[]) => tiers.map(({ tier, daysToExpiry, discountPct }) => ({ tier, daysToExpiry, discountPct }));
const sameTiers = (a: readonly Tier[], b: readonly Tier[]) => JSON.stringify(bare(a)) === JSON.stringify(bare(b));
const approverOf = (role: string) => (role === 'CATEGORY_MANAGER' ? 'Category Manager' : 'FarmX liquidation desk');
/** District → order-service TERRITORY rule value (A–Z, 0–9, _). */
const territoryCode = (d: string) => d.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 40);
/** In-memory page of a computed list (offset cursor). */
const slicePage = <T>(rows: readonly T[], p: Page) => {
  const start = Math.max(0, Number(p.cursor ?? 0) || 0);
  return { items: rows.slice(start, start + p.limit), nextCursor: start + p.limit < rows.length ? String(start + p.limit) : null, limit: p.limit };
};

/** A warehouse batch as the liquidation screens show it. */
export function flaggedView(b: WhBatch, ladder: readonly Tier[], today: string) {
  const locked = b.expired > 0 || (b.daysToExpiry !== null && b.daysToExpiry < 0) ? 'EXPIRED' : b.available === 0 && b.held > 0 ? 'QUARANTINED' : null;
  const tier = tierFor(b.daysToExpiry, ladder);
  const daysSinceReceipt = Math.max(0, daysBetween(b.receivedAt, today));
  return {
    batchId: keyOf(b),
    batch: b.batch,
    sku: b.sku ?? '',
    item: b.item,
    pack: b.pack ?? '',
    category: b.categoryId ?? '',
    node: b.node,
    variantId: b.variantId,
    units: b.available,
    onHand: b.units,
    daysToExpiry: b.daysToExpiry ?? 0,
    daysSinceReceipt,
    offtakePerWeek: b.weeklyOfftake,
    tier,
    price: b.price,
    projectedWriteOff: rupees(toPaise(b.price) * b.writeOffUnits),
    recommendedTool: recommendedTool({ locked, tier, daysSinceReceipt, weeklyOfftake: b.weeklyOfftake }),
    locked,
    nextTierOn: nextTierOn(b.daysToExpiry, ladder, today),
  };
}
type Flagged = ReturnType<typeof flaggedView>;
/** A batch the liquidation list shows: in a tier, locked, at day 180 or heading for a write-off. */
const isFlagged = (v: Flagged) => v.tier > 0 || v.locked !== null || v.recommendedTool === 'DAY_180' || toPaise(v.projectedWriteOff) > 0;
const TIER_KEYS = ['safe', 'tier1', 'tier2', 'tier3'] as const;
interface Sim extends ReturnType<typeof simulate> {
  discountPct: number;
  separately: { farmerPrice: string; vendorReceipt: string } | null;
}
interface Econ {
  raw: WhBatch;
  view: Flagged;
  ladder: Tier[];
  pct: number;
  sim: Sim;
  fast?: WhBatch;
  slowQty?: number;
  fastQty?: number;
}

/**
 * The order-service promotions of a programme. Combo / buy-X-get-Y = one promotion; % tools = one
 * per distinct discount (a variant in two lines takes the smaller %). Refs: `liq:<id>`, `liq:<id>-<n>`.
 */
export function groupsOf(p: Pick<ProgrammeRow, 'id' | 'tool' | 'lines' | 'discountPct'>): Group[] {
  const lines = linesOf(p.lines);
  const programmePct = p.discountPct === null ? 0 : Number(p.discountPct);
  if (p.tool === 'COMBO' || p.tool === 'BXGY') return [{ ref: `liq:${p.id}`, pct: programmePct, variants: [...new Set(lines.map((l) => l.variantId))], listPaise: 0 }];
  const byVariant = new Map<string, { pct: number; list: number }>();
  for (const l of lines) {
    const cur = byVariant.get(l.variantId);
    byVariant.set(l.variantId, { pct: Math.min(cur?.pct ?? l.pct, l.pct), list: (cur?.list ?? 0) + toPaise(l.price) * l.units });
  }
  const byPct = new Map<number, { variants: string[]; list: number }>();
  for (const [variantId, x] of byVariant) {
    const g = byPct.get(x.pct) ?? { variants: [], list: 0 };
    g.variants.push(variantId);
    g.list += x.list;
    byPct.set(x.pct, g);
  }
  return [...byPct.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([pct, g], i) => ({ ref: i === 0 ? `liq:${p.id}` : `liq:${p.id}-${String(i)}`, pct, variants: g.variants, listPaise: g.list }));
}

/**
 * D-79 P8 liquidation (#164–179, #183). Batch facts come from warehouse-service on each read
 * (internal call, ≤ 5,000 rows); every vendor edit is a proposal FarmX staff approve by hand;
 * an approved programme becomes order-service promotions (`liq:<id>`).
 */
export class LiquidationService {
  constructor(
    private readonly deps: Pick<Cradle, 'liquidationRepository' | 'upstreams' | 'runInTransaction' | 'auditService' | 'settlementTerms' | 'vendorMaster' | 'logger'>,
  ) {}

  private get repo() {
    return this.deps.liquidationRepository;
  }

  // ── warehouse facts ──

  stock(vendorId: string, districts?: readonly string[]): Promise<WhBatch[]> {
    const q = districts === undefined || districts.length === 0 ? '' : `?districts=${encodeURIComponent(districts.join(','))}`;
    return this.deps.upstreams.call<WhBatch[]>('warehouse', 'GET', `/internal/wms/vendor-stock/${vendorId}/batches${q}`);
  }

  /** The ladder in force per category (saved, else the guardrail defaults). */
  private async ladderMap(vendorId: string): Promise<Map<string, Tier[]>> {
    return new Map((await this.repo.ladders(vendorId)).map((l) => [l.categoryId, withGuardrails(tiersOf(l.tiers))]));
  }

  private ladderFor(map: Map<string, Tier[]>, categoryId: string | null): Tier[] {
    return (categoryId === null ? undefined : map.get(categoryId)) ?? withGuardrails(null);
  }

  private async flaggedAll(vendorId: string): Promise<{ raw: WhBatch; view: Flagged }[]> {
    const [rows, ladders] = await Promise.all([this.stock(vendorId), this.ladderMap(vendorId)]);
    const today = istToday();
    return rows
      .map((raw) => ({ raw, view: flaggedView(raw, this.ladderFor(ladders, raw.categoryId), today) }))
      .filter(({ view }) => isFlagged(view));
  }

  /**
   * D-79 P10 vendor home (#36) from one warehouse read: riskiest flagged batches, expiry value per
   * tier (expired stock left out), projected write-off and stock by node (on hand × price).
   */
  async home(vendorId: string) {
    const [rows, ladders] = await Promise.all([this.stock(vendorId), this.ladderMap(vendorId)]);
    const today = istToday();
    const views = rows.map((raw) => ({ raw, view: flaggedView(raw, this.ladderFor(ladders, raw.categoryId), today) }));
    const flagged = views.map((r) => r.view).filter(isFlagged).sort((a, b) => b.tier - a.tier || a.daysToExpiry - b.daysToExpiry);
    const tierPaise = [0, 0, 0, 0];
    const nodes = new Map<string, { nodeId: string; node: string; units: number; paise: number }>();
    for (const { raw, view } of views) {
      const t = Math.min(3, Math.max(0, view.tier));
      if (view.locked !== 'EXPIRED') tierPaise[t] = (tierPaise[t] ?? 0) + toPaise(raw.price) * raw.available;
      const n = nodes.get(raw.warehouseId) ?? { nodeId: raw.warehouseId, node: raw.node, units: 0, paise: 0 };
      n.units += raw.units;
      n.paise += toPaise(raw.price) * raw.units;
      nodes.set(raw.warehouseId, n);
    }
    return {
      flagged: flagged.slice(0, 5).map((v) => ({ batchId: v.batchId, sku: v.pack === '' ? v.item : `${v.item} ${v.pack}`, batch: v.batch, daysToExpiry: v.daysToExpiry, tool: v.recommendedTool })),
      flaggedCount: flagged.length,
      expiry: TIER_KEYS.map((tier, i) => ({ tier, value: rupees(tierPaise[i] ?? 0) })),
      projectedWriteOff: rupees(views.reduce((s, { view }) => s + toPaise(view.projectedWriteOff), 0)),
      // fill % and cold-chain flag per node are not in the vendor stock feed: null (Future).
      stockByNode: [...nodes.values()].map((n) => ({ nodeId: n.nodeId, node: n.node, units: n.units, value: rupees(n.paise), fillPercent: null, cold: null })),
    };
  }

  /** #164 flagged batches, riskiest first. `locked=NONE` = sellable only; `nextTierWithinDays` = moving tier soon. */
  async batches(vendorId: string, q: Page & { tool?: string; tier?: number; q?: string; locked?: 'NONE'; nextTierWithinDays?: number }) {
    const text = q.q?.toLowerCase();
    const today = istToday();
    const rows = (await this.flaggedAll(vendorId))
      .map((r) => r.view)
      .filter(
        (v) =>
          (q.tool === undefined || v.recommendedTool === q.tool) &&
          (q.tier === undefined || v.tier === q.tier) &&
          (q.locked === undefined || v.locked === null) &&
          (q.nextTierWithinDays === undefined || (v.nextTierOn !== null && daysBetween(today, v.nextTierOn) <= q.nextTierWithinDays)) &&
          (text === undefined || `${v.item} ${v.batch} ${v.sku}`.toLowerCase().includes(text)),
      )
      .sort((a, b) => b.tier - a.tier || a.daysToExpiry - b.daysToExpiry)
      .slice(0, LIST_MAX);
    return slicePage(rows, q);
  }

  private async batchOf(vendorId: string, key: string): Promise<{ raw: WhBatch; view: Flagged; ladder: Tier[] }> {
    const [rows, ladders] = await Promise.all([this.stock(vendorId), this.ladderMap(vendorId)]);
    const raw = rows.find((b) => keyOf(b) === key);
    if (raw === undefined) throw new NotFoundError('Batch');
    const ladder = this.ladderFor(ladders, raw.categoryId);
    return { raw, view: flaggedView(raw, ladder, istToday()), ladder };
  }

  // ── #165–166 ladders ──

  async ladder(vendorId: string) {
    const [saved, pending, stock, categories] = await Promise.all([
      this.repo.ladders(vendorId),
      this.repo.pendingChanges(vendorId),
      this.stock(vendorId).catch((err: unknown) => {
        this.deps.logger.warn({ err }, 'warehouse batches unavailable for the ladder view');
        return [] as WhBatch[];
      }),
      this.deps.vendorMaster.categories().catch(() => []),
    ]);
    const label = new Map(categories.map((c) => [c.code, c.label]));
    const ids = [...new Set([...saved.map((l) => l.categoryId), ...stock.flatMap((b) => (b.categoryId === null ? [] : [b.categoryId]))])];
    return ids.map((categoryId) => {
      const own = saved.find((l) => l.categoryId === categoryId);
      const p = pending.find((c) => c.categoryId === categoryId);
      return {
        category: categoryId,
        label: label.get(categoryId) ?? 'Category',
        tiers: withGuardrails(own === undefined ? null : tiersOf(own.tiers)),
        agreed: own !== undefined,
        pendingApproval: p !== undefined,
        pendingChange: p === undefined ? null : { changeId: p.id, changeNo: p.changeNo, deep: p.deep, tiers: withGuardrails(tiersOf(p.tiers)), requestedAt: p.createdAt },
      };
    });
  }

  /** #166 propose ladder edits (one change per category that differs); FarmX approves by hand. */
  async proposeLadder(vc: VendorCaller, body: { categories: { category: string; tiers: Tier[] }[]; note?: string | null }) {
    const problems = body.categories.flatMap((c, i) => ladderIssues(c.tiers).map((p) => ({ path: `categories.${String(i)}.${p.path}`, message: p.message })));
    if (problems.length > 0) throw new ValidationError(problems);
    const made: { category: string; changeNo: string; deep: boolean }[] = [];
    await this.deps.runInTransaction(async (tx) => {
      for (const c of body.categories) {
        await this.repo.lockCategory(tx, vc.vendorId, c.category);
        const cur = await this.repo.lockLadder(tx, vc.vendorId, c.category);
        const before = withGuardrails(cur === null ? null : tiersOf(cur.tiers));
        if (sameTiers(before, withGuardrails(c.tiers))) continue;
        await this.repo.withdrawPending(tx, vc.vendorId, c.category);
        const tiers = bare(withGuardrails(c.tiers));
        const change = await this.repo.createChange(tx, {
          changeNo: await this.repo.nextNo(tx, 'LDC'),
          vendorId: vc.vendorId,
          categoryId: c.category,
          tiers,
          before: cur === null ? undefined : (cur.tiers as JsonInput),
          deep: isDeep(before, tiers),
          note: body.note?.trim() ?? null,
          requestedBy: vc.userId,
        });
        await this.deps.auditService.record(tx, vendorActor(vc), { action: 'liquidation.ladder_proposed', targetType: 'liquidation', targetId: change.id, after: { categoryId: c.category, tiers, deep: change.deep } });
        made.push({ category: c.category, changeNo: change.changeNo, deep: change.deep });
      }
    });
    return { changes: made, ladder: await this.ladder(vc.vendorId) };
  }

  // ── #167–170 programmes ──

  private view(p: ProgrammeRow, usage: Usage | null, today = istToday()) {
    const lines = linesOf(p.lines);
    return {
      programmeId: p.id,
      programmeNo: p.programmeNo,
      name: p.name,
      tool: p.tool,
      state: programmeState(p.state, fromDateColumn(p.startOn), fromDateColumn(p.endOn), today),
      from: fromDateColumn(p.startOn),
      to: fromDateColumn(p.endOn),
      units: lines.reduce((n, l) => n + l.units, 0),
      unitsSold: this.soldOf(p, usage).units,
      soldStatus: usage === null ? 'NOT_AVAILABLE' : 'OK',
      discountPct: p.discountPct === null ? null : Number(p.discountPct),
      approver: approverOf(p.approverRole),
      version: p.version,
    };
  }

  private soldOf(p: ProgrammeRow, usage: Usage | null) {
    let units = 0;
    let discount = 0;
    let atList = 0;
    if (usage !== null && p.promotionId !== null)
      for (const g of groupsOf(p)) {
        const u = usage.get(g.ref);
        if (u === undefined) continue;
        units += u.units;
        discount += toPaise(u.discount);
        atList += g.pct > 0 ? Math.round((toPaise(u.discount) * 100) / g.pct) : 0;
      }
    return { units, discount, atList };
  }

  /** Redemptions of the programmes' promotions (order-service, ≤ 1,000 refs); null = not reachable. */
  private async usage(rows: readonly ProgrammeRow[]): Promise<Usage | null> {
    const refs = rows.filter((r) => r.promotionId !== null).flatMap((r) => groupsOf(r).map((g) => g.ref)).slice(0, 1_000);
    if (refs.length === 0) return new Map();
    const chunks = Array.from({ length: Math.ceil(refs.length / 100) }, (_, i) => refs.slice(i * 100, i * 100 + 100));
    try {
      const parts = await Promise.all(chunks.map((sourceRefs) => this.deps.upstreams.call<{ sourceRef: string; units: number; discount: string }[]>('order', 'POST', '/internal/promotions/usage', { sourceRefs })));
      return new Map(parts.flat().map((u) => [u.sourceRef, { units: u.units, discount: u.discount }]));
    } catch (err) {
      this.deps.logger.warn({ err }, 'promotion usage unavailable');
      return null;
    }
  }

  async programmes(vendorId: string, q: Page & { state?: string; tool?: string }) {
    // SCHEDULED / LIVE / ENDED are APPROVED rows told apart by date (a page can come back short).
    const stored = q.state === undefined ? undefined : ['SCHEDULED', 'LIVE'].includes(q.state) ? ['APPROVED'] : q.state === 'ENDED' ? ['APPROVED', 'ENDED'] : [q.state];
    const page = toPage(await this.repo.programmes({ ...q, vendorId, state: stored }), q.limit);
    const usage = await this.usage(page.items);
    const today = istToday();
    return { ...page, items: page.items.map((p) => this.view(p, usage, today)).filter((v) => q.state === undefined || v.state === q.state) };
  }

  async programme(vendorId: string | null, id: string) {
    const p = found(await this.repo.programme(id), 'Programme');
    if (vendorId !== null && p.vendorId !== vendorId) throw new NotFoundError('Programme');
    const usage = await this.usage([p]);
    return {
      ...this.view(p, usage),
      discountGiven: usage === null ? null : rupees(this.soldOf(p, usage).discount),
      batches: linesOf(p.lines).map((l) => ({ batchId: keyOf(l), batch: l.batch, item: l.item, units: l.units, discountPct: l.pct })),
      territories: p.territories,
      config: p.config,
      simulation: p.simulation,
      note: p.decisionReason ?? p.note,
      vendorId: p.vendorId,
      promotionId: p.promotionId,
      requestedAt: p.createdAt,
      decidedAt: p.decidedAt,
    };
  }

  /** Every promotion of the programme to one status (idempotent per promotion). */
  private async promotionStatus(p: ProgrammeRow, actorUserId: string, to: 'ACTIVE' | 'PAUSED' | 'ARCHIVED', reason: string) {
    try {
      for (const g of groupsOf(p)) await this.deps.upstreams.call('order', 'POST', `/internal/promotions/by-source/${g.ref}/status`, { actorUserId, to, reason });
    } catch (err) {
      if (err instanceof UpstreamRefusal) throw err.toAppError();
      throw err;
    }
  }

  /** #169 / #170 vendor pause (LIVE) and resume (PAUSED): the promotions follow first, then the row. */
  async pauseResume(vc: VendorCaller, id: string, to: 'PAUSED' | 'APPROVED') {
    const p = found(await this.repo.programme(id), 'Programme');
    if (p.vendorId !== vc.vendorId) throw new NotFoundError('Programme');
    const today = istToday();
    const shown = programmeState(p.state, fromDateColumn(p.startOn), fromDateColumn(p.endOn), today);
    if (to === 'PAUSED' && shown !== 'LIVE') throw conflict('BAD_STATUS', `Only a live programme can be paused (it is ${shown})`, { state: shown });
    if (to === 'APPROVED' && (p.state !== 'PAUSED' || fromDateColumn(p.endOn) < today)) throw conflict('BAD_STATUS', `Only a paused programme still in its dates can be resumed (it is ${shown})`, { state: shown });
    await this.promotionStatus(p, vc.userId, to === 'PAUSED' ? 'PAUSED' : 'ACTIVE', to === 'PAUSED' ? 'Paused by the vendor' : 'Resumed by the vendor');
    const done = await this.deps.runInTransaction(async (tx) => {
      const cur = found(await this.repo.lockProgramme(tx, id), 'Programme');
      if (cur.state === to || !['APPROVED', 'PAUSED'].includes(cur.state)) return cur;
      const updated = await this.repo.updateProgramme(tx, id, { state: to, pausedAt: to === 'PAUSED' ? new Date() : null });
      await this.deps.auditService.record(tx, vendorActor(vc), { action: to === 'PAUSED' ? 'liquidation.programme_paused' : 'liquidation.programme_resumed', targetType: 'liquidation', targetId: id, before: { state: cur.state }, after: { state: to } });
      return updated;
    });
    return this.view(done, null);
  }

  // ── #171 simulate ──

  /** Money per unit (per bundle) for a proposal; never stored. */
  async simulate(vendorId: string, body: SimulateBody): Promise<Sim> {
    return (await this.economics(vendorId, body)).sim;
  }

  private async economics(vendorId: string, body: SimulateBody): Promise<Econ> {
    if (body.tool === 'COMBO') {
      const items = body.items ?? [];
      const slow = items.find((i) => i.batchId !== undefined);
      const fastItem = items.find((i) => i.sku !== undefined);
      if (slow?.batchId === undefined || fastItem?.sku === undefined) throw new ValidationError([{ path: 'items', message: 'a combo needs one flagged batch and one fast-moving SKU' }]);
      const [{ raw, view, ladder }, rows] = await Promise.all([this.batchOf(vendorId, slow.batchId), this.stock(vendorId)]);
      const fast = rows.find((b) => b.sku === fastItem.sku && b.variantId !== raw.variantId);
      if (fast === undefined) throw new NotFoundError('SKU');
      const separate = toPaise(raw.price) * slow.qty + toPaise(fast.price) * fastItem.qty;
      const combo = toPaise(body.comboPrice ?? 0);
      if (combo <= 0 || combo >= separate) throw new ValidationError([{ path: 'comboPrice', message: `must be above 0 and below ₹${rupees(separate)} (the items bought separately)` }]);
      const pct = Math.round((1 - combo / separate) * 10_000) / 100;
      const sim = await this.money(vendorId, raw.variantId, separate, 1, pct, ladder, view.tier, true);
      return { raw, view, ladder, pct, sim, fast, slowQty: slow.qty, fastQty: fastItem.qty };
    }
    if (body.batchId === undefined) throw new ValidationError([{ path: 'batchId', message: 'is required' }]);
    const { raw, view, ladder } = await this.batchOf(vendorId, body.batchId);
    if (body.tool === 'BXGY') {
      const buy = body.buy ?? 0;
      const free = body.free ?? 0;
      if (buy < 1 || free < 1 || free > buy) throw new ValidationError([{ path: 'free', message: 'buy and free must be 1 or more, free no more than buy' }]);
      const pct = Math.round((free / (buy + free)) * 10_000) / 100;
      const sim = await this.money(vendorId, raw.variantId, toPaise(raw.price), buy + free, pct, ladder, view.tier, true);
      return { raw, view, ladder, pct, sim };
    }
    const pct = body.discountPct ?? 0;
    const sim = await this.money(vendorId, raw.variantId, toPaise(raw.price), 1, pct, ladder, view.tier, false);
    return { raw, view, ladder, pct, sim };
  }

  private async money(vendorId: string, variantId: string, listPaise: number, units: number, pct: number, ladder: Tier[], tier: number, bundle: boolean): Promise<Sim> {
    const rails = withGuardrails(ladder);
    const band = rails.find((t) => t.tier === Math.max(1, tier)) ?? rails[0];
    const floorPct = rails.find((t) => t.tier === 3)?.maxPct ?? 50;
    const term = await this.deps.settlementTerms.feeQuote(vendorId, variantId).catch(() => null);
    const base = simulate({ listPaise, units, discountPct: pct, band: { minPct: band?.minPct ?? 0, maxPct: band?.maxPct ?? 0 }, floorPct, term });
    const full = simulate({ listPaise, units, discountPct: 0, band: { minPct: 0, maxPct: 100 }, floorPct: 100, term });
    return { ...base, discountPct: pct, separately: bundle ? { farmerPrice: full.farmerPrice, vendorReceipt: full.vendorReceipt } : null };
  }

  // ── #172 / #174 / #175 / #177 / #179 create (always a proposal) ──

  private dates(from: string, to: string, expiry?: string | null) {
    const problems: { path: string; message: string }[] = [];
    if (from < istToday()) problems.push({ path: 'from', message: 'cannot be in the past' });
    if (to < from) problems.push({ path: 'to', message: 'must be on or after from' });
    if (daysBetween(from, to) > MAX_DAYS) problems.push({ path: 'to', message: `a programme runs at most ${String(MAX_DAYS)} days` });
    if (expiry !== undefined && expiry !== null && to > expiry) problems.push({ path: 'to', message: `must end by the batch expiry (${expiry})` });
    if (problems.length > 0) throw new ValidationError(problems);
  }

  /** Default window: from today for 30 days, never past the batch expiry. */
  private window(from: string | undefined, to: string | undefined, expiry: string | null) {
    const start = from ?? istToday();
    const end = to ?? (expiry !== null && expiry < plusDays(start, 30) ? expiry : plusDays(start, 30));
    this.dates(start, end, expiry);
    return { from: start, to: end };
  }

  private sellable(view: Flagged) {
    if (view.locked !== null) throw conflict('BATCH_LOCKED', view.locked === 'EXPIRED' ? 'Expired stock cannot be put on sale' : 'Stock on quality hold cannot be put on sale', { locked: view.locked });
    if (view.units <= 0) throw conflict('NO_STOCK', 'No sellable units left in this batch');
  }

  private lineOf(b: WhBatch, pct: number, units = b.available): Line {
    return { batchId: b.batchId, warehouseId: b.warehouseId, variantId: b.variantId, sku: b.sku, item: b.item, batch: b.batch, units, price: b.price, pct };
  }

  private async propose(vc: VendorCaller, p: { tool: Tool; name: string; from: string; to: string; discountPct: number | null; lines: Line[]; territories?: string[]; config?: object; simulation: object; deep: boolean; note?: string | null }) {
    const approverRole = p.deep || p.tool === 'COMBO' || p.tool === 'TERRITORY_EVENT' ? 'CATEGORY_MANAGER' : 'LIQUIDATION';
    const row = await this.deps.runInTransaction(async (tx) => {
      const created = await this.repo.createProgramme(tx, {
        programmeNo: await this.repo.nextNo(tx, 'LIQ'),
        vendorId: vc.vendorId,
        tool: p.tool,
        name: p.name.slice(0, 120),
        startOn: toDateColumn(p.from),
        endOn: toDateColumn(p.to),
        discountPct: p.discountPct,
        lines: p.lines as unknown as JsonInput,
        territories: p.territories ?? [],
        config: p.config ?? {},
        simulation: p.simulation,
        approverRole,
        note: p.note?.trim() ?? null,
        requestedBy: vc.userId,
      });
      await this.deps.auditService.record(tx, vendorActor(vc), { action: 'liquidation.programme_proposed', targetType: 'liquidation', targetId: created.id, after: { tool: p.tool, from: p.from, to: p.to, discountPct: p.discountPct, approverRole } });
      return created;
    });
    return { programmeId: row.id, programmeNo: row.programmeNo, state: row.state, approver: approverOf(approverRole) };
  }

  /** Beyond the Tier 2 ceiling the category manager decides. */
  private deep(pct: number) {
    return pct > (GUARDRAILS[1]?.maxPct ?? 30);
  }

  async flashSale(vc: VendorCaller, body: { batchId: string; discountPct: number; from: string; to: string; territory?: string; note?: string | null }) {
    const e = await this.economics(vc.vendorId, { tool: 'FLASH_SALE', batchId: body.batchId, discountPct: body.discountPct });
    this.sellable(e.view);
    this.dates(body.from, body.to, e.raw.expiresOn);
    if (e.sim.belowFloor) throw conflict('BELOW_FLOOR', 'The sale price is below the agreed floor', { floor: e.sim.floor });
    if (body.territory !== undefined) await this.districtsOf([body.territory]);
    return this.propose(vc, {
      tool: 'FLASH_SALE',
      name: `Flash sale ${String(body.discountPct)}% · ${e.raw.item}`,
      from: body.from,
      to: body.to,
      discountPct: body.discountPct,
      lines: [this.lineOf(e.raw, body.discountPct)],
      territories: body.territory === undefined ? [] : [body.territory],
      simulation: e.sim,
      deep: this.deep(body.discountPct),
      note: body.note,
    });
  }

  async combo(vc: VendorCaller, body: { suggestionId?: string; items: { batchId?: string; sku?: string; qty: number }[]; comboPrice: number; from?: string; to?: string; note?: string | null }) {
    const e = await this.economics(vc.vendorId, { tool: 'COMBO', items: body.items, comboPrice: body.comboPrice });
    this.sellable(e.view);
    if (e.fast === undefined) throw new NotFoundError('SKU');
    const w = this.window(body.from, body.to, e.raw.expiresOn);
    if (e.sim.belowFloor) throw conflict('BELOW_FLOOR', 'The combo price is below the agreed floor', { floor: e.sim.floor });
    return this.propose(vc, {
      tool: 'COMBO',
      name: `Combo · ${e.raw.item} + ${e.fast.item}`,
      ...w,
      discountPct: e.pct,
      lines: [this.lineOf(e.raw, e.pct)],
      config: { pairVariantId: e.fast.variantId, pairSku: e.fast.sku, pairItem: e.fast.item, slowQty: e.slowQty ?? 1, fastQty: e.fastQty ?? 1, comboPrice: body.comboPrice.toFixed(2), suggestionId: body.suggestionId ?? null },
      simulation: e.sim,
      deep: true,
      note: body.note,
    });
  }

  async bxgy(vc: VendorCaller, body: { batchId: string; buy: number; free: number; perFarmCap?: number | null; from?: string; to?: string; note?: string | null }) {
    const e = await this.economics(vc.vendorId, { tool: 'BXGY', batchId: body.batchId, buy: body.buy, free: body.free });
    this.sellable(e.view);
    const w = this.window(body.from, body.to, e.raw.expiresOn);
    if (e.sim.belowFloor) throw conflict('BELOW_FLOOR', 'The offer goes below the agreed floor', { floor: e.sim.floor });
    return this.propose(vc, {
      tool: 'BXGY',
      name: `Buy ${String(body.buy)} get ${String(body.free)} · ${e.raw.item}`,
      ...w,
      discountPct: e.pct,
      lines: [this.lineOf(e.raw, e.pct)],
      config: { buyQty: body.buy, getQty: body.free, perFarmCap: body.perFarmCap ?? null },
      simulation: e.sim,
      deep: this.deep(e.pct),
      note: body.note,
    });
  }

  /** #173 slow batch (Tier 1+, sellable) paired with the vendor's fastest-moving other SKU. */
  async comboSuggestions(vendorId: string) {
    const [flagged, rows] = await Promise.all([this.flaggedAll(vendorId), this.stock(vendorId)]);
    const fastest = new Map<string, WhBatch>();
    for (const b of rows) if (b.sku !== null && b.available > 0 && (fastest.get(b.sku)?.weeklyOfftake ?? -1) < b.weeklyOfftake) fastest.set(b.sku, b);
    const movers = [...fastest.values()].filter((b) => b.weeklyOfftake > 0).sort((a, b) => b.weeklyOfftake - a.weeklyOfftake);
    return flagged
      .filter((r) => r.view.locked === null && r.view.tier >= 1 && r.view.units > 0)
      .sort((a, b) => toPaise(b.view.projectedWriteOff) - toPaise(a.view.projectedWriteOff))
      .slice(0, 10)
      .flatMap(({ raw, view }) => {
        const fast = movers.find((m) => m.variantId !== raw.variantId && m.categoryId === raw.categoryId) ?? movers.find((m) => m.variantId !== raw.variantId);
        return fast === undefined
          ? []
          : [
              {
                suggestionId: `${view.batchId}~${fast.variantId}`,
                slow: { batchId: view.batchId, item: raw.item, pack: raw.pack ?? '', daysToExpiry: view.daysToExpiry, price: raw.price },
                fast: { sku: fast.sku ?? '', item: fast.item, pack: fast.pack ?? '', offtakePerWeek: fast.weeklyOfftake, price: fast.price },
              },
            ];
      });
  }

  /**
   * Territory codes (master #19 = farm territory codes, what order-service TERRITORY rules match) →
   * the district names warehouse service areas use. 422 on an unknown code.
   */
  private async districtsOf(codes: readonly string[]): Promise<string[]> {
    const tree = await this.deps.vendorMaster.territories();
    const byCode = new Map(tree.filter((t) => t.parent === null).map((t) => [t.code.toUpperCase(), t.district]));
    const unknown = codes.filter((c) => !byCode.has(c.trim().toUpperCase()));
    if (unknown.length > 0) throw new ValidationError([{ path: 'districts', message: `unknown territory: ${unknown.slice(0, 5).join(', ')}` }]);
    return [...new Set(codes.map((c) => byCode.get(c.trim().toUpperCase()) ?? ''))].filter((d) => d !== '');
  }

  /** Sellable flagged stock at the nodes serving the territories, each at its ladder %. */
  private async pool(vendorId: string, territories: readonly string[]) {
    const [rows, ladders] = await Promise.all([this.districtsOf(territories).then((d) => this.stock(vendorId, d)), this.ladderMap(vendorId)]);
    const today = istToday();
    return rows.flatMap((b) => {
      const ladder = this.ladderFor(ladders, b.categoryId);
      const v = flaggedView(b, ladder, today);
      if (v.locked !== null || v.units <= 0 || v.tier === 0) return [];
      return [{ b, v, pct: ladder.find((t) => t.tier === v.tier)?.discountPct ?? 0 }];
    });
  }

  private static preview(pool: Awaited<ReturnType<LiquidationService['pool']>>) {
    let total = 0;
    let funded = 0;
    const rows = pool.map(({ b, v, pct }) => {
      const list = toPaise(b.price) * v.units;
      const event = Math.round(list * (1 - pct / 100));
      total += event;
      funded += list - event;
      return { batchId: v.batchId, item: b.item, batch: b.batch, node: b.node, units: v.units, discountPct: pct, valueAtEventPrice: rupees(event) };
    });
    return { rows, totalValue: rupees(total), vendorFundedCost: rupees(funded) };
  }

  /** #176 pool preview: value at event price and what the vendor funds. */
  async poolPreview(vendorId: string, body: { districts: string[] }) {
    return LiquidationService.preview(await this.pool(vendorId, body.districts));
  }

  async territoryEvent(vc: VendorCaller, body: { districts: string[]; from: string; to: string; promoteP6?: boolean; note?: string | null }) {
    this.dates(body.from, body.to);
    const pool = await this.pool(vc.vendorId, body.districts);
    if (pool.length === 0) throw conflict('NO_STOCK', 'No flagged, sellable stock at the nodes serving these districts');
    if (new Set(pool.map((x) => x.b.variantId)).size > MAX_TARGETS) throw new ValidationError([{ path: 'districts', message: `more than ${String(MAX_TARGETS)} products would be on sale; pick fewer districts` }]);
    const preview = LiquidationService.preview(pool);
    return this.propose(vc, {
      tool: 'TERRITORY_EVENT',
      name: `Territory clearance · ${body.districts.slice(0, 3).join(', ')}${body.districts.length > 3 ? ' …' : ''}`,
      from: body.from,
      to: body.to,
      discountPct: Math.max(...pool.map((x) => x.pct)),
      lines: pool.map(({ b, v, pct }) => this.lineOf(b, pct, v.units)),
      territories: body.districts,
      config: { promoteToFieldReps: body.promoteP6 ?? false },
      simulation: { totalValue: preview.totalValue, vendorFundedCost: preview.vendorFundedCost },
      deep: true,
      note: body.note,
    });
  }

  /** #178 the next calendar and fiscal year-end windows, booked state and the stock to clear then. */
  async yearEndCalendar(vendorId: string) {
    const today = istToday();
    const [rows, programmes] = await Promise.all([this.stock(vendorId), this.repo.programmesSince(vendorId, toDateColumn(today))]);
    return yearEndPeriods(today).map((p) => {
      const mine = programmes.filter((x) => x.tool === 'YEAR_END' && (x.config as { periodId?: string } | null)?.periodId === p.periodId);
      const state = mine.some((x) => ['APPROVED', 'PAUSED', 'ENDED'].includes(x.state)) ? 'BOOKED' : mine.some((x) => x.state === 'PENDING_APPROVAL') ? 'PENDING' : 'OPEN';
      // Clearance candidates: sellable stock expiring within 90 days after the window closes.
      const risky = rows.filter((b) => b.available > 0 && b.expired === 0 && b.expiresOn !== null && b.expiresOn >= p.from && daysBetween(p.to, b.expiresOn) <= 90);
      const skus = new Map<string, { sku: string; item: string; pack: string; units: number; stackingCapPct: number }>();
      for (const b of risky) {
        const k = b.sku ?? b.variantId;
        const s = skus.get(k) ?? { sku: k, item: b.item, pack: b.pack ?? '', units: 0, stackingCapPct: STACKING_CAP_PCT };
        s.units += b.available;
        skus.set(k, s);
      }
      return { ...p, state, flaggedStockValue: rupees(risky.reduce((n, b) => n + toPaise(b.price) * b.available, 0)), skus: [...skus.values()] };
    });
  }

  async yearEndSale(vc: VendorCaller, body: { periodId: string; skus: { sku: string; discountPct: number }[]; note?: string | null }) {
    const period = (await this.yearEndCalendar(vc.vendorId)).find((p) => p.periodId === body.periodId);
    if (period === undefined) throw new NotFoundError('Year-end period');
    if (period.state !== 'OPEN') throw conflict('ALREADY_BOOKED', 'This year-end window is already booked or waiting for approval', { state: period.state });
    if (istToday() > period.planBy) throw conflict('PLAN_BY_PASSED', `Year-end sales must be booked by ${period.planBy}`, { planBy: period.planBy });
    const over = body.skus.filter((s) => s.discountPct > STACKING_CAP_PCT);
    if (over.length > 0) throw new ValidationError(over.map((s) => ({ path: 'skus', message: `${s.sku}: at most ${String(STACKING_CAP_PCT)}% (stacking cap)` })));
    if (new Set(body.skus.map((s) => s.discountPct)).size > 5) throw new ValidationError([{ path: 'skus', message: 'use at most 5 different discounts in one sale' }]);
    const candidates = new Set(period.skus.map((s) => s.sku));
    const rows = await this.stock(vc.vendorId);
    const lines = body.skus.flatMap((s) => {
      if (!candidates.has(s.sku)) throw new ValidationError([{ path: 'skus', message: `${s.sku} is not in this window's candidate stock` }]);
      return rows.filter((b) => (b.sku ?? b.variantId) === s.sku && b.available > 0 && b.expired === 0).map((b) => this.lineOf(b, s.discountPct));
    });
    if (new Set(lines.map((l) => l.variantId)).size > MAX_TARGETS) throw new ValidationError([{ path: 'skus', message: `at most ${String(MAX_TARGETS)} products in one sale` }]);
    const max = Math.max(...body.skus.map((s) => s.discountPct));
    return this.propose(vc, {
      tool: 'YEAR_END',
      name: `${period.label} sale`,
      from: period.from,
      to: period.to,
      discountPct: max,
      lines,
      config: { periodId: period.periodId, skus: body.skus },
      simulation: { skus: body.skus.length, maxPct: max },
      deep: this.deep(max),
      note: body.note,
    });
  }

  /** #183 cleared units / value per tool from approved programmes overlapping the range. */
  async report(vendorId: string, q: { from: string; to: string }) {
    const all = (await this.repo.programmesSince(vendorId, toDateColumn(q.from))).filter((p) => p.promotionId !== null && fromDateColumn(p.startOn) <= q.to);
    const usage = await this.usage(all);
    const byTool = new Map<string, number>();
    let units = 0;
    let value = 0;
    let discount = 0;
    for (const p of all) {
      const s = this.soldOf(p, usage);
      units += s.units;
      value += s.atList - s.discount;
      discount += s.discount;
      byTool.set(p.tool, (byTool.get(p.tool) ?? 0) + s.atList - s.discount);
    }
    return {
      from: q.from,
      to: q.to,
      unitsCleared: units,
      valueCleared: rupees(value),
      realisedDiscountPct: value + discount === 0 ? 0 : Math.round((discount / (value + discount)) * 1_000) / 10,
      writeOffAvoided: rupees(value + discount),
      fees: rupees(0),
      byTool: [...byTool.entries()].map(([tool, v]) => ({ tool, value: rupees(v) })),
      // Storage / destruction / freight fees are recovered as settlement deductions (Settlements screen).
      feeRows: [] as { type: string; amount: string }[],
      status: usage === null ? 'NOT_AVAILABLE' : 'OK',
    };
  }

  // ── staff: ladder changes ──

  private changeView(c: LadderChangeRow) {
    return {
      changeId: c.id,
      changeNo: c.changeNo,
      vendorId: c.vendorId,
      categoryId: c.categoryId,
      tiers: withGuardrails(tiersOf(c.tiers)),
      before: c.before === null ? null : withGuardrails(tiersOf(c.before)),
      deep: c.deep,
      approver: c.deep ? 'Category Manager' : 'Liquidation desk',
      status: c.status,
      note: c.note,
      requestedAt: c.createdAt,
      decidedAt: c.decidedAt,
      reason: c.reason,
      version: c.version,
    };
  }

  async changes(q: Page & { status?: string; vendorId?: string }) {
    const page = toPage(await this.repo.changes(q), q.limit);
    return { ...page, items: page.items.map((c) => this.changeView(c)) };
  }

  async change(id: string) {
    return this.changeView(found(await this.repo.change(id), 'Ladder change'));
  }

  /** Approve (apply to the ladder) or reject; a Tier 3 change needs liquidation.approve_deep. */
  async decideChange(caller: Caller, id: string, approve: boolean, body: { reason?: string | null; expectedVersion: number }) {
    const c0 = found(await this.repo.change(id), 'Ladder change');
    if (c0.deep && !(await caller.has('liquidation.approve_deep'))) throw new ForbiddenError('A Tier 3 change needs the category manager (liquidation.approve_deep)');
    const reason = body.reason?.trim() ?? null;
    const done = await this.deps.runInTransaction(async (tx) => {
      await this.repo.lockCategory(tx, c0.vendorId, c0.categoryId);
      const c = atVersion(await this.repo.lockChange(tx, id), body.expectedVersion, 'Ladder change');
      if (c.status !== 'PENDING') throw conflict('BAD_STATUS', `Not allowed while ${c.status}`, { status: c.status });
      if (c.requestedBy === caller.userId && !isSuperAdmin(caller)) throw samePerson('Not by the person who asked for it');
      if (approve) await this.repo.upsertLadder(tx, c.vendorId, c.categoryId, c.tiers as JsonInput, c.id);
      const updated = await this.repo.updateChange(tx, id, { status: approve ? 'APPROVED' : 'REJECTED', decidedBy: caller.userId, decidedAt: new Date(), reason });
      await this.deps.auditService.record(tx, actorOf(caller), { action: approve ? 'liquidation.ladder_approved' : 'liquidation.ladder_rejected', targetType: 'liquidation', targetId: id, before: { tiers: c.before }, after: { tiers: c.tiers, deep: c.deep }, reason });
      await this.notice(tx, c.vendorId, id, `ldc:${id}:${approve ? 'A' : 'R'}`, `Ladder change ${c.changeNo} ${approve ? 'approved' : 'not approved'}`, approve ? 'The new discount ladder is in force.' : (reason ?? ''));
      return updated;
    });
    return this.changeView(done);
  }

  // ── staff: programmes ──

  async queue(q: Page & { state?: string; vendorId?: string; tool?: string }) {
    const page = toPage(await this.repo.programmes({ ...q, state: q.state === undefined ? undefined : [q.state] }), q.limit);
    const today = istToday();
    return { ...page, items: page.items.map((p) => ({ ...this.view(p, null, today), vendorId: p.vendorId, requestedAt: p.createdAt })) };
  }

  /** The order-service promotion body of one group (auto-applied line offer). */
  private promotionBody(p: ProgrammeRow, g: Group) {
    const cfg = p.config as { pairVariantId?: string; slowQty?: number; fastQty?: number; comboPrice?: string; buyQty?: number; getQty?: number; perFarmCap?: number | null };
    const base = {
      title: p.name,
      subtitle: `Clearance · ${p.programmeNo}`,
      badgeText: 'Clearance',
      kind: 'LINE_OFFER',
      scope: 'VARIANT',
      startAt: istStart(fromDateColumn(p.startOn)).toISOString(),
      endAt: istEnd(fromDateColumn(p.endOn)).toISOString(),
      isAutoApply: true,
      isPublic: true,
      // The vendor clears its own stock at its own cost: it is paid less for these units (D-84).
      fundedByVendorId: p.vendorId,
      rules: [...new Set(p.territories.map(territoryCode))].filter((t) => t.length > 0).map((value) => ({ ruleType: 'TERRITORY', value })),
    };
    if (p.tool === 'COMBO')
      return {
        ...base,
        benefitType: 'BUNDLE_PAIR',
        bundlePrice: Number(cfg.comboPrice ?? 0),
        targets: [
          { targetType: 'VARIANT', targetId: g.variants[0], bundleQty: cfg.slowQty ?? 1 },
          { targetType: 'VARIANT', targetId: cfg.pairVariantId, bundleQty: cfg.fastQty ?? 1 },
        ],
      };
    const targets = g.variants.map((targetId) => ({ targetType: 'VARIANT', targetId }));
    if (p.tool === 'BXGY') return { ...base, benefitType: 'COMBO', comboBuyQty: cfg.buyQty ?? 1, comboGetQty: cfg.getQty ?? 1, comboGetPercent: 100, perFarmLimit: cfg.perFarmCap ?? null, targets };
    // shortcut: the promotion is not capped at the units offered (FEFO sells the flagged batch first); staff end it once the stock clears.
    return { ...base, benefitType: 'PERCENTAGE', percentage: g.pct, maxDiscountAmount: Math.max(1, Math.ceil((g.listPaise * g.pct) / 10_000)), targets };
  }

  /** Approve: the promotions are created + activated in order-service first (idempotent), then the row. */
  async approve(caller: Caller, id: string, body: { reason?: string | null; expectedVersion: number }) {
    const p0 = atVersion(await this.repo.programme(id), body.expectedVersion, 'Programme');
    if (p0.state !== 'PENDING_APPROVAL') throw conflict('BAD_STATUS', `Not allowed while ${p0.state}`, { state: p0.state });
    if (p0.requestedBy === caller.userId && !isSuperAdmin(caller)) throw samePerson('Not by the person who asked for it');
    if (p0.approverRole === 'CATEGORY_MANAGER' && !(await caller.has('liquidation.approve_deep'))) throw new ForbiddenError('This programme needs the category manager (liquidation.approve_deep)');
    if (fromDateColumn(p0.endOn) < istToday()) throw conflict('PROGRAMME_EXPIRED', 'The programme end date has passed; the vendor must propose it again');
    const groups = groupsOf(p0);
    const made: string[] = [];
    try {
      for (const g of groups) {
        const promo = await this.deps.upstreams.call<{ id: string }>('order', 'PUT', `/internal/promotions/by-source/${g.ref}`, { actorUserId: caller.userId, activate: true, promotion: this.promotionBody(p0, g) });
        made.push(promo.id);
      }
    } catch (err) {
      // Switch off what this call switched on, so a refused programme leaves no live offer behind.
      for (const g of groups.slice(0, made.length))
        await this.deps.upstreams.call('order', 'POST', `/internal/promotions/by-source/${g.ref}/status`, { actorUserId: caller.userId, to: 'ARCHIVED', reason: 'Approval did not complete' }).catch((e: unknown) => {
          this.deps.logger.error({ err: e, ref: g.ref }, 'could not archive a promotion after a failed approval');
        });
      if (err instanceof UpstreamRefusal) throw err.toAppError();
      throw err;
    }
    const done = await this.deps.runInTransaction(async (tx) => {
      const p = found(await this.repo.lockProgramme(tx, id), 'Programme');
      if (p.state !== 'PENDING_APPROVAL') return p;
      const updated = await this.repo.updateProgramme(tx, id, { state: 'APPROVED', decidedBy: caller.userId, decidedAt: new Date(), decisionReason: body.reason?.trim() ?? null, promotionId: made[0] ?? null });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'liquidation.programme_approved', targetType: 'liquidation', targetId: id, before: { state: p.state }, after: { state: 'APPROVED', promotionIds: made }, reason: body.reason ?? null });
      await this.notice(tx, p.vendorId, id, `liq:${id}:A`, `${p.programmeNo} approved`, `${p.name} runs ${fromDateColumn(p.startOn)} to ${fromDateColumn(p.endOn)}.`);
      return updated;
    });
    // shortcut: a crash between the promotions and this commit leaves them live while the row shows pending; approving again finds the same promotions (sourceRef) and completes.
    return this.programme(null, done.id);
  }

  async reject(caller: Caller, id: string, body: { reason: string; expectedVersion: number }) {
    const done = await this.deps.runInTransaction(async (tx) => {
      const p = atVersion(await this.repo.lockProgramme(tx, id), body.expectedVersion, 'Programme');
      if (p.state !== 'PENDING_APPROVAL') throw conflict('BAD_STATUS', `Not allowed while ${p.state}`, { state: p.state });
      const updated = await this.repo.updateProgramme(tx, id, { state: 'REJECTED', decidedBy: caller.userId, decidedAt: new Date(), decisionReason: body.reason.trim() });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'liquidation.programme_rejected', targetType: 'liquidation', targetId: id, before: { state: p.state }, after: { state: 'REJECTED' }, reason: body.reason });
      await this.notice(tx, p.vendorId, id, `liq:${id}:R`, `${p.programmeNo} not approved`, body.reason);
      return updated;
    });
    return this.programme(null, done.id);
  }

  /** Staff end an approved / paused programme early: its promotions are archived. */
  async end(caller: Caller, id: string, body: { reason: string; expectedVersion: number }) {
    const p0 = atVersion(await this.repo.programme(id), body.expectedVersion, 'Programme');
    if (!['APPROVED', 'PAUSED'].includes(p0.state)) throw conflict('BAD_STATUS', `Not allowed while ${p0.state}`, { state: p0.state });
    await this.promotionStatus(p0, caller.userId, 'ARCHIVED', body.reason);
    const done = await this.deps.runInTransaction(async (tx) => {
      const p = found(await this.repo.lockProgramme(tx, id), 'Programme');
      if (p.state === 'ENDED') return p;
      const updated = await this.repo.updateProgramme(tx, id, { state: 'ENDED', endedAt: new Date(), decisionReason: body.reason.trim() });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'liquidation.programme_ended', targetType: 'liquidation', targetId: id, before: { state: p.state }, after: { state: 'ENDED' }, reason: body.reason });
      await this.notice(tx, p.vendorId, id, `liq:${id}:E`, `${p.programmeNo} ended by FarmX`, body.reason);
      return updated;
    });
    return this.programme(null, done.id);
  }

  /** Ladder names a quotation line may carry: STANDARD (guardrail defaults) and each approved ladder change. */
  async ladderNames(vendorId: string): Promise<string[]> {
    const ids = (await this.repo.ladders(vendorId)).flatMap((l) => (l.changeId === null ? [] : [l.changeId]));
    return ['STANDARD', ...(await this.repo.changeNos(ids))];
  }

  /** Ladders of a vendor for warehouse-service expiry views (internal). */
  async laddersFor(vendorId: string) {
    const ladders = (await this.repo.ladders(vendorId)).map((l) => ({ categoryId: l.categoryId, tiers: bare(withGuardrails(tiersOf(l.tiers))) }));
    return { defaults: bare(withGuardrails(null)), ladders };
  }

  notice(tx: Tx, vendorId: string, ref: string, key: string, title: string, body: string) {
    return emitVendorEvent(tx, 'vendor.notice.v1', { vendorId, kind: 'liquidation', permission: PORTAL, ref, key: key.slice(0, 200), vars: { title: title.slice(0, 200), body: body.slice(0, 500), link: '/liquidation', high: 0 } }, ref);
  }
}
