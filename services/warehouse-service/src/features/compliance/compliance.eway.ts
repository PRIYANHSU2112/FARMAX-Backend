import { ConflictError, NotFoundError, ValidationError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import { type Paging, decodeCursor, toPageResult } from '../../middleware/paging.js';
import type { EwayRow } from './compliance.repository.js';

export type EwaySubject = 'SHIPMENT' | 'TRANSFER' | 'RTV';

const conflict = (reason: string, message: string) => new ConflictError(message, { details: { reason } });

/** Keyset cursor [createdAt ISO, id] → repository bound. */
export const afterOf = (c: unknown[] | null) =>
  c === null ? null : { at: new Date(String(c[0])), id: String(c[1]) };

/** Shown state: EXPIRED / EXPIRING (≤ 24 h) are read from validUntil, never stored. */
export const ewayState = (r: Pick<EwayRow, 'status' | 'validUntil'>, now = new Date()) =>
  r.status === 'CANCELLED'
    ? 'CANCELLED'
    : r.validUntil === null
      ? 'ACTIVE'
      : r.validUntil < now
        ? 'EXPIRED'
        : r.validUntil.getTime() - now.getTime() <= 86_400_000
          ? 'EXPIRING'
          : 'ACTIVE';

const view = (r: EwayRow) => ({
  id: r.id,
  ewbNo: r.ewbNo,
  subjectType: r.subjectType,
  subjectId: r.subjectId,
  subjectNo: r.subjectNo,
  warehouseId: r.warehouseId,
  value: r.valuePaise === null ? null : Number(r.valuePaise) / 100,
  vehicleNo: r.vehicleNo,
  validUntil: r.validUntil,
  hoursLeft:
    r.validUntil === null || r.status !== 'ACTIVE'
      ? null
      : Math.max(0, Math.floor((r.validUntil.getTime() - Date.now()) / 3_600_000)),
  status: ewayState(r),
  cancelReason: r.cancelReason,
  version: r.version,
  createdAt: r.createdAt,
});

/**
 * D-77 W20.03 e-way bill register. Each movement records its bill on its own screen (shipment
 * handover document, transfer document, return-to-vendor dispatch) through `recordInTx`, in the same
 * transaction; the register adds Part-B (vehicle) and validity extensions with history. A bill is
 * cancelled with its document (shipment / transfer document cancel), never on its own here.
 */
export class EwayBills {
  constructor(
    private readonly deps: Pick<
      Cradle,
      'complianceRepository' | 'fulfilmentExceptions' | 'fulfilmentHandoverRepository' | 'runInTransaction' | 'auditService'
    >,
  ) {}

  private get repo() {
    return this.deps.complianceRepository;
  }

  /** Replaces the subject's active bill (if any) by this one. */
  async recordInTx(
    tx: Tx,
    by: string | null,
    s: {
      subjectType: EwaySubject;
      subjectId: string;
      subjectNo: string;
      warehouseId: string;
      ewbNo: string;
      validUntil?: Date | null;
      valuePaise?: bigint | null;
    },
  ) {
    await this.repo.cancelEwayOfSubject(tx, s.subjectType, s.subjectId, by, 'Replaced');
    const row = await this.repo.createEway(tx, {
      ewbNo: s.ewbNo,
      subjectType: s.subjectType,
      subjectId: s.subjectId,
      subjectNo: s.subjectNo,
      warehouseId: s.warehouseId,
      validUntil: s.validUntil ?? null,
      valuePaise: s.valuePaise ?? null,
      createdBy: by,
    });
    await this.repo.addEwayEvent(tx, { ewbId: row.id, kind: 'RECORDED', validUntil: row.validUntil, by });
    return row;
  }

  async cancelForSubjectInTx(tx: Tx, by: string | null, subjectType: EwaySubject, subjectId: string, reason: string) {
    const id = await this.repo.cancelEwayOfSubject(tx, subjectType, subjectId, by, reason);
    if (id !== null) await this.repo.addEwayEvent(tx, { ewbId: id, kind: 'CANCELLED', reason, by });
  }

  async list(
    caller: Caller,
    f: { warehouseId?: string; status?: string; subjectType?: string; q?: string },
    p: Paging,
  ) {
    if (f.warehouseId !== undefined) caller.access.require('fulfilment.view', f.warehouseId);
    const rows = await this.repo.ewayBills(caller.access.scope('fulfilment.view'), f, p.limit, afterOf(decodeCursor(p.cursor)));
    return toPageResult(rows.map(view), p, (r) => [r.createdAt.toISOString(), r.id]);
  }

  async get(caller: Caller, id: string) {
    const r = await this.visible(caller, id);
    return { ...view(r), history: await this.repo.ewayEvents(r.id) };
  }

  /** Part-B: the vehicle carrying the goods changed (transhipment, breakdown). */
  async partB(caller: Caller, id: string, input: { expectedVersion: number; vehicleNo: string; reason: string }) {
    return this.change(caller, id, input.expectedVersion, async (tx, r) => {
      const vehicleNo = input.vehicleNo.replace(/\s+/g, '').toUpperCase();
      await this.repo.updateEway(tx, r.id, { vehicleNo });
      await this.repo.addEwayEvent(tx, { ewbId: r.id, kind: 'PART_B', vehicleNo, reason: input.reason, by: caller.userId });
      return { action: 'eway_bill.part_b', after: { vehicleNo }, reason: input.reason };
    });
  }

  /**
   * Validity extended on the NIC portal (goods still in transit). A shipment bill also moves the
   * validity of its handover document, which the dispatch checklist and the gate read.
   */
  async extend(
    caller: Caller,
    id: string,
    input: { expectedVersion: number; validUntil: string; reason: string; remainingKm: number; currentPlace: string },
  ) {
    const validUntil = new Date(input.validUntil);
    if (validUntil <= new Date())
      throw new ValidationError([{ path: 'body.validUntil', message: 'must be in the future' }]);
    return this.change(caller, id, input.expectedVersion, async (tx, r) => {
      if (r.validUntil !== null && validUntil <= r.validUntil)
        throw conflict('NOT_LATER', 'The new validity must be later than the current one');
      await this.repo.updateEway(tx, r.id, { validUntil });
      if (r.subjectType === 'SHIPMENT')
        await this.deps.fulfilmentHandoverRepository.setEwayValidity(tx, r.subjectId, validUntil);
      await this.repo.addEwayEvent(tx, {
        ewbId: r.id,
        kind: 'EXTENDED',
        validUntil,
        remainingKm: input.remainingKm,
        currentPlace: input.currentPlace,
        reason: input.reason,
        by: caller.userId,
      });
      return { action: 'eway_bill.extended', after: { validUntil, remainingKm: input.remainingKm }, reason: input.reason };
    });
  }

  private async visible(caller: Caller, id: string) {
    const r = await this.repo.eway(id);
    if (r === null || !caller.access.can('fulfilment.view', r.warehouseId)) throw new NotFoundError('E-way bill');
    return r;
  }

  private async change(
    caller: Caller,
    id: string,
    expectedVersion: number,
    step: (tx: Tx, r: EwayRow) => Promise<{ action: string; after: Record<string, unknown>; reason: string }>,
  ) {
    await this.visible(caller, id);
    await this.deps.runInTransaction(async (tx) => {
      const r = await this.repo.lockEway(tx, id);
      if (r === null) throw new NotFoundError('E-way bill');
      caller.access.require('logistics.dispatch_assign', r.warehouseId);
      if (r.version !== expectedVersion) throw conflict('VERSION_CONFLICT', 'The e-way bill changed; reload it');
      if (r.status !== 'ACTIVE') throw conflict('INVALID_STATE', 'The e-way bill is cancelled');
      await this.deps.fulfilmentExceptions.assertNoComplianceFlag('EWAY_BILL', r.id, tx);
      const a = await step(tx, r);
      await this.deps.auditService.record(
        tx,
        { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
        { action: a.action, targetType: 'eway_bill', targetId: r.id, after: a.after, reason: a.reason },
      );
    });
    return this.get(caller, id);
  }
}
