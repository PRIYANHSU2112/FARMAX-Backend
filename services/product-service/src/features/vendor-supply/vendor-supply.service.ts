import { ConflictError, NotFoundError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { EventEnvelope, VendorProfileUpdatedV1, WarehouseVendorSupplyChangedV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import type { Actor } from '../audit/index.js';

import { diffOf, itemFields, packOf, priceTiers, storefrontPreview, whatOf } from './vendor-supply.items.js';
import type { SuspensionRow, VariantSupplyFacts, VendorItemRow } from './vendor-supply.repository.js';
import { uncoveredCategory } from './vendor-supply.rules.js';

const istToday = (): string => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
export const LICENCE_UNCOVERED = 'LICENCE_UNCOVERED';
export const STAFF = 'STAFF';

/**
 * D-79 listing suspensions driven by vendor licence coverage (vendor.profile_updated.v1), vendor
 * supply (warehouse.vendor_supply_changed.v1) and stock (inventory.availability_changed.v1), plus
 * staff suspensions. Recomputing is state-based (whole facts each time), so redelivery and order
 * never matter. A staff suspension is never lifted by the licence rule.
 */
export class VendorSupplyService {
  constructor(private readonly deps: Pick<Cradle, 'vendorSupplyRepository' | 'runInTransaction' | 'auditService' | 'productsService'>) {}

  private get repo() {
    return this.deps.vendorSupplyRepository;
  }

  /** D-79 #48 (internal, for vendor-service): the live variants this vendor supplies, with revision. */
  async items(vendorId: string): Promise<VendorItemRow[]> {
    return this.repo.vendorItems(vendorId);
  }

  private async supplied(vendorId: string, variantId: string): Promise<string> {
    const productId = await this.repo.suppliedProduct(vendorId, variantId);
    if (productId === null) throw new NotFoundError('Item');
    return productId;
  }

  /** D-79 #49/#50 (internal): vendor-visible fields, published prices and storefront preview of one supplied pack. */
  async item(vendorId: string, variantId: string) {
    const p = await this.deps.productsService.detail(await this.supplied(vendorId, variantId));
    const v = p.variants.find((x) => x.id === variantId);
    if (v === undefined) throw new NotFoundError('Item');
    return {
      variantId,
      productId: p.id,
      name: p.name,
      pack: packOf(v.packSize, v.packUnit.label, v.unitsPerPack),
      categoryId: p.categoryId,
      brandName: p.brandName,
      status: p.status,
      rev: `${String(p.version)}.${String(v.version)}`,
      changedAt: p.updatedAt,
      fields: itemFields(p, v),
      priceTiers: priceTiers(v),
      preview: storefrontPreview(p, v),
    };
  }

  /** D-79 #55/#56 (internal): the newest 100 changes of the product and this pack, with vendor-visible diffs. */
  async history(vendorId: string, variantId: string) {
    const productId = await this.supplied(vendorId, variantId);
    const rows = await this.deps.auditService.changes(
      [
        { targetType: 'product', targetId: productId },
        { targetType: 'variant', targetId: variantId },
      ],
      100,
    );
    return rows.map((r) => ({ id: r.id, at: r.createdAt, action: r.action, what: whatOf(r.action), reason: r.reason, changes: diffOf(r.before, r.after) }));
  }

  /**
   * D-79 #109 per category, for one vendor: listings it supplies, how many no OTHER live supplier
   * covers (they go if this vendor's licence lapses and stock runs out), how many are licence-suspended now.
   */
  async dependents(vendorId: string, categoryIds: readonly string[], today: string = istToday()) {
    const rows = await this.repo.vendorVariants(vendorId, categoryIds);
    const facts = new Map<string, VariantSupplyFacts>();
    for (let i = 0; i < rows.length; i += 500)
      for (const f of await this.repo.readFacts(rows.slice(i, i + 500).map((r) => r.variantId))) facts.set(f.variantId, f);
    const out = new Map(categoryIds.map((c) => [c, { categoryId: c, listings: 0, atRisk: 0, suspended: 0 }]));
    for (const r of rows) {
      const o = out.get(r.categoryId);
      if (o === undefined) continue;
      o.listings += 1;
      if (r.hold === LICENCE_UNCOVERED) o.suspended += 1;
      const others = (facts.get(r.variantId)?.suppliers ?? []).filter((s) => s.vendorId !== vendorId && s.status !== 'INACTIVE');
      const coveredByOthers = others.some((s) => {
        if (!(r.categoryId in s.coverage)) return true;
        const until = s.coverage[r.categoryId];
        return until !== null && until !== undefined && until >= today;
      });
      if (!coveredByOthers) o.atRisk += 1;
    }
    return [...out.values()];
  }

  /** Re-evaluates the licence rule for these variants (batches of 200) in the caller's tx. */
  async recompute(tx: Tx, variantIds: readonly string[], today: string = istToday()): Promise<void> {
    for (let i = 0; i < variantIds.length; i += 200) {
      for (const f of await this.repo.facts(tx, variantIds.slice(i, i + 200))) {
        const cat = uncoveredCategory(f, today);
        const open = await this.repo.openOf(tx, f.variantId, LICENCE_UNCOVERED);
        const stale = open.filter((o) => o.sourceRef !== cat).map((o) => o.id);
        let changed = false;
        if (stale.length > 0) {
          await this.repo.close(tx, stale, null);
          changed = true;
        }
        if (cat !== null && !open.some((o) => o.sourceRef === cat)) {
          await this.repo.open(tx, { variantId: f.variantId, reason: LICENCE_UNCOVERED, sourceRef: cat, note: 'No licensed supplier and no stock' });
          changed = true;
        }
        if (changed) await this.repo.refreshHold(tx, f.variantId);
      }
    }
  }

  /** Inbox handlers (merged into product-service's consumer). */
  eventHandlers() {
    return {
      'vendor.profile_updated.v1': async (event: EventEnvelope, tx: Tx) => {
        const p = event.data as VendorProfileUpdatedV1;
        if (await this.repo.applyCoverage(tx, p.vendorId, p.version, p.status, p.coverage))
          await this.recompute(tx, await this.repo.variantsOfVendor(tx, p.vendorId));
      },
      'warehouse.vendor_supply_changed.v1': async (event: EventEnvelope, tx: Tx) => {
        const s = event.data as WarehouseVendorSupplyChangedV1;
        const touched = await this.repo.applySupply(tx, s.vendorId, s.version, s.variantIds);
        if (touched !== null) await this.recompute(tx, touched);
      },
    };
  }

  /** After a stock change of a vendor-supplied variant (called by the availability handler). */
  async onStock(tx: Tx, variantId: string): Promise<void> {
    if (await this.repo.hasSuppliers(tx, variantId)) await this.recompute(tx, [variantId]);
  }

  async list(q: { variantId?: string; reason?: string; open?: boolean; cursor?: string; limit: number }): Promise<SuspensionRow[]> {
    return this.repo.list(q);
  }

  /** Staff suspension of a listing (reason required, audited). */
  async suspend(actor: Actor, input: { variantId: string; ref: string; note: string }) {
    if ((await this.repo.variantExists(input.variantId)) === null) throw new NotFoundError('Variant');
    return this.deps.runInTransaction(async (tx) => {
      const row = await this.repo.open(tx, { variantId: input.variantId, reason: STAFF, sourceRef: input.ref, note: input.note, openedBy: actor.userId });
      if (row === null) throw new ConflictError('This listing already has an open staff suspension with this reference', { details: { reason: 'ALREADY_SUSPENDED' } });
      await this.repo.refreshHold(tx, input.variantId);
      await this.deps.auditService.record(tx, actor, { action: 'listing.suspended', targetType: 'variant', targetId: input.variantId, after: { ref: input.ref }, reason: input.note });
      return row;
    });
  }

  /** Lifts a STAFF suspension only (licence suspensions follow the licence rule). */
  async lift(actor: Actor, id: string, note: string) {
    return this.deps.runInTransaction(async (tx) => {
      const row = await this.repo.find(id, tx);
      if (row === null) throw new NotFoundError('Suspension');
      if (row.reason !== STAFF) throw new ConflictError('Licence suspensions lift when a covering licence is verified', { details: { reason: 'NOT_STAFF_SUSPENSION' } });
      if (row.closedAt !== null) return row;
      await this.repo.close(tx, [id], actor.userId);
      await this.repo.refreshHold(tx, row.variantId);
      await this.deps.auditService.record(tx, actor, { action: 'listing.lifted', targetType: 'variant', targetId: row.variantId, after: { suspensionId: id }, reason: note });
      return { ...row, closedAt: new Date(), closedBy: actor.userId };
    });
  }
}
