import {
  AppError,
  ConflictError,
  ErrorCode,
  NotFoundError,
} from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import type { Paging } from '../../middleware/paging.js';
import { SHIPMENT_STATUSES, parsePackageCode } from '../fulfilment/index.js';
import type { ConsignmentRow, TripRow } from './dispatch.repository.js';

const OPEN: TripRow['status'][] = ['PLANNED', 'LOADING', 'DEPARTED'];
const conflict = (reason: string, message: string, extra: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...extra } });
const refuse = (reason: string, message: string, extra: Record<string, unknown> = {}) =>
  new AppError(ErrorCode.VALIDATION_ERROR, message, 422, { details: { reason, ...extra } });

/**
 * D-75 W11.11 courier: one master AWB per shipment + optional per-box AWBs, entered by hand (a
 * courier API is Future). Handover = the gate-out of a courier shipment: every package scanned
 * once (the master AWB only stands for a one-package consignment), then the depart saga
 * (invoice outside the transaction, dispatch inside). Delivery: the existing deliver-override.
 */
export class DispatchCourier {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'dispatchRepository'
      | 'fulfilmentQueries'
      | 'fulfilmentHandover'
      | 'fulfilmentFloor'
      | 'mediaClient'
      | 'runInTransaction'
      | 'auditService'
    >,
  ) {}

  private get repo() {
    return this.deps.dispatchRepository;
  }

  async list(
    caller: Caller,
    q: { warehouseId?: string; status?: string; shipmentId?: string; q?: string },
    p: Paging,
  ) {
    if (q.warehouseId !== undefined) caller.access.require('fulfilment.view', q.warehouseId);
    const rows = await this.repo.consignments(caller.access.scope('fulfilment.view'), {
      ...q,
      ...(p.cursor === undefined ? {} : { cursor: p.cursor }),
      limit: p.limit,
    });
    const items = rows.slice(0, p.limit);
    return {
      items: await this.views(caller, items),
      nextCursor: rows.length > p.limit ? (items.at(-1)?.id ?? null) : null,
      limit: p.limit,
    };
  }

  async get(caller: Caller, id: string) {
    const c = await this.repo.consignment(id);
    if (c === null) throw new NotFoundError('Courier consignment');
    caller.access.require('fulfilment.view', c.warehouseId);
    const [v] = await this.views(caller, [c]);
    if (v === undefined) throw new NotFoundError('Courier consignment');
    return v;
  }

  async create(
    caller: Caller,
    input: {
      shipmentId: string;
      carrierId: string;
      awbNo: string;
      boxAwbs?: { boxNo: number; awbNo: string }[];
      receipt?: string | null;
      note?: string | null;
    },
  ) {
    const [s] = await this.deps.fulfilmentQueries.shipmentFacts([input.shipmentId]);
    if (s === undefined) throw new NotFoundError('Shipment');
    caller.access.require('logistics.dispatch_assign', s.warehouseId);
    const carrier = await this.repo.carrier(input.carrierId);
    if (carrier === null) throw new NotFoundError('Carrier');
    if (carrier.type !== 'COURIER' || carrier.status !== 'ACTIVE')
      throw refuse('NOT_COURIER', 'Choose an active courier');
    const awb = input.awbNo.toUpperCase();
    const boxes = (input.boxAwbs ?? []).map((b) => ({ boxNo: b.boxNo, awbNo: b.awbNo.toUpperCase() }));
    if (boxes.some((b) => b.awbNo === awb))
      throw refuse('DUPLICATE_AWB', 'A box AWB repeats the master AWB');
    const media =
      input.receipt == null
        ? null
        : this.deps.mediaClient.verify(input.receipt, caller.userId, 'body.receipt', 'wms_document')
            .key;
    const id = await this.deps.runInTransaction(async (tx) => {
      const cur = await this.deps.fulfilmentHandover.lockForLeg(tx, s.id);
      if (cur === null) throw new NotFoundError('Shipment');
      if (cur.status !== 'READY_TO_DISPATCH' || cur.holdActive)
        throw conflict('NOT_READY', `${cur.shipmentNo} is ${cur.holdActive ? 'on hold' : cur.status}`);
      const trip = (await this.repo.legsOf([s.id], tx)).find((l) => OPEN.includes(l.trip.status));
      if (trip !== undefined)
        throw conflict('ON_TRIP', `${cur.shipmentNo} is on trip ${trip.trip.tripNo}`);
      const open = await this.repo.activeConsignmentOf(tx, s.id);
      if (open !== null)
        throw conflict('CONSIGNMENT_EXISTS', `${cur.shipmentNo} already has AWB ${open.awbNo}`);
      const taken = await this.repo.awbTaken(tx, carrier.id, [awb, ...boxes.map((b) => b.awbNo)]);
      if (taken !== null) throw conflict('DUPLICATE_AWB', `AWB ${taken} is already used`);
      const pkgs = await this.deps.fulfilmentHandover.packagesOf([s.id], tx);
      if (pkgs.length === 0) throw conflict('NO_PACKAGES', 'Pack the shipment first');
      const unknown = boxes.filter((b) => !pkgs.some((p) => p.boxNo === b.boxNo));
      if (unknown.length > 0)
        throw refuse('UNKNOWN_BOX', 'Some boxes do not exist', {
          boxes: unknown.map((b) => b.boxNo),
        });
      const row = await this.repo.createConsignment(
        tx,
        {
          warehouseId: s.warehouseId,
          shipmentId: s.id,
          carrierId: carrier.id,
          awbNo: awb,
          mediaKey: media,
          note: input.note ?? null,
          createdBy: caller.userId,
          createdAt: new Date(),
        },
        pkgs.map((p) => ({
          packageId: p.id,
          awbNo: boxes.find((b) => b.boxNo === p.boxNo)?.awbNo ?? null,
        })),
      );
      await this.audit(tx, caller, 'dispatch.courier_booked', row.id, {
        shipmentNo: cur.shipmentNo,
        awbNo: awb,
        pieces: pkgs.length,
      });
      return row.id;
    });
    return this.get(caller, id);
  }

  /** Handover at the courier counter: every package once, then the gate-out saga. */
  async handover(caller: Caller, id: string, codes: readonly string[]) {
    const pre = await this.repo.consignment(id);
    if (pre === null) throw new NotFoundError('Courier consignment');
    caller.access.require('logistics.dispatch_assign', pre.warehouseId);
    if (pre.status !== 'BOOKED') throw conflict('INVALID_STATE', `The consignment is ${pre.status}`);
    const [s] = await this.deps.fulfilmentQueries.shipmentFacts([pre.shipmentId]);
    if (s === undefined) throw new NotFoundError('Shipment');
    this.match(pre, s.shipmentNo, await this.deps.fulfilmentHandover.packagesOf([s.id]), codes);
    const invoices = await this.deps.fulfilmentFloor.prepareInvoices([s.id], caller.userId);
    await this.deps.runInTransaction(async (tx) => {
      const c = await this.repo.lockConsignment(tx, id);
      if (c === null) throw new NotFoundError('Courier consignment');
      if (c.status !== 'BOOKED') throw conflict('INVALID_STATE', `The consignment is ${c.status}`);
      const scanned = this.match(
        c,
        s.shipmentNo,
        await this.deps.fulfilmentHandover.packagesOf([c.shipmentId], tx),
        codes,
      );
      await this.deps.fulfilmentFloor.dispatchInTx(
        tx,
        c.shipmentId,
        { type: 'STAFF', id: caller.userId, requestId: caller.requestId, access: caller.access },
        `Courier AWB ${c.awbNo}`,
        invoices.get(c.shipmentId),
      );
      for (const packageId of scanned) await this.repo.scanPiece(tx, id, packageId, caller.userId);
      await this.repo.updateConsignment(tx, id, {
        status: 'HANDED_OVER',
        handedOverAt: new Date(),
        handedOverBy: caller.userId,
      });
      await this.audit(tx, caller, 'dispatch.courier_handed_over', id, {
        shipmentNo: s.shipmentNo,
        awbNo: c.awbNo,
        invoiceNo: invoices.get(c.shipmentId)?.invoice?.docNo ?? null,
      });
    });
    return this.get(caller, id);
  }

  async cancel(caller: Caller, id: string, reason: string) {
    await this.deps.runInTransaction(async (tx) => {
      const c = await this.repo.lockConsignment(tx, id);
      if (c === null) throw new NotFoundError('Courier consignment');
      caller.access.require('logistics.dispatch_assign', c.warehouseId);
      if (c.status !== 'BOOKED')
        throw conflict('INVALID_STATE', `A ${c.status} consignment cannot be cancelled`);
      await this.repo.updateConsignment(tx, id, {
        status: 'CANCELLED',
        cancelledAt: new Date(),
        cancelledBy: caller.userId,
        cancelReason: reason,
      });
      await this.audit(tx, caller, 'dispatch.courier_cancelled', id, { awbNo: c.awbNo }, reason);
    });
    return this.get(caller, id);
  }

  /**
   * Codes → package ids (master AWB, box AWB or package label). 422 HANDOVER_INCOMPLETE lists
   * unknown / repeated codes and the boxes not scanned.
   */
  private match(
    c: ConsignmentRow,
    shipmentNo: string,
    pkgs: readonly { id: string; boxNo: number }[],
    codes: readonly string[],
  ): string[] {
    const boxOf = new Map(pkgs.map((p) => [p.id, p.boxNo]));
    const seen = new Set<string>();
    const issues: string[] = [];
    for (const raw of codes) {
      const code = raw.trim().toUpperCase();
      let pid: string | undefined;
      if (code === c.awbNo) {
        if (c.pieces.length !== 1) {
          issues.push(`${code}: the master AWB stands for one package only; scan each box`);
          continue;
        }
        pid = c.pieces[0]?.packageId;
      } else {
        pid = c.pieces.find((p) => p.awbNo === code)?.packageId;
        const label = pid === undefined ? parsePackageCode(code) : null;
        if (label !== null && label.shipmentNo === shipmentNo.toUpperCase())
          pid = pkgs.find((p) => p.boxNo === label.boxNo)?.id;
      }
      if (pid === undefined || !c.pieces.some((p) => p.packageId === pid)) {
        issues.push(`${code}: not in this consignment`);
        continue;
      }
      if (seen.has(pid)) {
        issues.push(`${code}: scanned twice`);
        continue;
      }
      seen.add(pid);
    }
    const missing = c.pieces.filter((p) => !seen.has(p.packageId));
    if (issues.length > 0 || missing.length > 0)
      throw refuse('HANDOVER_INCOMPLETE', 'Scan every package of the consignment once', {
        issues,
        missingBoxes: missing.map((p) => boxOf.get(p.packageId) ?? null),
      });
    return [...seen];
  }

  private async views(caller: Caller, rows: readonly ConsignmentRow[]) {
    if (rows.length === 0) return [];
    const shipmentIds = [...new Set(rows.map((r) => r.shipmentId))];
    const keys = rows.flatMap((r) => (r.mediaKey === null ? [] : [r.mediaKey]));
    const [ships, carriers, pkgs, urls] = await Promise.all([
      // one joined read (order + customer) instead of a per-order lookup
      this.deps.fulfilmentQueries.shipmentPage(
        caller,
        { statuses: SHIPMENT_STATUSES, ids: shipmentIds },
        { limit: 100 },
      ),
      this.repo.carriersByIds([...new Set(rows.map((r) => r.carrierId))]),
      this.deps.fulfilmentHandover.packagesOf(shipmentIds),
      keys.length === 0 ? Promise.resolve({} as Record<string, string>) : this.deps.mediaClient.signRead(keys),
    ]);
    return rows.map((r) => {
      const s = ships.items.find((x) => x.id === r.shipmentId);
      const carrier = carriers.find((x) => x.id === r.carrierId);
      return {
        id: r.id,
        warehouseId: r.warehouseId,
        shipmentId: r.shipmentId,
        shipmentNo: s?.shipmentNo ?? null,
        orderNo: s?.orderNo ?? null,
        shipmentStatus: s?.status ?? null,
        customer: s === undefined ? null : (s.farmName ?? s.customerName),
        destination: s === undefined ? null : { district: s.district, pinCode: s.pinCode },
        carrier: carrier === undefined ? null : { id: carrier.id, name: carrier.name },
        awbNo: r.awbNo,
        status: r.status,
        receiptUrl: r.mediaKey === null ? null : (urls[r.mediaKey] ?? null),
        note: r.note,
        createdAt: r.createdAt,
        createdBy: r.createdBy,
        handedOverAt: r.handedOverAt,
        handedOverBy: r.handedOverBy,
        cancelledAt: r.cancelledAt,
        cancelReason: r.cancelReason,
        version: r.version,
        pieces: r.pieces.map((p) => {
          const box = pkgs.find((x) => x.id === p.packageId)?.boxNo ?? null;
          return {
            packageId: p.packageId,
            boxNo: box,
            code:
              box === null || s === undefined
                ? null
                : `${s.shipmentNo}-${String(box).padStart(2, '0')}`,
            awbNo: p.awbNo,
            scannedAt: p.scannedAt,
          };
        }),
      };
    });
  }

  private async audit(
    tx: Tx,
    caller: Caller,
    action: string,
    id: string,
    after: unknown,
    reason: string | null = null,
  ) {
    await this.deps.auditService.record(
      tx,
      { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
      {
        action,
        targetType: 'courier_consignment',
        targetId: id,
        after: after as Record<string, unknown>,
        reason,
      },
    );
  }
}
