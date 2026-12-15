import { NotFoundError, ValidationError } from '@farmx/common/errors';
import { type Tx, toPage } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { emitVendorEvent } from '../../adapters/events.js';
import { UpstreamRefusal } from '../../adapters/internal-http.js';
import type { Caller, VendorCaller } from '../../middleware/guards.js';
import { type ActorRef, actorOf, atVersion, conflict, found } from '../../shared/helpers.js';

import type { CorrectionQuery, CorrectionRow } from './catalogue.repository.js';
import { type ItemState, REASON_CODES, type ReasonCode, fieldState, hashOf, itemState, packOf } from './catalogue.rules.js';

/** product-service `/internal/products/vendor-supply/:vendorId/items` row. */
interface ProductItemRow {
  variantId: string;
  productId: string;
  name: string;
  variantName: string;
  packSize: string;
  packUnit: string | null;
  unitsPerPack: number;
  categoryId: string;
  brandName: string;
  rev: string;
  changedAt: string;
  status: string;
}
/** product-service item detail. */
interface ProductItem {
  variantId: string;
  productId: string;
  name: string;
  pack: string;
  categoryId: string;
  brandName: string;
  status: string;
  rev: string;
  changedAt: string;
  fields: { key: string; label: string; value: string | null }[];
  priceTiers: { label: string; minQty: number; price: string }[];
  preview: { title: string; subtitle: string; imageUrl: string | null; badges: string[]; highlights: string[]; priceText: string | null; status: string };
}
interface HistoryRow {
  id: string;
  at: string;
  action: string;
  what: string;
  changes: { field: string; before: string | null; after: string | null }[];
}

const SOURCE = 'FarmX catalogue team';
const vendorActor = (vc: VendorCaller): ActorRef => ({ userId: vc.userId, ip: vc.ip, requestId: vc.requestId });

const correctionView = (c: CorrectionRow) => ({
  correctionId: c.id,
  fieldKey: c.fieldKey,
  fieldLabel: c.fieldLabel,
  currentValue: c.currentValue,
  requested: c.requested,
  reasonCode: c.reasonCode,
  reason: (REASON_CODES as Record<string, string | undefined>)[c.reasonCode] ?? c.reasonCode,
  comment: c.note,
  hasEvidence: c.evidenceKey !== null,
  status: c.status,
  createdAt: c.createdAt,
  decidedAt: c.decidedAt,
  note: c.decisionNote,
});

/**
 * D-79 P5 catalogue check (#48–56). Product facts stay in product-service (internal reads, scoped to
 * the variants this vendor supplies); this service keeps what the vendor verified, the corrections it
 * asked for and staff decisions. An approved correction is applied by the catalogue team by hand.
 */
export class CatalogueService {
  constructor(private readonly deps: Pick<Cradle, 'catalogueRepository' | 'upstreams' | 'runInTransaction' | 'auditService' | 'tasksService' | 'mediaFiles' | 'vendorMaster' | 'logger'>) {}

  private get repo() {
    return this.deps.catalogueRepository;
  }

  private async product<T>(path: string): Promise<T> {
    try {
      return await this.deps.upstreams.call<T>('product', 'GET', `/internal/products/vendor-supply/${path}`);
    } catch (err) {
      if (err instanceof UpstreamRefusal) throw err.toAppError();
      throw err;
    }
  }

  private item(vendorId: string, variantId: string) {
    return this.product<ProductItem>(`${vendorId}/items/${variantId}`);
  }

  private async categoryNames(): Promise<Map<string, string>> {
    try {
      return new Map((await this.deps.vendorMaster.categories()).map((c) => [c.code, c.label]));
    } catch (err) {
      this.deps.logger.warn({ err }, 'category names unavailable');
      return new Map();
    }
  }

  // ── vendor ──

  /** D-79 P10 vendor home badge: supplied packs waiting for the vendor's check (NEW or CHANGED). */
  async pendingChecks(vendorId: string): Promise<number> {
    const [items, checks, open] = await Promise.all([this.product<ProductItemRow[]>(`${vendorId}/items`), this.repo.checks(vendorId), this.repo.openCounts(vendorId)]);
    const byId = new Map(checks.map((c) => [c.variantId, c]));
    return items.filter((i) => ['NEW', 'CHANGED'].includes(itemState(i.rev, byId.get(i.variantId), open.get(i.variantId) ?? 0))).length;
  }

  /** D-79 P10 names of the packs this vendor supplies (demand, reports, search). */
  async suppliedItems(vendorId: string): Promise<{ variantId: string; name: string; pack: string; categoryId: string }[]> {
    const items = await this.product<ProductItemRow[]>(`${vendorId}/items`);
    return items.map((i) => ({ variantId: i.variantId, name: i.name, pack: packOf(i.packSize, i.packUnit, i.unitsPerPack), categoryId: i.categoryId }));
  }

  /** #48 items this vendor supplies, by state / category; name or brand search; cursor = item id. */
  async list(vendorId: string, q: { state?: ItemState; categoryId?: string; q?: string; cursor?: string; limit: number }) {
    const [items, checks, open, names] = await Promise.all([this.product<ProductItemRow[]>(`${vendorId}/items`), this.repo.checks(vendorId), this.repo.openCounts(vendorId), this.categoryNames()]);
    const byId = new Map(checks.map((c) => [c.variantId, c]));
    const needle = q.q?.trim().toLowerCase() ?? '';
    const rows = items
      .map((i) => {
        const openCorrections = open.get(i.variantId) ?? 0;
        return {
          id: i.variantId,
          itemId: i.variantId,
          productId: i.productId,
          name: i.name,
          pack: packOf(i.packSize, i.packUnit, i.unitsPerPack),
          brand: i.brandName,
          categoryId: i.categoryId,
          category: names.get(i.categoryId) ?? null,
          listing: i.status,
          state: itemState(i.rev, byId.get(i.variantId), openCorrections),
          changedAt: i.changedAt,
          openCorrections,
        };
      })
      .filter((r) => (q.state === undefined || r.state === q.state) && (q.categoryId === undefined || r.categoryId === q.categoryId) && (needle === '' || r.name.toLowerCase().includes(needle) || r.brand.toLowerCase().includes(needle)));
    const start = q.cursor === undefined ? 0 : rows.findIndex((r) => r.id === q.cursor) + 1;
    return toPage(rows.slice(start, start + q.limit + 1), q.limit);
  }

  /** #49 fields with what the vendor verified, and FarmX's published prices (read-only). */
  async get(vendorId: string, variantId: string) {
    const [i, check, names] = await Promise.all([this.item(vendorId, variantId), this.repo.check(vendorId, variantId), this.categoryNames()]);
    const open = (await this.repo.openCounts(vendorId)).get(variantId) ?? 0;
    const verified = (check?.fields ?? {}) as Record<string, string>;
    return {
      itemId: i.variantId,
      name: i.name,
      pack: i.pack,
      brand: i.brandName,
      categoryId: i.categoryId,
      category: names.get(i.categoryId) ?? null,
      listing: i.status,
      state: itemState(i.rev, check ?? undefined, open),
      changedAt: i.changedAt,
      openCorrections: open,
      verifiedAt: check?.verifiedRev === i.rev ? check.verifiedAt : null,
      fields: i.fields.map((f) => ({ ...f, source: SOURCE, state: fieldState(f.value, verified[f.key]) })),
      priceTiers: i.priceTiers,
    };
  }

  /** #50 what the storefront shows for this pack. */
  async preview(vendorId: string, variantId: string) {
    return (await this.item(vendorId, variantId)).preview;
  }

  /** #51 the value shown now is right. */
  async verifyField(vc: VendorCaller, variantId: string, fieldKey: string) {
    const i = await this.item(vc.vendorId, variantId);
    const field = i.fields.find((f) => f.key === fieldKey);
    if (field === undefined) throw new NotFoundError('Field');
    return this.deps.runInTransaction(async (tx) => {
      const check = await this.repo.lockCheck(tx, vc.vendorId, variantId);
      await this.repo.updateCheck(tx, vc.vendorId, variantId, { fields: { ...(check.fields as Record<string, string>), [fieldKey]: hashOf(field.value) } });
      await this.deps.auditService.record(tx, vendorActor(vc), { action: 'catalogue.field_verified', targetType: 'catalogue_item', targetId: variantId, after: { fieldKey, rev: i.rev } });
      return { ...field, source: SOURCE, state: 'VERIFIED' as const };
    });
  }

  /** #52 every field as shown now is right. Blocked while a correction is open (409 CORRECTION_OPEN). */
  async verifyItem(vc: VendorCaller, variantId: string) {
    const i = await this.item(vc.vendorId, variantId);
    await this.deps.runInTransaction(async (tx) => {
      await this.repo.lockCheck(tx, vc.vendorId, variantId);
      if ((await this.repo.openCount(tx, vc.vendorId, variantId)) > 0) throw conflict('CORRECTION_OPEN', 'A correction is still open: wait for FarmX to decide it');
      await this.repo.updateCheck(tx, vc.vendorId, variantId, {
        fields: Object.fromEntries(i.fields.map((f) => [f.key, hashOf(f.value)])),
        verifiedRev: i.rev,
        verifiedBy: vc.userId,
        verifiedAt: new Date(),
      });
      await this.deps.auditService.record(tx, vendorActor(vc), { action: 'catalogue.item_verified', targetType: 'catalogue_item', targetId: variantId, after: { rev: i.rev } });
    });
    return this.get(vc.vendorId, variantId);
  }

  /** #53 one open correction per field; optional evidence (receipt of a `vendor_document` upload). */
  async requestCorrection(vc: VendorCaller, variantId: string, body: { fieldKey: string; requested: string; reasonCode: ReasonCode; note?: string | null; receipt?: string | null }) {
    const i = await this.item(vc.vendorId, variantId);
    const field = i.fields.find((f) => f.key === body.fieldKey);
    if (field === undefined) throw new NotFoundError('Field');
    const requested = body.requested.trim();
    if (requested === (field.value ?? '')) throw new ValidationError([{ path: 'requested', message: 'is the same as the current value' }]);
    const evidence = body.receipt === undefined || body.receipt === null ? null : this.deps.mediaFiles.verify(body.receipt, vc.userId, 'receipt', 'vendor_document');
    return this.deps.runInTransaction(async (tx) => {
      await this.repo.lockCheck(tx, vc.vendorId, variantId);
      if ((await this.repo.openCount(tx, vc.vendorId, variantId, body.fieldKey)) > 0) throw conflict('CORRECTION_OPEN', 'This field already has an open correction');
      const c = await this.repo.createCorrection(tx, {
        vendorId: vc.vendorId,
        variantId,
        itemName: `${i.name} ${i.pack}`.slice(0, 250),
        fieldKey: field.key,
        fieldLabel: field.label,
        currentValue: field.value?.slice(0, 2000) ?? null,
        requested: requested.slice(0, 2000),
        reasonCode: body.reasonCode,
        note: body.note?.trim() ?? null,
        evidenceKey: evidence?.key ?? null,
        evidenceName: evidence?.fileName ?? null,
        requestedBy: vc.userId,
      });
      await this.deps.tasksService.open(tx, {
        kind: 'CATALOGUE_CORRECTION',
        vendorId: vc.vendorId,
        refId: c.id,
        dedupeKey: `correction:${c.id}`,
        title: `Correction: ${field.label} of ${c.itemName}`,
        payload: { correctionId: c.id, variantId, fieldKey: field.key },
        dueOn: null,
      });
      await this.deps.auditService.record(tx, vendorActor(vc), { action: 'catalogue.correction_requested', targetType: 'correction', targetId: c.id, after: { variantId, fieldKey: field.key, reasonCode: body.reasonCode } });
      return correctionView(c);
    });
  }

  /** #54 newest first (this vendor's only). */
  async corrections(vendorId: string, variantId: string) {
    return (await this.repo.corrections(vendorId, variantId)).map(correctionView);
  }

  private async history(vendorId: string, variantId: string) {
    const rows = await this.product<HistoryRow[]>(`${vendorId}/items/${variantId}/history`);
    return rows.map((r, i) => ({ ...r, version: rows.length - i }));
  }

  /** #55 newest 100 changes, numbered oldest = 1 (who = the FarmX catalogue team; staff names are not shown). */
  async versions(vendorId: string, variantId: string) {
    return (await this.history(vendorId, variantId)).map((h) => ({ version: h.version, by: SOURCE, what: h.what, source: SOURCE, at: h.at, fields: h.changes.length }));
  }

  /** #56 field-by-field change of one version. */
  async diff(vendorId: string, variantId: string, version: number) {
    const h = (await this.history(vendorId, variantId)).find((x) => x.version === version);
    if (h === undefined) throw new NotFoundError('Version');
    return { version: h.version, what: h.what, at: h.at, changes: h.changes };
  }

  // ── staff ──

  async adminCorrections(q: CorrectionQuery) {
    return toPage(await this.repo.adminCorrections(q), q.limit);
  }

  async adminCorrection(id: string) {
    return found(await this.repo.correction(id), 'Correction');
  }

  /** Evidence file, streamed (never a bare storage URL). */
  async evidence(id: string) {
    const c = found(await this.repo.correction(id), 'Correction');
    if (c.evidenceKey === null) throw new NotFoundError('Evidence');
    const f = await this.deps.mediaFiles.read(c.evidenceKey);
    return { ...f, fileName: c.evidenceName ?? 'evidence' };
  }

  /** APPROVED (the catalogue team edits the listing by hand) or REJECTED; the vendor is told either way. */
  async decide(caller: Caller, id: string, status: 'APPROVED' | 'REJECTED', body: { expectedVersion: number; reason: string }) {
    return this.deps.runInTransaction(async (tx) => {
      const c = atVersion(await this.repo.lockCorrection(tx, id), body.expectedVersion, 'Correction');
      if (c.status !== 'OPEN') throw conflict('BAD_STATUS', `Not allowed while ${c.status}`, { status: c.status });
      const updated = await this.repo.updateCorrection(tx, id, { status, decidedBy: caller.userId, decidedAt: new Date(), decisionNote: body.reason });
      await this.deps.tasksService.closeByKey(tx, `correction:${id}`, caller.userId, `${status}: ${body.reason}`);
      await this.deps.auditService.record(tx, actorOf(caller), { action: `catalogue.correction_${status.toLowerCase()}`, targetType: 'correction', targetId: id, before: { status: c.status }, after: { status }, reason: body.reason });
      await this.notice(tx, c, status, body.reason);
      return updated;
    });
  }

  /** Staff accept the current revision without the vendor's check (WAIVED until the item changes). */
  async waive(caller: Caller, vendorId: string, variantId: string, reason: string) {
    const i = await this.item(vendorId, variantId);
    return this.deps.runInTransaction(async (tx) => {
      await this.repo.lockCheck(tx, vendorId, variantId);
      const updated = await this.repo.updateCheck(tx, vendorId, variantId, { waivedRev: i.rev, waivedBy: caller.userId, waivedAt: new Date(), waiveReason: reason });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'catalogue.item_waived', targetType: 'catalogue_item', targetId: variantId, after: { vendorId, rev: i.rev }, reason });
      return updated;
    });
  }

  private notice(tx: Tx, c: CorrectionRow, status: string, reason: string) {
    const approved = status === 'APPROVED';
    return emitVendorEvent(
      tx,
      'vendor.notice.v1',
      {
        vendorId: c.vendorId,
        kind: 'correction_decided',
        permission: 'vendor_portal.manage',
        ref: c.id,
        key: `correction:${c.id}:${status}`,
        vars: {
          title: `${c.fieldLabel} of ${c.itemName}: correction ${approved ? 'approved' : 'not accepted'}`,
          body: (approved ? `The catalogue team updates the listing. ${reason}` : reason).slice(0, 500),
          link: `/catalogue?item=${c.variantId}`,
          high: 0,
        },
      },
      c.id,
    );
  }
}
