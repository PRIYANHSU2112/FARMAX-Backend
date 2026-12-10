import { ConflictError, NotFoundError, ValidationError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { renderDocPdf } from '../../adapters/doc-pdf.js';
import { emitWarehouseEvent } from '../../adapters/events.js';
import { bumpGateVersion } from '../../adapters/gate-version.js';
import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import { csvCell, decodeCursor, encodeCursor } from '../../middleware/paging.js';
import { istRange, istToday } from '../../middleware/range.js';
import type { CnLineRow, OwnerType } from '../stock/index.js';
import type { LineInsert, ReceivingRow } from './receiving.repository.js';
import * as R from './receiving.rules.js';

const actorOf = (c: Caller) => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
const conflict = (reason: string, message: string, details: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...details } });
const day = (s: string | null | undefined) =>
  s === undefined || s === null ? null : new Date(`${s}T00:00:00.000Z`);
const ymd = (d: Date | null) => (d === null ? null : d.toISOString().slice(0, 10));
const ageMins = (d: Date) => Math.max(0, Math.round((Date.now() - d.getTime()) / 60_000));
const keyset = (cursor: string | undefined): [string, string] | undefined => {
  const c = decodeCursor(cursor);
  return c === null ? undefined : [String(c[0]), String(c[1])];
};

export interface LineInput {
  lineNo?: number;
  restockRequestId?: string | null;
  variantId: string;
  batchNo?: string | null;
  mfgDate?: string | null;
  expiryDate?: string | null;
  countedQty: number;
  damagedQty?: number;
  ownerType?: OwnerType | null;
  mediaIds?: string[];
  remarks?: string | null;
}

export interface FromGateInput {
  gateEntryId: string;
  gateEntryNo: string;
  vehicleRegNo: string;
  rcvNo: string;
  warehouseId: string;
  shipmentId: string;
  asnId: string | null;
  vendorId: string | null;
  vendorName: string | null;
  restockRequestId: string | null;
  dueAt: Date | null;
  lines: { variantId: string; expectedQty: number }[];
}

export interface DecideLine {
  receiptId: string;
  lineNo: number;
  acceptedQty: number;
  holdQty: number;
  reasonCode?: string | null;
}

type Tab = 'pending' | 'received' | 'variances';

/**
 * D-74 W6 receiving (02.06–02.08, 02.46–02.58): gate handover → challan → count (standard /
 * blind) → CN per PO (custody, not posted) → inspection (QC-) → variances → GRN per CN (posted).
 * Every command = one transaction, the receiving row locked FOR UPDATE, status-checked, audited.
 * Stock moves only through the stock feature (`stockInbound`).
 */
export class ReceivingService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'receivingRepository'
      | 'stockService'
      | 'stockInbound'
      | 'floorPutaway'
      | 'stockSettings'
      | 'restockService'
      | 'gateEntries'
      | 'storageService'
      | 'warehousesService'
      | 'runInTransaction'
      | 'auditService'
      | 'redis'
      | 'labelsService'
    >,
  ) {}

  /** D-74 header search: receivings by RCV number (inventory.view scope). */
  async headerSearch(caller: Caller, q: string) {
    const up = q.trim().toUpperCase();
    const scope = caller.access.scope('inventory.view');
    if (!up.startsWith('RCV') || (scope !== 'ALL' && scope.length === 0)) return [];
    const rows = await this.repo.search(scope, up, 5);
    return rows.map((r) => ({
      type: 'receiving' as const,
      id: r.id,
      title: r.rcvNo,
      subtitle: [r.vendorName, r.status].filter((s) => s !== null).join(' · '),
      warehouseId: r.warehouseId,
    }));
  }

  private get repo() {
    return this.deps.receivingRepository;
  }

  /** For stock traceability (through index.ts). */
  async traceDocs(
    ids: readonly string[],
  ): Promise<Awaited<ReturnType<ReceivingService['repo']['traceDocs']>>> {
    return this.repo.traceDocs(ids);
  }

  // ── lists ──

  async list(
    caller: Caller,
    q: {
      tab: Tab;
      warehouseId?: string;
      q?: string;
      vendorId?: string;
      from?: string;
      to?: string;
      cursor?: string;
      limit: number;
    },
  ) {
    if (q.warehouseId !== undefined) caller.access.require('inventory.view', q.warehouseId);
    const scope = caller.access.scope('inventory.view');
    const after = keyset(q.cursor);
    const rows =
      q.tab === 'variances'
        ? await this.repo.withOpenVariances(scope, {
            ...(q.warehouseId === undefined ? {} : { warehouseId: q.warehouseId }),
            limit: q.limit,
            ...(after === undefined ? {} : { after }),
          })
        : await this.repo.list(scope, {
            ...(q.warehouseId === undefined ? {} : { warehouseId: q.warehouseId }),
            statuses: q.tab === 'received' ? ['GRN_POSTED'] : R.OPEN_STATUSES,
            ...(q.q === undefined ? {} : { q: q.q }),
            ...(q.vendorId === undefined ? {} : { vendorId: q.vendorId }),
            ...istRange(q.from, q.to, q.tab === 'received'),
            ...(after === undefined ? {} : { after }),
            limit: q.limit,
          });
    const items = rows.slice(0, q.limit);
    const vc = new Map(
      (await this.repo.varianceCounts(items.map((r) => r.id))).map((x) => [
        x.receivingId,
        x._count._all,
      ]),
    );
    const last = items.at(-1);
    return {
      items: items.map((r) => ({
        id: r.id,
        rcvNo: r.rcvNo,
        warehouseId: r.warehouseId,
        gateEntryId: r.gateEntryId,
        gateEntryNo: r.gateEntryNo,
        vehicleRegNo: r.vehicleRegNo,
        vendor: r.vendorId === null ? null : { id: r.vendorId, name: r.vendorName },
        poNo: r.poNo,
        asnNo: r.asnRef,
        mode: r.mode,
        lineCount: r.lines.length,
        expectedUnits: r.lines.reduce((s, l) => s + l.expectedQty, 0),
        countedUnits: r.lines.reduce((s, l) => s + l.countedQty, 0),
        damagedUnits: r.lines.reduce((s, l) => s + l.damagedQty, 0),
        varianceCount: vc.get(r.id) ?? 0,
        status: r.status,
        statusLabel: R.STATUS_LABEL[r.status],
        stage: R.stepOf(r.status),
        createdAt: r.createdAt.toISOString(),
        ageMins: ageMins(r.createdAt),
      })),
      nextCursor:
        rows.length > q.limit && last !== undefined
          ? encodeCursor([last.createdAt.toISOString(), last.id])
          : null,
      limit: q.limit,
    };
  }

  async counts(caller: Caller, warehouseId?: string) {
    if (warehouseId !== undefined) caller.access.require('inventory.view', warehouseId);
    return this.repo.counts(caller.access.scope('inventory.view'), warehouseId, istToday());
  }

  /** CSV of a tab (streamed by cursor in pages of 100, capped at 50k rows). */
  async exportCsv(caller: Caller, q: { tab: Tab; warehouseId?: string; from: string; to: string }) {
    const head = [
      'RCV',
      'Vendor',
      'PO',
      'ASN',
      'Gate entry',
      'Vehicle',
      'Lines',
      'Expected',
      'Counted',
      'Damaged',
      'Variances',
      'Status',
      'Created',
    ];
    const out = [head.join(',')];
    let cursor: string | undefined;
    for (let i = 0; i < 500; i++) {
      const page = await this.list(caller, {
        ...q,
        limit: 100,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const r of page.items)
        out.push(
          [
            r.rcvNo,
            r.vendor?.name,
            r.poNo,
            r.asnNo,
            r.gateEntryNo,
            r.vehicleRegNo,
            r.lineCount,
            r.expectedUnits,
            r.countedUnits,
            r.damagedUnits,
            r.varianceCount,
            r.statusLabel,
            r.createdAt,
          ]
            .map(csvCell)
            .join(','),
        );
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    return `${out.join('\n')}\n`;
  }

  // ── create ──

  /** Called by the gate handover INSIDE its transaction (reuses the gate's RCV number). */
  async fromGate(tx: Tx, caller: Caller, g: FromGateInput): Promise<string> {
    const existing = await this.repo.byGateEntry(g.gateEntryId, tx);
    if (existing !== null) return existing.id;
    const po =
      g.restockRequestId === null
        ? null
        : await this.deps.restockService.procurement(g.restockRequestId, tx);
    const id = await this.repo.create(
      tx,
      {
        id: uuidv7(),
        rcvNo: g.rcvNo,
        warehouseId: g.warehouseId,
        gateEntryId: g.gateEntryId,
        shipmentId: g.shipmentId,
        asnId: g.asnId,
        restockRequestId: g.restockRequestId,
        vendorId: g.vendorId,
        vendorName: g.vendorName,
        gateEntryNo: g.gateEntryNo,
        vehicleRegNo: g.vehicleRegNo,
        poNo: po?.poNo ?? null,
        dueAt: po?.requiredBy ?? g.dueAt,
        searchText: this.search([g.rcvNo, g.gateEntryNo, g.vehicleRegNo, po?.poNo, g.vendorName]),
        createdBy: caller.userId,
      },
      g.lines.map((l, i) => ({
        lineNo: i + 1,
        restockRequestId: g.restockRequestId,
        variantId: l.variantId,
        expectedQty: l.expectedQty,
      })),
    );
    await this.deps.auditService.record(tx, actorOf(caller), {
      action: 'receiving.created',
      targetType: 'receiving',
      targetId: id,
      after: { rcvNo: g.rcvNo, gateEntryId: g.gateEntryId },
    });
    return id;
  }

  /** Manual start (no gate entry): prefilled from a PO (open quantities) when given. */
  async start(
    caller: Caller,
    input: {
      warehouseId: string;
      restockRequestId?: string | null;
      mode?: 'STANDARD' | 'BLIND';
      vendorId?: string | null;
    },
  ) {
    await this.deps.warehousesService.requireVisible(
      caller,
      input.warehouseId,
      'inventory.receive',
    );
    const po =
      input.restockRequestId === undefined || input.restockRequestId === null
        ? null
        : await this.openPo(input.restockRequestId, input.warehouseId);
    const vendorId = po?.vendorId ?? input.vendorId ?? null;
    const vendors = await this.deps.stockService.vendorNames([vendorId]);
    const vendorName = vendorId === null ? null : (vendors.get(vendorId)?.name ?? null);
    const id = await this.deps.runInTransaction(async (tx) => {
      const rcvNo = await this.deps.stockService.nextDocNo(tx, 'RCV');
      const rid = await this.repo.create(
        tx,
        {
          id: uuidv7(),
          rcvNo,
          warehouseId: input.warehouseId,
          restockRequestId: po?.id ?? null,
          vendorId,
          vendorName,
          poNo: po?.poNo ?? null,
          dueAt: po?.requiredBy ?? null,
          mode: input.mode ?? 'STANDARD',
          searchText: this.search([rcvNo, po?.poNo, vendorName]),
          createdBy: caller.userId,
        },
        (po?.lines ?? [])
          .map((l) => ({
            variantId: l.variantId,
            open: (l.approvedQty ?? l.requestedQty) - l.receivedQty,
          }))
          .filter((l) => l.open > 0)
          .map((l, i) => ({
            lineNo: i + 1,
            restockRequestId: po?.id ?? null,
            variantId: l.variantId,
            expectedQty: l.open,
          })),
      );
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'receiving.created',
        targetType: 'receiving',
        targetId: rid,
        after: { rcvNo, restockRequestId: po?.id ?? null, manual: true },
      });
      return rid;
    });
    await this.bumpFor(id);
    return this.detail(caller, id);
  }

  // ── detail ──

  async detail(caller: Caller, id: string) {
    const r = await this.mustGet(caller, id, 'inventory.view');
    return this.view(r);
  }

  private async view(r: ReceivingRow) {
    const receiptIds = [
      ...new Set(r.lines.map((l) => l.receiptId).filter((x): x is string => x !== null)),
    ];
    const [variants, heads, vars, pos] = await Promise.all([
      this.deps.stockService.projection(r.lines.map((l) => l.variantId)),
      this.deps.stockInbound.cnHeads(receiptIds),
      this.repo.variancesOf(r.id),
      this.poNos(r.lines.map((l) => l.restockRequestId)),
    ]);
    const v = new Map(variants.map((x) => [x.variantId, x]));
    const hideExpected = r.mode === 'BLIND' && r.blindSubmittedAt === null;
    return {
      id: r.id,
      rcvNo: r.rcvNo,
      warehouseId: r.warehouseId,
      status: r.status,
      statusLabel: R.STATUS_LABEL[r.status],
      step: R.stepOf(r.status),
      steps: R.STEPS,
      mode: r.mode,
      gateEntry:
        r.gateEntryId === null
          ? null
          : { id: r.gateEntryId, entryNo: r.gateEntryNo, vehicleRegNo: r.vehicleRegNo },
      shipmentId: r.shipmentId,
      asnId: r.asnId,
      vendor: r.vendorId === null ? null : { id: r.vendorId, name: r.vendorName },
      poNo: r.poNo,
      restockRequestId: r.restockRequestId,
      challan: { no: r.challanNo, date: ymd(r.challanDate), mediaId: r.challanMediaId },
      staging: { dockCode: r.dockCode, stagingAreaId: r.stagingAreaId },
      inspection:
        r.inspectionNo === null && r.inspectionChecks === null
          ? null
          : {
              inspectionNo: r.inspectionNo,
              result: r.inspectionResult,
              checks: r.inspectionChecks,
              remarks: r.inspectionRemarks,
              at: r.inspectedAt?.toISOString() ?? null,
            },
      cns: heads.map((h) => ({
        receiptId: h.id,
        cnNo: h.cnNo,
        grnNo: h.grnNo,
        voided: h.voidedAt !== null,
      })),
      lines: r.lines.map((l) => ({
        lineNo: l.lineNo,
        restockRequestId: l.restockRequestId,
        poNo: l.restockRequestId === null ? null : (pos.get(l.restockRequestId) ?? null),
        poMatch: l.restockRequestId !== null,
        variantId: l.variantId,
        sku: v.get(l.variantId)?.sku ?? null,
        name: v.get(l.variantId)?.name ?? null,
        packLabel: v.get(l.variantId)?.packLabel ?? null,
        batchNo: l.batchNo,
        mfgDate: ymd(l.mfgDate),
        expiryDate: ymd(l.expiryDate),
        expectedQty: hideExpected ? null : l.expectedQty,
        countedQty: l.countedQty,
        damagedQty: l.damagedQty,
        acceptedQty: l.countedQty - l.damagedQty,
        ownerType: l.ownerType,
        mediaIds: l.mediaIds,
        remarks: l.remarks,
        receipt: l.receiptId === null ? null : { receiptId: l.receiptId, lineNo: l.receiptLineNo },
      })),
      variances: {
        open: vars.filter((x) => x.status === 'OPEN').length,
        pendingApproval: vars.filter((x) => x.status === 'PENDING_APPROVAL').length,
        items: vars.map((x) => ({
          id: x.id,
          varNo: x.varNo,
          lineNo: x.lineNo,
          type: x.type,
          typeLabel: R.VARIANCE_LABEL[x.type],
          qty: x.qty,
          value: x.value.toFixed(2),
          status: x.status,
        })),
      },
      confirmedAt: r.confirmedAt?.toISOString() ?? null,
      grnPostedAt: r.grnPostedAt?.toISOString() ?? null,
      version: r.version,
      createdAt: r.createdAt.toISOString(),
      ageMins: ageMins(r.createdAt),
    };
  }

  // ── challan / staging ──

  async challan(
    caller: Caller,
    id: string,
    b: { challanNo: string; challanDate: string; mediaId?: string | null },
  ) {
    await this.edit(caller, id, 'inventory.receive', R.EDITABLE, async (tx, r) => {
      await this.repo.update(tx, id, {
        challanNo: b.challanNo.trim().toUpperCase(),
        challanDate: day(b.challanDate),
        challanMediaId: b.mediaId ?? null,
        ...(r.status === 'QUEUED' ? { status: 'CHALLAN' } : {}),
      });
      return { action: 'receiving.challan', after: { challanNo: b.challanNo } };
    });
    return this.detail(caller, id);
  }

  async staging(
    caller: Caller,
    id: string,
    b: { dockCode?: string | null; stagingAreaId?: string | null },
  ) {
    await this.edit(
      caller,
      id,
      'inventory.receive',
      new Set([...R.EDITABLE, 'RECEIVED', 'INSPECTED']),
      async (tx) => {
        await this.repo.update(tx, id, {
          dockCode: b.dockCode ?? null,
          stagingAreaId: b.stagingAreaId ?? null,
        });
        return { action: 'receiving.staging', after: b };
      },
    );
    return this.detail(caller, id);
  }

  // ── standard count ──

  async putLines(caller: Caller, id: string, b: { expectedVersion: number; lines: LineInput[] }) {
    const r0 = await this.mustGet(caller, id, 'inventory.receive');
    await this.deps.stockService.ensureVariants(b.lines.map((l) => l.variantId));
    await this.checkPos(r0, b.lines);
    await this.edit(caller, id, 'inventory.receive', R.EDITABLE, async (tx, r) => {
      if (r.version !== b.expectedVersion)
        throw conflict('VERSION_CONFLICT', 'The receiving changed; reload it');
      if (r.mode === 'BLIND' && r.blindSubmittedAt === null)
        throw conflict('BLIND_NOT_SUBMITTED', 'Submit the blind count first');
      const prev = new Map(r.lines.map((l) => [l.lineNo, l]));
      let next = Math.max(0, ...r.lines.map((l) => l.lineNo));
      const lines: LineInsert[] = b.lines.map((l) => {
        const old = l.lineNo === undefined ? undefined : prev.get(l.lineNo);
        if (l.lineNo !== undefined && old === undefined)
          throw new ValidationError([
            { path: 'body.lines', message: `line ${l.lineNo} does not exist` },
          ]);
        if ((l.damagedQty ?? 0) > l.countedQty)
          throw new ValidationError([
            { path: 'body.lines', message: 'damaged cannot exceed counted' },
          ]);
        return {
          lineNo: old?.lineNo ?? (next += 1),
          restockRequestId:
            l.restockRequestId === undefined ? (old?.restockRequestId ?? null) : l.restockRequestId,
          variantId: l.variantId,
          batchNo: l.batchNo?.trim().toUpperCase() ?? old?.batchNo ?? null,
          mfgDate: l.mfgDate === undefined ? (old?.mfgDate ?? null) : day(l.mfgDate),
          expiryDate: l.expiryDate === undefined ? (old?.expiryDate ?? null) : day(l.expiryDate),
          expectedQty: old?.expectedQty ?? 0,
          countedQty: l.countedQty,
          damagedQty: l.damagedQty ?? 0,
          ownerType: l.ownerType ?? old?.ownerType ?? null,
          vendorId: old?.vendorId ?? null,
          mediaIds: l.mediaIds ?? old?.mediaIds ?? [],
          remarks: l.remarks ?? old?.remarks ?? null,
        };
      });
      // Expected-only PO lines the body left out stay (counted 0 → SHORT).
      for (const o of r.lines)
        if (!lines.some((l) => l.lineNo === o.lineNo) && o.expectedQty > 0)
          lines.push({ ...o, countedQty: 0, damagedQty: 0, receiptId: null, receiptLineNo: null });
      lines.sort((a, z) => a.lineNo - z.lineNo);
      await this.repo.replaceLines(tx, id, lines);
      await this.repo.update(tx, id, { status: 'REVIEW' });
      await this.syncVariances(tx, caller, r, lines);
      return { action: 'receiving.counted', after: { lines: lines.length } };
    });
    return this.detail(caller, id);
  }

  // ── blind count ──

  async blind(caller: Caller, id: string) {
    const r = await this.mustGet(caller, id, 'inventory.view');
    const scans = await this.repo.scans(id);
    const live = scans.filter((s) => s.voidedAt === null);
    const by = new Map<
      string,
      { code: string; variantId: string | null; batchNo: string | null; qty: number; scans: number }
    >();
    for (const s of live) {
      const k = `${s.variantId ?? s.code}|${s.batchNo ?? ''}`;
      const g = by.get(k) ?? {
        code: s.code,
        variantId: s.variantId,
        batchNo: s.batchNo,
        qty: 0,
        scans: 0,
      };
      g.qty += s.qty;
      g.scans += 1;
      by.set(k, g);
    }
    const v = new Map(
      (
        await this.deps.stockService.projection(
          [...by.values()].flatMap((g) => (g.variantId === null ? [] : [g.variantId])),
        )
      ).map((x) => [x.variantId, x]),
    );
    return {
      receivingId: r.id,
      rcvNo: r.rcvNo,
      submitted: r.blindSubmittedAt !== null,
      totalUnits: live.reduce((s, x) => s + x.qty, 0),
      groups: [...by.values()].map((g) => ({
        ...g,
        sku: g.variantId === null ? null : (v.get(g.variantId)?.sku ?? null),
        name: g.variantId === null ? null : (v.get(g.variantId)?.name ?? null),
        resolved: g.variantId !== null,
      })),
      scans: scans.slice(0, 200).map((s) => ({
        scanId: s.id,
        code: s.code,
        variantId: s.variantId,
        batchNo: s.batchNo,
        qty: s.qty,
        stagingCode: s.stagingCode,
        voided: s.voidedAt !== null,
        at: s.createdAt.toISOString(),
      })),
    };
  }

  async blindScan(
    caller: Caller,
    id: string,
    b: { scanId: string; code: string; qty: number; stagingCode?: string | null },
  ) {
    const resolved = await this.resolveCode(b.code);
    let duplicate = false;
    await this.edit(caller, id, 'inventory.receive', R.EDITABLE, async (tx, r) => {
      if (r.mode !== 'BLIND') throw conflict('NOT_BLIND', 'This receiving is not a blind count');
      if (r.blindSubmittedAt !== null)
        throw conflict('BLIND_SUBMITTED', 'The blind count is submitted');
      const inserted = await this.repo.addScan(tx, {
        id: b.scanId,
        receivingId: id,
        code: b.code.trim().slice(0, 80),
        variantId: resolved?.variantId ?? null,
        batchNo: resolved?.batchNo ?? null,
        qty: b.qty,
        stagingCode: b.stagingCode ?? null,
        createdBy: caller.userId,
      });
      duplicate = !inserted;
      if (inserted && r.status !== 'COUNTING')
        await this.repo.update(tx, id, { status: 'COUNTING' });
      return inserted
        ? { action: 'receiving.blind_scan', after: { code: b.code, qty: b.qty } }
        : null;
    });
    return {
      scanId: b.scanId,
      duplicate,
      resolved: resolved !== null,
      variantId: resolved?.variantId ?? null,
      batchNo: resolved?.batchNo ?? null,
    };
  }

  async voidScan(caller: Caller, id: string, scanId: string) {
    await this.edit(caller, id, 'inventory.receive', R.EDITABLE, async (tx, r) => {
      if (r.blindSubmittedAt !== null)
        throw conflict('BLIND_SUBMITTED', 'The blind count is submitted');
      const s = await this.repo.scan(scanId, tx);
      if (s?.receivingId !== id) throw new NotFoundError('Scan');
      await this.repo.voidScan(tx, scanId, caller.userId);
      return { action: 'receiving.blind_scan_voided', after: { scanId } };
    });
    return this.blind(caller, id);
  }

  /** Blind submit: scans → counted quantities per (SKU, batch); expected becomes visible. */
  async blindSubmit(caller: Caller, id: string) {
    await this.edit(caller, id, 'inventory.receive', R.EDITABLE, async (tx, r) => {
      if (r.mode !== 'BLIND') throw conflict('NOT_BLIND', 'This receiving is not a blind count');
      if (r.blindSubmittedAt !== null)
        throw conflict('BLIND_SUBMITTED', 'The blind count is submitted');
      const scans = (await this.repo.scans(id, tx)).filter((s) => s.voidedAt === null);
      const unresolved = scans.filter((s) => s.variantId === null);
      if (unresolved.length > 0)
        throw conflict(
          'UNRESOLVED_SCANS',
          `${unresolved.length} scans match no product; void them first`,
          {
            codes: [...new Set(unresolved.map((s) => s.code))].slice(0, 20),
          },
        );
      const lines: LineInsert[] = r.lines.map((l) => ({ ...l, countedQty: 0, damagedQty: 0 }));
      let next = Math.max(0, ...r.lines.map((l) => l.lineNo));
      for (const s of scans) {
        const vId = s.variantId ?? '';
        const hit =
          lines.find((l) => l.variantId === vId && (l.batchNo ?? null) === s.batchNo) ??
          lines.find((l) => l.variantId === vId && (l.batchNo ?? null) === null);
        if (hit !== undefined) {
          hit.countedQty = (hit.countedQty ?? 0) + s.qty;
          hit.batchNo ??= s.batchNo;
        } else
          lines.push({
            lineNo: (next += 1),
            restockRequestId: null,
            variantId: vId,
            batchNo: s.batchNo,
            expectedQty: 0,
            countedQty: s.qty,
            damagedQty: 0,
          });
      }
      await this.repo.replaceLines(tx, id, lines);
      await this.repo.update(tx, id, { status: 'REVIEW', blindSubmittedAt: new Date() });
      await this.syncVariances(tx, caller, r, lines);
      return { action: 'receiving.blind_submitted', after: { scans: scans.length } };
    });
    return this.detail(caller, id);
  }

  // ── summary + CN confirm ──

  async summary(caller: Caller, id: string) {
    const r = await this.mustGet(caller, id, 'inventory.view');
    const qBin = await this.deps.storageService.quarantineBin(r.warehouseId);
    const accepted = r.lines.reduce((s, l) => s + l.countedQty - l.damagedQty, 0);
    const damaged = r.lines.reduce((s, l) => s + l.damagedQty, 0);
    return {
      receivingId: r.id,
      rcvNo: r.rcvNo,
      status: r.status,
      accepted: { units: accepted, destination: 'QC hold · put-away queue' },
      damaged: {
        units: damaged,
        destination: qBin === null ? 'Quarantine (unbinned)' : `Quarantine bin ${qBin.code}`,
      },
      quarantineBin: qBin,
      expectedUnits: r.lines.reduce((s, l) => s + l.expectedQty, 0),
      countedUnits: r.lines.reduce((s, l) => s + l.countedQty, 0),
      cnsToCreate: new Set(
        r.lines.filter((l) => l.countedQty > 0).map((l) => l.restockRequestId ?? 'UNPLANNED'),
      ).size,
      blockers: this.confirmBlockers(r),
    };
  }

  private confirmBlockers(r: ReceivingRow): string[] {
    const b: string[] = [];
    if (r.challanNo === null) b.push('CHALLAN_REQUIRED');
    if (r.mode === 'BLIND' && r.blindSubmittedAt === null) b.push('BLIND_NOT_SUBMITTED');
    if (!r.lines.some((l) => l.countedQty > 0)) b.push('NOTHING_COUNTED');
    if (r.lines.some((l) => l.countedQty > 0 && (l.batchNo ?? '') === '')) b.push('BATCH_REQUIRED');
    return b;
  }

  /** One CN per PO (+ one for unplanned lines); the last is `finalForGate`. Idempotent by key. */
  async confirm(caller: Caller, id: string, key: string) {
    const done = await this.repo.byKey('confirmKey', key);
    if (done !== null) return this.confirmView(caller, done.id, []);
    const warnings: { code: string; reason: string }[] = [];
    await this.deps.runInTransaction(async (tx) => {
      const r = await this.lockFor(tx, caller, id, 'inventory.receive');
      if (r.status !== 'REVIEW') throw this.state(r.status);
      const blockers = this.confirmBlockers(r);
      if (blockers.length > 0)
        throw conflict('CONFIRM_BLOCKED', 'The count is not ready to confirm', { blockers });
      const groups = new Map<string, typeof r.lines>();
      for (const l of r.lines.filter((x) => x.countedQty > 0)) {
        const k = l.restockRequestId ?? '';
        groups.set(k, [...(groups.get(k) ?? []), l]);
      }
      const keys = [...groups.keys()].sort((a, b) =>
        a === '' ? 1 : b === '' ? -1 : a.localeCompare(b),
      );
      const cnNos: string[] = [];
      for (const [i, k] of keys.entries()) {
        const ls = groups.get(k) ?? [];
        const res = await this.deps.stockInbound.postCn(tx, caller, {
          warehouseId: r.warehouseId,
          vendorId: r.vendorId,
          restockRequestId: k === '' ? null : k,
          receivingId: r.id,
          gateEntryId: r.gateEntryId,
          finalForGate: i === keys.length - 1,
          notes: `${r.rcvNo}${r.challanNo === null ? '' : ` · challan ${r.challanNo}`}`,
          idempotencyKey: `rcv-${r.id}-${i}`,
          lines: ls.map((l) => ({
            ref: l.lineNo,
            variantId: l.variantId,
            batchNo: l.batchNo ?? '',
            mfgDate: ymd(l.mfgDate),
            expiryDate: ymd(l.expiryDate),
            accepted: l.countedQty - l.damagedQty,
            damaged: l.damagedQty,
            ownerType: l.ownerType,
            vendorId: l.vendorId,
          })),
        });
        if (res.gateWarning !== null) warnings.push(res.gateWarning);
        cnNos.push(res.cnNo);
        // W7 label queue: one row per CN with accepted stock.
        await this.deps.labelsService.consignmentCreated(tx, {
          receiptId: res.receiptId,
          cnNo: res.cnNo,
          warehouseId: r.warehouseId,
          vendorId: r.vendorId,
          restockRequestId: k === '' ? null : k,
          poNo: k === '' ? null : ((await this.poNos([k])).get(k) ?? null),
          receivingId: r.id,
          lines: ls.map((l) => ({ variantId: l.variantId, accepted: l.countedQty - l.damagedQty })),
        });
        for (const x of res.lines)
          await this.repo.setLineReceipt(tx, r.id, x.ref, res.receiptId, x.lineNo);
      }
      await this.repo.update(tx, r.id, {
        status: 'RECEIVED',
        confirmedAt: new Date(),
        confirmedBy: caller.userId,
        confirmKey: key,
        searchText: this.search([r.searchText, ...cnNos]),
      });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'receiving.confirmed',
        targetType: 'receiving',
        targetId: r.id,
        after: { cnNos },
      });
    });
    await this.bumpFor(id);
    return this.confirmView(caller, id, warnings);
  }

  private async confirmView(
    caller: Caller,
    id: string,
    warnings: { code: string; reason: string }[],
  ) {
    const r = await this.mustGet(caller, id, 'inventory.view');
    const receiptIds = [
      ...new Set(r.lines.map((l) => l.receiptId).filter((x): x is string => x !== null)),
    ];
    const [heads, lines, qBin, pos] = await Promise.all([
      this.deps.stockInbound.cnHeads(receiptIds),
      this.deps.stockInbound.cnLines(receiptIds),
      this.deps.storageService.quarantineBin(r.warehouseId),
      this.poNos(r.lines.map((l) => l.restockRequestId)),
    ]);
    return {
      receivingId: r.id,
      rcvNo: r.rcvNo,
      status: r.status,
      cns: heads.map((h) => {
        const ls = lines.filter((l) => l.receiptId === h.id);
        return {
          cnNo: h.cnNo,
          receiptId: h.id,
          poNo: h.restockRequestId === null ? null : (pos.get(h.restockRequestId) ?? null),
          accepted: ls.reduce((s, l) => s + l.pendingGrnQty + (l.grnAcceptedQty ?? 0), 0),
          damaged: ls.reduce((s, l) => s + l.rejectedUnpostedQty, 0),
          finalForGate: h.id === heads.at(-1)?.id,
        };
      }),
      quarantineBin: qBin,
      next: 'INSPECTION',
      ...(warnings.length === 0 ? {} : { warnings }),
    };
  }

  // ── void ──

  async void(caller: Caller, id: string, reason: string) {
    await this.deps.runInTransaction(async (tx) => {
      const r = await this.lockFor(tx, caller, id, 'inventory.receive');
      if (R.EDITABLE.has(r.status)) {
        await this.repo.update(tx, id, {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancelledBy: caller.userId,
          cancelReason: reason,
        });
      } else if (r.status === 'RECEIVED' || r.status === 'INSPECTED') {
        caller.access.require('receiving.grn', r.warehouseId);
        const receiptIds = [
          ...new Set(r.lines.map((l) => l.receiptId).filter((x): x is string => x !== null)),
        ];
        await this.deps.labelsService.consignmentVoided(tx, receiptIds);
        for (const rid of receiptIds) await this.deps.stockInbound.voidCn(tx, caller, rid, reason);
        await this.repo.update(tx, id, {
          status: 'VOID',
          cancelledAt: new Date(),
          cancelledBy: caller.userId,
          cancelReason: reason,
        });
      } else throw conflict('STOCK_ALREADY_MOVED', `The receiving is ${R.STATUS_LABEL[r.status]}`);
      const open = (await this.repo.variancesOf(id, tx)).filter(
        (v) => v.status === 'OPEN' || v.status === 'PENDING_APPROVAL',
      );
      for (const v of open) await this.repo.updateVariance(tx, v.id, { status: 'CANCELLED' });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'receiving.voided',
        targetType: 'receiving',
        targetId: id,
        before: { status: r.status },
        reason,
      });
    });
    await this.bumpFor(id);
    return this.detail(caller, id);
  }

  // ── inspection ──

  async inspection(caller: Caller, id: string) {
    const r = await this.mustGet(caller, id, 'inventory.view');
    const receiptIds = [
      ...new Set(r.lines.map((l) => l.receiptId).filter((x): x is string => x !== null)),
    ];
    const [lines, heads, s] = await Promise.all([
      this.deps.stockInbound.cnLines(receiptIds),
      this.deps.stockInbound.cnHeads(receiptIds),
      this.deps.stockSettings.raw(['receiving.sampling'], r.warehouseId),
    ]);
    const table =
      (s.get('receiving.sampling') as { upTo: number | null; sample: number }[] | undefined) ??
      R.DEFAULT_SAMPLING;
    const [variants, batches] = await Promise.all([
      this.deps.stockService.projection(lines.map((l) => l.variantId)),
      this.deps.stockService.batchFacts(lines.map((l) => l.batchId)),
    ]);
    const v = new Map(variants.map((x) => [x.variantId, x]));
    const b = new Map(batches.map((x) => [x.id, x]));
    const cn = new Map(heads.map((h) => [h.id, h.cnNo]));
    const saved = (r.inspectionChecks ?? []) as {
      code: string;
      passed: boolean;
      note?: string | null;
    }[];
    return {
      receivingId: r.id,
      rcvNo: r.rcvNo,
      status: r.status,
      inspectionNo: r.inspectionNo,
      result: r.inspectionResult,
      remarks: r.inspectionRemarks,
      checks: R.INSPECTION_CHECKS.map((code) => {
        const got = saved.find((c) => c.code === code);
        return {
          code,
          label: R.CHECK_LABEL[code],
          passed: got?.passed ?? null,
          note: got?.note ?? null,
        };
      }),
      lines: lines.map((l) => ({
        receiptId: l.receiptId,
        lineNo: l.lineNo,
        cnNo: cn.get(l.receiptId) ?? null,
        variantId: l.variantId,
        sku: v.get(l.variantId)?.sku ?? null,
        name: v.get(l.variantId)?.name ?? null,
        batchId: l.batchId,
        batchNo: b.get(l.batchId)?.batchNo ?? null,
        expiryDate: ymd(b.get(l.batchId)?.expiryDate ?? null),
        coa: b.get(l.batchId)?.certificateStatus ?? 'NONE',
        qualityState: b.get(l.batchId)?.qualityState ?? null,
        qcHoldQty: l.pendingGrnQty,
        rejectedQty: l.rejectedUnpostedQty,
        sampleSize: R.sampleSize(l.pendingGrnQty, table),
      })),
    };
  }

  async saveChecks(
    caller: Caller,
    id: string,
    b: {
      checks: { code: string; passed: boolean; note?: string | null }[];
      remarks?: string | null;
    },
  ) {
    await this.edit(caller, id, 'receiving.inspect', new Set(['RECEIVED']), async (tx) => {
      await this.repo.update(tx, id, {
        inspectionChecks: b.checks,
        inspectionRemarks: b.remarks ?? null,
      });
      return { action: 'receiving.inspection_saved', after: { checks: b.checks.length } };
    });
    return this.inspection(caller, id);
  }

  /** Per-line decision: accepted stays QC hold (pending GRN); hold → QUARANTINED (rejected). */
  async decide(
    caller: Caller,
    id: string,
    b: { lines: DecideLine[]; remarks?: string | null; recordVariance?: boolean },
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const r = await this.lockFor(tx, caller, id, 'receiving.inspect');
      if (r.status !== 'RECEIVED') throw this.state(r.status);
      const receiptIds = [
        ...new Set(r.lines.map((l) => l.receiptId).filter((x): x is string => x !== null)),
      ];
      const cnLines = (await this.deps.stockInbound.cnLines(receiptIds, tx)).filter(
        (l) => l.pendingGrnQty > 0,
      );
      const issues: { path: string; message: string }[] = [];
      for (const l of cnLines)
        if (!b.lines.some((x) => x.receiptId === l.receiptId && x.lineNo === l.lineNo))
          issues.push({ path: 'body.lines', message: `line ${l.lineNo} of a CN is not decided` });
      for (const [i, x] of b.lines.entries()) {
        const l = cnLines.find((c) => c.receiptId === x.receiptId && c.lineNo === x.lineNo);
        if (l === undefined)
          issues.push({
            path: `body.lines.${i}`,
            message: 'is not a CN line waiting for inspection',
          });
        else if (x.acceptedQty + x.holdQty !== l.pendingGrnQty)
          issues.push({
            path: `body.lines.${i}`,
            message: `accepted + hold must equal ${l.pendingGrnQty}`,
          });
        if (x.holdQty > 0 && (x.reasonCode ?? '') === '')
          issues.push({ path: `body.lines.${i}.reasonCode`, message: 'say why units are held' });
      }
      if (issues.length > 0) throw new ValidationError(issues);
      const qcNo = await this.deps.stockService.nextDocNo(tx, 'QC');
      for (const rid of receiptIds) {
        const holds = b.lines
          .filter((x) => x.receiptId === rid && x.holdQty > 0)
          .map((x) => ({ lineNo: x.lineNo, qty: x.holdQty }));
        if (holds.length > 0)
          await this.deps.stockInbound.inspectHold(
            tx,
            caller,
            rid,
            holds,
            qcNo,
            b.remarks ?? 'Inspection hold',
          );
      }
      if (b.recordVariance === true) {
        const prices = await this.prices(cnLines.map((l) => l.variantId));
        for (const x of b.lines.filter((y) => y.holdQty > 0)) {
          const l = cnLines.find((c) => c.receiptId === x.receiptId && c.lineNo === x.lineNo);
          const rl = r.lines.find(
            (y) => y.receiptId === x.receiptId && y.receiptLineNo === x.lineNo,
          );
          if (l === undefined || rl === undefined) continue;
          await this.repo.createVariance(tx, {
            varNo: await this.deps.stockService.nextDocNo(tx, 'VAR'),
            receivingId: r.id,
            warehouseId: r.warehouseId,
            vendorId: r.vendorId,
            lineNo: rl.lineNo,
            variantId: l.variantId,
            type: 'QUALITY',
            qty: x.holdQty,
            value: R.rupees(x.holdQty * (prices.get(l.variantId) ?? 0)),
            reasonCode: x.reasonCode ?? null,
            note: b.remarks ?? null,
            createdBy: caller.userId,
          });
        }
      }
      const result = R.inspectionResult(b.lines);
      await this.repo.update(tx, r.id, {
        status: 'INSPECTED',
        inspectionNo: qcNo,
        inspectionResult: result,
        inspectionRemarks: b.remarks ?? r.inspectionRemarks,
        inspectedAt: new Date(),
        inspectedBy: caller.userId,
        searchText: this.search([r.searchText, qcNo]),
      });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'receiving.inspected',
        targetType: 'receiving',
        targetId: r.id,
        after: { qcNo, result, held: b.lines.reduce((s, x) => s + x.holdQty, 0) },
      });
    });
    await this.bumpFor(id);
    return this.inspection(caller, id);
  }

  // ── verification + GRN ──

  async verification(caller: Caller, id: string) {
    const r = await this.mustGet(caller, id, 'inventory.view');
    const receiptIds = [
      ...new Set(r.lines.map((l) => l.receiptId).filter((x): x is string => x !== null)),
    ];
    const [cnLines, variants, pre] = await Promise.all([
      this.deps.stockInbound.cnLines(receiptIds),
      this.deps.stockService.projection(r.lines.map((l) => l.variantId)),
      this.prerequisites(r),
    ]);
    const v = new Map(variants.map((x) => [x.variantId, x]));
    return {
      receivingId: r.id,
      rcvNo: r.rcvNo,
      status: r.status,
      lines: r.lines.map((l) => {
        const c: CnLineRow | undefined = cnLines.find(
          (x) => x.receiptId === l.receiptId && x.lineNo === l.receiptLineNo,
        );
        return {
          lineNo: l.lineNo,
          sku: v.get(l.variantId)?.sku ?? null,
          name: v.get(l.variantId)?.name ?? null,
          batchNo: l.batchNo,
          expected: l.expectedQty,
          received: l.countedQty,
          rejected: c?.rejectedUnpostedQty ?? l.damagedQty,
          accepted: (c?.pendingGrnQty ?? 0) + (c?.grnAcceptedQty ?? 0),
          short: Math.max(0, l.expectedQty - l.countedQty),
          ownership: c?.ownerType ?? l.ownerType,
        };
      }),
      prerequisites: pre.items,
      canGenerateGrn: pre.blockers.length === 0 && r.status === 'INSPECTED',
      blockers: pre.blockers,
    };
  }

  private async prerequisites(r: ReceivingRow) {
    const vars = await this.repo.variancesOf(r.id);
    const openVars = vars.filter((v) => v.status === 'OPEN' || v.status === 'PENDING_APPROVAL');
    const docs =
      r.shipmentId === null
        ? {
            verified: r.challanNo === null ? 0 : 1,
            total: 1,
            complete: r.challanNo !== null,
            pendingLabel: r.challanNo === null ? 'Delivery challan' : 'Nothing pending',
          }
        : await this.deps.gateEntries.docsReady(r.shipmentId, r.warehouseId);
    const items = [
      {
        key: 'INSPECTION',
        label: 'Quality inspection',
        ref: r.inspectionNo,
        done: r.inspectionNo !== null,
        detail: r.inspectionResult ?? 'Not inspected',
      },
      {
        key: 'DOCUMENTS',
        label: 'Documents',
        ref: `${docs.verified}/${docs.total}`,
        done: docs.complete,
        detail: docs.pendingLabel,
      },
      {
        key: 'VARIANCE',
        label: 'Variance approval',
        ref: openVars.map((x) => x.varNo).join(', ') || null,
        done: openVars.length === 0,
        detail: openVars.length === 0 ? 'No open variances' : `${openVars.length} open`,
      },
    ];
    return { items, blockers: items.filter((i) => !i.done).map((i) => i.key) };
  }

  /** D-74 W8 release-check: the latest inspection of the receivings that brought a batch here. */
  async inspectionOfBatch(warehouseId: string, batchId: string) {
    const ids = await this.deps.stockInbound.receivingsOfBatch(warehouseId, batchId);
    const [r] = await this.repo.inspections(ids);
    return r === undefined
      ? null
      : {
          receivingId: r.id,
          rcvNo: r.rcvNo,
          qcNo: r.inspectionNo,
          result: r.inspectionResult,
          at: r.inspectedAt?.toISOString() ?? null,
          grnPosted: r.grnPostedAt !== null,
        };
  }

  /** One GRN per CN in one transaction; posts accounting stock; auto-release only when RELEASED. */
  async grn(caller: Caller, id: string, key: string) {
    const done = await this.repo.byKey('grnKey', key);
    if (done !== null) return this.grnView(caller, done.id);
    await this.deps.runInTransaction(async (tx) => {
      const r = await this.lockFor(tx, caller, id, 'receiving.grn');
      if (r.status !== 'INSPECTED') throw this.state(r.status);
      const pre = await this.prerequisites(r);
      if (pre.blockers.length > 0)
        throw conflict('GRN_BLOCKED', 'Clear the prerequisites before the GRN', {
          blockers: pre.blockers,
        });
      const receiptIds = [
        ...new Set(r.lines.map((l) => l.receiptId).filter((x): x is string => x !== null)),
      ];
      const heads = (await this.deps.stockInbound.cnHeads(receiptIds, tx)).filter(
        (h) => h.voidedAt === null,
      );
      const pos = await this.poNos(heads.map((h) => h.restockRequestId));
      const grns = [];
      for (const h of heads) {
        const grnNo = await this.deps.stockService.nextDocNo(tx, 'GRN');
        const res = await this.deps.stockInbound.postGrn(tx, caller, h.id, grnNo);
        // D-74 W8: lines that get no labels go to put-away now (labelled lines at label completion).
        await this.deps.floorPutaway.createForReceipt(tx, h.id, 'GRN', caller.userId);
        grns.push({
          grnNo,
          cnNo: h.cnNo,
          receiptId: h.id,
          poNo: h.restockRequestId === null ? null : (pos.get(h.restockRequestId) ?? null),
          acceptedUnits: res.lines.reduce((s, l) => s + l.accepted, 0),
        });
      }
      const at = new Date();
      await this.repo.update(tx, r.id, {
        status: 'GRN_POSTED',
        grnPostedAt: at,
        grnPostedBy: caller.userId,
        grnKey: key,
        searchText: this.search([r.searchText, ...grns.map((g) => g.grnNo)]),
      });
      await emitWarehouseEvent(
        tx,
        'warehouse.grn_posted.v1',
        {
          receivingId: r.id,
          rcvNo: r.rcvNo,
          warehouseId: r.warehouseId,
          vendorId: r.vendorId,
          grns,
          postedAt: at.toISOString(),
        },
        caller.requestId,
      );
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'receiving.grn_posted',
        targetType: 'receiving',
        targetId: r.id,
        after: { grns: grns.map((g) => g.grnNo) },
      });
    });
    await this.bumpFor(id);
    return this.grnView(caller, id);
  }

  private async grnView(caller: Caller, id: string) {
    const r = await this.mustGet(caller, id, 'inventory.view');
    const receiptIds = [
      ...new Set(r.lines.map((l) => l.receiptId).filter((x): x is string => x !== null)),
    ];
    const [heads, lines, pos] = await Promise.all([
      this.deps.stockInbound.cnHeads(receiptIds),
      this.deps.stockInbound.cnLines(receiptIds),
      this.poNos(r.lines.map((l) => l.restockRequestId)),
    ]);
    return {
      receivingId: r.id,
      rcvNo: r.rcvNo,
      status: r.status,
      grnPostedAt: r.grnPostedAt?.toISOString() ?? null,
      grns: heads
        .filter((h) => h.grnNo !== null)
        .map((h) => ({
          grnNo: h.grnNo,
          cnNo: h.cnNo,
          receiptId: h.id,
          poNo: h.restockRequestId === null ? null : (pos.get(h.restockRequestId) ?? null),
          acceptedUnits: lines
            .filter((l) => l.receiptId === h.id)
            .reduce((s, l) => s + (l.grnAcceptedQty ?? 0), 0),
        })),
      next: 'LABELS',
    };
  }

  async grnPdf(caller: Caller, id: string) {
    const r = await this.mustGet(caller, id, 'inventory.view');
    if (r.status !== 'GRN_POSTED') throw this.state(r.status);
    const receiptIds = [
      ...new Set(r.lines.map((l) => l.receiptId).filter((x): x is string => x !== null)),
    ];
    const [heads, lines] = await Promise.all([
      this.deps.stockInbound.cnHeads(receiptIds),
      this.deps.stockInbound.cnLines(receiptIds),
    ]);
    const [variants, batches] = await Promise.all([
      this.deps.stockService.projection(lines.map((l) => l.variantId)),
      this.deps.stockService.batchFacts(lines.map((l) => l.batchId)),
    ]);
    const v = new Map(variants.map((x) => [x.variantId, x]));
    const b = new Map(batches.map((x) => [x.id, x]));
    const cn = new Map(heads.map((h) => [h.id, h]));
    return {
      name: heads.map((h) => h.grnNo).join('_') || r.rcvNo,
      file: await renderDocPdf({
        kicker: 'Goods receipt note',
        title: heads
          .map((h) => h.grnNo)
          .filter(Boolean)
          .join(', '),
        subtitle: `${r.rcvNo} · ${r.vendorName ?? 'Vendor'}${r.challanNo === null ? '' : ` · challan ${r.challanNo}`}`,
        facts: [
          ['Receiving', r.rcvNo],
          ['PO', r.poNo],
          ['Gate entry', r.gateEntryNo],
          ['Vehicle', r.vehicleRegNo],
          ['Inspection', `${r.inspectionNo ?? '—'} · ${r.inspectionResult ?? '—'}`],
          ['Posted', r.grnPostedAt?.toISOString().slice(0, 16).replace('T', ' ') ?? null],
        ],
        columns: [
          { label: 'GRN / CN', width: 110 },
          { label: 'SKU', width: 90 },
          { label: 'Product', width: 150 },
          { label: 'Batch', width: 70 },
          { label: 'Accepted', width: 50, align: 'right' },
          { label: 'Rejected', width: 50, align: 'right' },
        ],
        rows: lines.map((l) => [
          `${cn.get(l.receiptId)?.grnNo ?? ''} / ${cn.get(l.receiptId)?.cnNo ?? ''}`,
          v.get(l.variantId)?.sku,
          v.get(l.variantId)?.name,
          b.get(l.batchId)?.batchNo,
          l.grnAcceptedQty ?? 0,
          l.rejectedUnpostedQty,
        ]),
        footer:
          'Accepted quantities are posted to accounting stock. Rejected stock stays quarantined until disposal.',
        at: r.grnPostedAt ?? new Date(),
      }),
    };
  }

  // ── helpers ──

  /** Prices in paise (selling price else MRP) for variance / debit-note values. */
  async prices(variantIds: readonly string[]): Promise<Map<string, number>> {
    const rows = await this.deps.stockService.projection(variantIds);
    return new Map(
      rows.map((v) => [v.variantId, R.toPaise((v.sellingPrice ?? v.mrp ?? 0).toString())]),
    );
  }

  private async syncVariances(
    tx: Tx,
    caller: Caller,
    r: ReceivingRow,
    lines: readonly LineInsert[],
  ) {
    const existing = await this.repo.variancesOf(r.id, tx);
    const prices = await this.prices(lines.map((l) => l.variantId));
    const seen = new Set<string>();
    for (const l of lines) {
      const want = R.varianceOf({
        lineNo: l.lineNo,
        planned: l.restockRequestId !== null && l.restockRequestId !== undefined,
        expectedQty: l.expectedQty ?? 0,
        countedQty: l.countedQty ?? 0,
        damagedQty: l.damagedQty ?? 0,
      });
      for (const w of want) {
        seen.add(`${l.lineNo}|${w.type}`);
        const value = R.rupees(w.qty * (prices.get(l.variantId) ?? 0));
        const old = existing.find((x) => x.lineNo === l.lineNo && x.type === w.type);
        if (old === undefined)
          await this.repo.createVariance(tx, {
            varNo: await this.deps.stockService.nextDocNo(tx, 'VAR'),
            receivingId: r.id,
            warehouseId: r.warehouseId,
            vendorId: r.vendorId,
            lineNo: l.lineNo,
            variantId: l.variantId,
            type: w.type,
            qty: w.qty,
            value,
            createdBy: caller.userId,
          });
        else if (old.qty !== w.qty || old.status === 'CANCELLED')
          await this.repo.updateVariance(tx, old.id, {
            qty: w.qty,
            value,
            variantId: l.variantId,
            status: 'OPEN',
            submittedAt: null,
            submittedBy: null,
            requiredPermission: null,
            approvalTier: null,
          });
      }
    }
    for (const x of existing)
      if (
        x.type !== 'QUALITY' &&
        !seen.has(`${x.lineNo}|${x.type}`) &&
        (x.status === 'OPEN' || x.status === 'PENDING_APPROVAL')
      )
        await this.repo.updateVariance(tx, x.id, { status: 'CANCELLED' });
  }

  private async checkPos(r: ReceivingRow, lines: readonly LineInput[]) {
    const ids = [
      ...new Set(
        lines.map((l) => l.restockRequestId).filter((x): x is string => typeof x === 'string'),
      ),
    ];
    for (const pid of ids) {
      const po = await this.deps.restockService.procurement(pid);
      if (
        po?.type !== 'PROCUREMENT' ||
        po.destWarehouseId !== r.warehouseId ||
        !['APPROVED', 'PARTIALLY_RECEIVED'].includes(po.status) ||
        (r.vendorId !== null && po.vendorId !== r.vendorId)
      )
        throw new ValidationError([
          {
            path: 'body.lines.restockRequestId',
            message: `${pid} is not an open PO of this vendor here`,
          },
        ]);
    }
  }

  private async openPo(id: string, warehouseId: string) {
    const po = await this.deps.restockService.procurement(id);
    if (
      po?.type !== 'PROCUREMENT' ||
      po.destWarehouseId !== warehouseId ||
      !['APPROVED', 'PARTIALLY_RECEIVED'].includes(po.status)
    )
      throw new ValidationError([
        { path: 'body.restockRequestId', message: 'is not an open PO of this warehouse' },
      ]);
    return po;
  }

  private async poNos(ids: readonly (string | null)[]): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    for (const id of new Set(ids.filter((x): x is string => x !== null))) {
      const po = await this.deps.restockService.procurement(id);
      out.set(id, po?.poNo ?? po?.requestNo ?? null);
    }
    return out;
  }

  /** Vendor barcode / GTIN / GS1 / SKU → variant (+ batch from GS1). Labels add unit QR later. */
  async resolveCode(
    code: string,
  ): Promise<{ variantId: string; batchNo: string | null; expiry: string | null } | null> {
    const raw = code.trim();
    const mapped = await this.deps.labelsService.mappedVariant(raw);
    if (mapped !== null) return { variantId: mapped.variantId, batchNo: null, expiry: null };
    const gs1 = R.parseGs1(raw);
    const barcodes = gs1 === null ? [raw] : R.gtinForms(gs1.gtin);
    const v = await this.deps.stockService.variantByCode(barcodes, raw.toUpperCase());
    return v === null
      ? null
      : { variantId: v.variantId, batchNo: gs1?.batchNo ?? null, expiry: gs1?.expiry ?? null };
  }

  private search(parts: readonly (string | null | undefined)[]) {
    return parts
      .filter((p): p is string => typeof p === 'string' && p !== '')
      .join(' ')
      .toLowerCase()
      .slice(0, 400);
  }

  private state(status: string) {
    return conflict(
      'INVALID_STATE',
      `The receiving is ${(R.STATUS_LABEL as Record<string, string | undefined>)[status] ?? status}`,
      { status },
    );
  }

  private async mustGet(caller: Caller, id: string, key: string): Promise<ReceivingRow> {
    const r = await this.repo.get(id);
    if (r === null || !caller.access.can('inventory.view', r.warehouseId))
      throw new NotFoundError('Receiving');
    caller.access.require(key, r.warehouseId);
    return r;
  }

  private async lockFor(tx: Tx, caller: Caller, id: string, key: string): Promise<ReceivingRow> {
    const r = await this.repo.lock(tx, id);
    if (r === null || !caller.access.can('inventory.view', r.warehouseId))
      throw new NotFoundError('Receiving');
    caller.access.require(key, r.warehouseId);
    return r;
  }

  /** Invalidates the inbound overview cache (gate version) after a receiving write; never fails the call. */
  private async bumpFor(id: string): Promise<void> {
    const r = await this.repo.get(id);
    if (r !== null) await bumpGateVersion(this.deps.redis, r.warehouseId).catch(() => undefined);
  }

  /** Lock + status check + one audit row. `fn` returns null to skip the audit (idempotent no-op). */
  private async edit(
    caller: Caller,
    id: string,
    key: string,
    allowed: ReadonlySet<string>,
    fn: (tx: Tx, r: ReceivingRow) => Promise<{ action: string; after: object } | null>,
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const r = await this.lockFor(tx, caller, id, key);
      if (!allowed.has(r.status)) throw this.state(r.status);
      const a = await fn(tx, r);
      if (a !== null)
        await this.deps.auditService.record(tx, actorOf(caller), {
          action: a.action,
          targetType: 'receiving',
          targetId: id,
          after: a.after,
        });
    });
    await this.bumpFor(id);
  }
}
