import { isSuperAdmin } from '@farmx/common/auth';
import type { Tx } from '@farmx/database';
import type { EventEnvelope, WarehouseVendorChargeRaisedV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import type { DeductionRow, Page } from './settlement.repository.js';
import { actorOf, assertVendor, atVersion, conflict, found, inStatus, pageOf, plain, samePerson } from './settlement.shared.js';

export interface DeductionInput {
  vendorId: string;
  kind: 'WRITE_OFF' | 'STORAGE' | 'RTV_FREIGHT' | 'DEBIT_NOTE' | 'OTHER';
  amountPaise: number;
  reason: string;
  sourceNo?: string | null;
  warehouseId?: string | null;
}
export interface Decide {
  expectedVersion: number;
  note?: string | null;
}

/**
 * Deductions (money taken off the vendor's next run). Vendor charges from warehouse (vendor-borne
 * write-off, storage) arrive PENDING_APPROVAL; finance raises the rest by hand (RTV freight, debit
 * note, other) as DRAFT. APPROVED ones are applied once, by the next run (`status = 'APPROVED'` guard).
 * Approver ≠ maker. Reversal deductions come from approved reversals (runs).
 */
export class SettlementDeductions {
  constructor(private readonly deps: Pick<Cradle, 'settlementRepository' | 'runInTransaction' | 'auditService' | 'warehouseClient'>) {}

  private get repo() {
    return this.deps.settlementRepository;
  }

  eventHandlers(): EventHandlerMap {
    return {
      'warehouse.vendor_charge_raised.v1': async (event: EventEnvelope, tx: Tx) => {
        const d = event.data as WarehouseVendorChargeRaisedV1;
        const amount = BigInt(d.amountPaise);
        if (amount <= 0n || (await this.repo.deductionBySource(d.kind, d.sourceRef, tx)) !== null) return;
        await this.repo.insertDeduction(tx, {
          dedNo: await this.repo.nextNo(tx, 'DED'),
          vendorId: d.vendorId,
          kind: d.kind,
          sourceRef: d.sourceRef,
          sourceNo: d.sourceNo,
          warehouseId: d.warehouseId,
          amountPaise: amount,
          reason: `${d.kind === 'STORAGE' ? 'Storage past the return window' : 'Vendor-borne write-off'} ${d.sourceNo}: ${d.reasonCode}, ${String(d.qty)} units`.slice(0, 500),
        });
      },
    };
  }

  async list(q: Page & { vendorId?: string; status?: string; kind?: string; runId?: string }) {
    const rows = await this.repo.deductions({ vendorId: q.vendorId, kind: q.kind, runId: q.runId, status: q.status === undefined ? undefined : [q.status] }, q);
    return pageOf(rows, q.limit);
  }

  async get(id: string) {
    const d = found(await this.repo.deduction(id), 'Deduction');
    return { ...plain(d), history: await this.deps.auditService.history(id) };
  }

  async create(c: Caller, input: DeductionInput) {
    await assertVendor(this.deps.warehouseClient, input.vendorId);
    return this.deps.runInTransaction(async (tx) => {
      const row = await this.repo.createDeduction(tx, {
        dedNo: await this.repo.nextNo(tx, 'DED'),
        vendorId: input.vendorId,
        kind: input.kind,
        sourceRef: `manual:${uuidv7()}`,
        sourceNo: input.sourceNo ?? null,
        warehouseId: input.warehouseId ?? null,
        amountPaise: BigInt(input.amountPaise),
        reason: input.reason,
        status: 'DRAFT',
        makerId: c.userId,
      });
      await this.deps.auditService.record(tx, actorOf(c), { action: 'deduction.create', targetType: 'deduction', targetId: row.id, after: plain(row), reason: input.reason });
      return plain(row);
    });
  }

  submit(c: Caller, id: string, input: Decide) {
    return this.move(c, id, input, ['DRAFT'], 'deduction.submit', () => ({ status: 'PENDING_APPROVAL' }));
  }

  approve(c: Caller, id: string, input: Decide) {
    return this.move(c, id, input, ['PENDING_APPROVAL'], 'deduction.approve', (d) => {
      if (d.makerId === c.userId && !isSuperAdmin(c)) throw samePerson('Someone other than the maker must approve');
      return { status: 'APPROVED', decidedBy: c.userId, decidedAt: new Date(), decisionNote: input.note ?? null };
    });
  }

  reject(c: Caller, id: string, input: Decide) {
    return this.move(c, id, input, ['PENDING_APPROVAL'], 'deduction.reject', (d) => {
      if (d.makerId === c.userId && !isSuperAdmin(c)) throw samePerson('Withdraw your own deduction with cancel');
      return { status: 'REJECTED', decidedBy: c.userId, decidedAt: new Date(), decisionNote: input.note ?? null };
    });
  }

  /** Finance withdraws a hand-raised deduction before it is approved (event-raised ones are rejected). */
  cancel(c: Caller, id: string, input: Decide) {
    return this.move(c, id, input, ['DRAFT', 'PENDING_APPROVAL'], 'deduction.cancel', (d) => {
      if (d.makerId === null) throw conflict('EVENT_RAISED', 'A deduction raised by the warehouse is rejected, not cancelled');
      return { status: 'CANCELLED', decisionNote: input.note ?? null };
    });
  }

  private move(c: Caller, id: string, input: Decide, from: readonly string[], action: string, change: (d: DeductionRow) => object) {
    return this.deps.runInTransaction(async (tx) => {
      const d = inStatus(atVersion(await this.lockRow(tx, id), input.expectedVersion, 'Deduction'), from);
      const row = await this.repo.updateDeduction(tx, id, change(d));
      await this.deps.auditService.record(tx, actorOf(c), {
        action,
        targetType: 'deduction',
        targetId: id,
        before: { status: d.status },
        after: { status: row.status },
        reason: input.note ?? null,
      });
      return plain(row);
    });
  }

  private async lockRow(tx: Tx, id: string) {
    return (await this.repo.lock(tx, 'deduction', id)) ? this.repo.deduction(id, tx) : null;
  }
}
