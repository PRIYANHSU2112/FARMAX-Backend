import { ConflictError, NotFoundError, ValidationError } from '@farmx/common/errors';
import { type Tx, isUniqueViolation } from '@farmx/database';
import type { EventEnvelope, VendorProfileUpdatedV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';
import { emitWarehouseEvent } from '../../adapters/events.js';
import type { Caller } from '../../middleware/guards.js';
import { OWNER_LABEL } from './stock.rules.js';
import type { VendorInput, VendorVariantInput } from './stock.types.js';

const actorOf = (c: Caller) => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });

/** D-79: fields vendor-service owns once a profile snapshot was applied (profileVersion set). */
export const VENDOR_OWNED_FIELDS = ['name', 'gstin', 'phone', 'email', 'status'] as const;
const lockedOf = (v: { profileVersion: number | null }) =>
  v.profileVersion === null ? [] : [...VENDOR_OWNED_FIELDS];
const SYSTEM = { userId: null, ip: null, requestId: null };

/** Minimal vendor master (D-57a, until W22): supplier of a SKU and its ownership model. */
export class StockVendors {
  constructor(
    private readonly deps: Pick<
      Cradle,
      'stockRepository' | 'stockService' | 'runInTransaction' | 'auditService'
    >,
  ) {}

  async list(q: {
    q?: string;
    variantId?: string;
    status?: string;
    cursor?: string;
    limit: number;
  }) {
    const rows = await this.deps.stockRepository.vendors(q);
    const items = rows.slice(0, q.limit).map((v) => ({
      id: v.id,
      code: v.code,
      name: v.name,
      gstin: v.gstin,
      phone: v.phone,
      email: v.email,
      defaultOwnership: v.defaultOwnership,
      ownership: OWNER_LABEL[v.defaultOwnership],
      status: v.status,
      lockedFields: lockedOf(v),
      version: v.version,
    }));
    return {
      items,
      nextCursor: rows.length > q.limit ? (items.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  async get(id: string) {
    const v = await this.deps.stockRepository.vendor(id);
    if (v === null) throw new NotFoundError('Vendor');
    const skus = new Map(
      (await this.deps.stockRepository.variants(v.variants.map((x) => x.variantId))).map((x) => [
        x.variantId,
        x,
      ]),
    );
    return {
      ...v,
      lockedFields: lockedOf(v),
      ownership: OWNER_LABEL[v.defaultOwnership],
      variants: v.variants.map((x) => ({
        ...x,
        sku: skus.get(x.variantId)?.sku ?? null,
        productName: skus.get(x.variantId)?.name ?? null,
        ownership: OWNER_LABEL[x.ownershipModel],
      })),
    };
  }

  async create(caller: Caller, input: VendorInput) {
    return this.deps.runInTransaction(async (tx) => {
      const v = await this.deps.stockRepository
        .createVendor(tx, {
          code: input.code,
          name: input.name,
          gstin: input.gstin ?? null,
          phone: input.phone ?? null,
          email: input.email ?? null,
          defaultOwnership: input.defaultOwnership ?? 'FARMX',
          status: input.status ?? 'ACTIVE',
          createdByUserId: caller.userId,
          updatedByUserId: caller.userId,
        })
        .catch((err: unknown) => {
          if (isUniqueViolation(err))
            throw new ConflictError(`Vendor code ${input.code} already exists`, {
              details: { reason: 'DUPLICATE_CODE' },
            });
          throw err;
        });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'vendor.created',
        targetType: 'vendor',
        targetId: v.id,
        after: input,
      });
      return v;
    });
  }

  async update(
    caller: Caller,
    id: string,
    input: Partial<VendorInput> & { expectedVersion: number },
  ) {
    const { expectedVersion, ...data } = input;
    await this.deps.runInTransaction(async (tx) => {
      const before = await this.deps.stockRepository.vendor(id, tx);
      if (before === null) throw new NotFoundError('Vendor');
      const owned = VENDOR_OWNED_FIELDS.filter(
        (f) => data[f] !== undefined && before.profileVersion !== null,
      );
      if (owned.length > 0)
        throw new ConflictError('These fields are managed in the vendor profile', {
          details: { reason: 'OWNED_BY_VENDOR_SERVICE', fields: owned },
        });
      const okWrite = await this.deps.stockRepository.updateVendor(tx, id, expectedVersion, {
        ...data,
        updatedByUserId: caller.userId,
      });
      if (!okWrite)
        throw new ConflictError('The vendor changed; reload and retry', {
          details: { reason: 'VERSION_CONFLICT' },
        });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'vendor.updated',
        targetType: 'vendor',
        targetId: id,
        before: {
          name: before.name,
          status: before.status,
          defaultOwnership: before.defaultOwnership,
        },
        after: data,
      });
    });
    return this.get(id);
  }

  async setVariants(caller: Caller, id: string, rows: VendorVariantInput[]) {
    const known = await this.deps.stockService.ensureVariants(rows.map((r) => r.variantId));
    const bad = rows.flatMap((r, i) =>
      known.some((k) => k.variantId === r.variantId)
        ? []
        : [{ path: `body.${i}.variantId`, message: 'unknown SKU' }],
    );
    if (bad.length > 0) throw new ValidationError(bad);
    await this.deps.runInTransaction(async (tx) => {
      if ((await this.deps.stockRepository.vendor(id, tx)) === null)
        throw new NotFoundError('Vendor');
      await this.deps.stockRepository.replaceVendorVariants(
        tx,
        id,
        rows.map((r) => ({
          variantId: r.variantId,
          ownershipModel: r.ownershipModel,
          leadTimeDays: r.leadTimeDays ?? 7,
          moq: r.moq ?? 1,
          isPreferred: r.isPreferred ?? false,
          requiresUnitQr: r.requiresUnitQr ?? false,
        })),
      );
      await this.emitSupply(tx, id);
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'vendor.variants_set',
        targetType: 'vendor',
        targetId: id,
        after: { rows },
      });
    });
    return this.get(id);
  }

  // ── D-79: vendor-service owns the vendor's identity ──

  /** Sends the vendor's full SKU list (product-service supply projection), in the caller's tx. */
  async emitSupply(tx: Tx, vendorId: string): Promise<void> {
    const snap = await this.deps.stockRepository.supplySnapshot(tx, vendorId);
    if (snap === null) return;
    await emitWarehouseEvent(
      tx,
      'warehouse.vendor_supply_changed.v1',
      { vendorId, ...snap },
      `vendor-supply:${vendorId}:${String(snap.version)}`,
    );
  }

  /** Approval / link saga step 1: create the vendor for this source key, or return (and reactivate) it. */
  async upsertBySource(
    sourceKey: string,
    input: {
      name: string;
      gstin: string | null;
      phone: string | null;
      email: string | null;
      actorUserId: string | null;
    },
  ) {
    const run = () =>
      this.deps.runInTransaction(async (tx) => {
        const existing = await this.deps.stockRepository.vendorBySource(sourceKey, tx);
        if (existing !== null) {
          if (existing.status !== 'ACTIVE') {
            await this.deps.stockRepository.updateVendor(tx, existing.id, existing.version, {
              status: 'ACTIVE',
              updatedByUserId: input.actorUserId,
            });
            await this.deps.auditService.record(
              tx,
              { ...SYSTEM, userId: input.actorUserId },
              {
                action: 'vendor.reactivated',
                targetType: 'vendor',
                targetId: existing.id,
                after: { sourceKey },
              },
            );
          }
          return { vendorId: existing.id, code: existing.code, created: false };
        }
        const v = await this.deps.stockRepository.createVendor(tx, {
          code: `V${Date.now().toString(36).toUpperCase()}${Math.floor(Math.random() * 1296)
            .toString(36)
            .toUpperCase()
            .padStart(2, '0')}`,
          name: input.name,
          gstin: input.gstin,
          phone: input.phone,
          email: input.email,
          defaultOwnership: 'SOR',
          status: 'ACTIVE',
          sourceKey,
          createdByUserId: input.actorUserId,
          updatedByUserId: input.actorUserId,
        });
        await this.deps.auditService.record(
          tx,
          { ...SYSTEM, userId: input.actorUserId },
          {
            action: 'vendor.created',
            targetType: 'vendor',
            targetId: v.id,
            after: { sourceKey, name: input.name },
          },
        );
        return { vendorId: v.id, code: v.code, created: true };
      });
    try {
      return await run();
    } catch (err) {
      // Same key twice at once (or a code clash): the second attempt reads the winner / takes a new code.
      if (isUniqueViolation(err) || (err instanceof Error && isUniqueViolation(err.cause)))
        return run();
      throw err;
    }
  }

  /** Saga roll back: deactivates the vendor ONLY when this source key created it (never deleted). */
  async deactivateBySource(id: string, sourceKey: string, actorUserId: string | null) {
    return this.deps.runInTransaction(async (tx) => {
      const v = await this.deps.stockRepository.vendor(id, tx);
      if (v === null || v.sourceKey !== sourceKey || v.status === 'INACTIVE')
        return { deactivated: false };
      await this.deps.stockRepository.updateVendor(tx, id, v.version, {
        status: 'INACTIVE',
        updatedByUserId: actorUserId,
      });
      await this.deps.auditService.record(
        tx,
        { ...SYSTEM, userId: actorUserId },
        {
          action: 'vendor.deactivated',
          targetType: 'vendor',
          targetId: id,
          after: { sourceKey, reason: 'saga roll back' },
        },
      );
      return { deactivated: true };
    });
  }

  /** Backfill page (every vendor, keyset on id). */
  async page(cursor: string | undefined, limit: number) {
    const rows = await this.deps.stockRepository.vendorsPage(cursor, limit);
    const items = rows.slice(0, limit);
    return { items, nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null, limit };
  }

  /** Re-sends supply snapshots (product-service projection backfill). */
  async resendSupply(vendorIds: readonly string[]): Promise<{ sent: number }> {
    let sent = 0;
    for (const id of vendorIds)
      await this.deps.runInTransaction(async (tx) => {
        await this.emitSupply(tx, id);
        sent += 1;
      });
    return { sent };
  }

  /** Inbox: vendor.profile_updated.v1 → name / GSTIN / phone / email / status (newest wins). */
  handlers() {
    return {
      'vendor.profile_updated.v1': async (event: EventEnvelope, tx: Tx) => {
        const p = event.data as VendorProfileUpdatedV1;
        await this.deps.stockRepository.applyVendorProfile(tx, p.vendorId, p.version, {
          name: p.tradeName,
          gstin: p.gstin,
          phone: p.phone,
          email: p.email,
          // A suspended vendor's stock stays sellable (D-79): only INACTIVE stops the warehouse.
          status: p.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
        });
      },
    };
  }
}
