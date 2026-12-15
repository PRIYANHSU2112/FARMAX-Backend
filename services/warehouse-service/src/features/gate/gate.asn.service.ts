import { NotFoundError, ValidationError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import { num } from '../../middleware/http.js';
import { type Paging, decodeCursor, offsetOf, toPageResult } from '../../middleware/paging.js';
import { dayBounds, localTime } from '../../middleware/time.js';
import { isOverlapViolation } from '../docks/index.js';
import type { WarehouseRecord } from '../warehouses/index.js';
import type { AsnRow } from './gate.registers.repository.js';
import {
  ASN_HOLD_REASONS,
  GATE_DOC_OF,
  type VendorDocType,
  formatRegNo,
  maskMobile,
  normalizeRegNo,
} from './gate.rules.js';
import type { DocumentInput } from './gate.shipments.service.js';
import { conflict, isDuplicate } from './gate.support.js';

export interface AsnInput {
  warehouseId: string;
  vendorId: string;
  vendorAsnRef: string;
  restockRequestId?: string | null;
  vehicleRegNo?: string | null;
  etaAt: string;
  declaredNetKg?: number | null;
  notes?: string | null;
  /** D-74 W5.02 transport header. */
  transportType?: string | null;
  carrierName?: string | null;
  is3pl?: boolean;
  driverName?: string | null;
  driverMobile?: string | null;
  sourceLocation?: string | null;
  lines: {
    variantId: string;
    qty: number;
    declaredNetKg?: number | null;
    uom?: string | null;
    ownerType?: 'FARMX' | 'SOR' | 'JIT' | null;
    description?: string | null;
  }[];
  /** D-79 P6: the vendor's papers for this dispatch (vendor portal only), PENDING gate documents. */
  documents?: {
    type: VendorDocType;
    docNo?: string | null;
    validUntil?: string | null;
    fileKey: string;
    fileName: string;
    size: number;
    mime: string;
  }[];
}

export interface ConvertInput {
  lines?: { lineNo: number; qty: number }[];
  vehicleRegNo?: string | null;
  transportType?: string;
  etaAt?: string;
  dockDoorId?: string | null;
  plannedDriverName?: string | null;
  plannedDriverMobile?: string | null;
}

interface MatchIssue {
  code: 'VENDOR_MISMATCH' | 'SKU_NOT_ON_PO' | 'OVER_PO_QTY' | 'PO_NOT_OPEN' | 'NO_PO';
  message: string;
  variantId?: string;
}

const STATUS_LABEL: Record<string, string> = {
  RECEIVED: 'Received',
  PENDING: 'Pending',
  MATCHED: 'Matched',
  UNMATCHED: 'Unmatched',
  PARTIALLY_CONVERTED: 'Partly converted',
  CONVERTED: 'Converted',
  CANCELLED: 'Cancelled',
};
const ACTION: Record<string, string> = {
  RECEIVED: 'MATCH_PO',
  PENDING: 'REVIEW',
  MATCHED: 'REVIEW',
  UNMATCHED: 'MATCH_PO',
  PARTIALLY_CONVERTED: 'SHIPMENT',
  CONVERTED: 'SHIPMENT',
  CANCELLED: 'VIEW',
};

/** D-78 list tabs → statuses (ON_HOLD is the hold flag, ALL is no filter). */
export const ASN_TABS = {
  ASN_SUBMITTED: ['RECEIVED'],
  UNDER_VERIFICATION: ['PENDING', 'UNMATCHED'],
  VERIFIED: ['MATCHED'],
  EXPECTED: ['PARTIALLY_CONVERTED', 'CONVERTED'],
} as const;
export type AsnTab = keyof typeof ASN_TABS | 'ALL' | 'ON_HOLD';

const DOC_STATE_LABEL = {
  DOCS_PENDING: 'Docs pending',
  LR_PENDING: 'LR pending',
  IN_TRANSIT: 'In transit',
  READY: 'Ready',
} as const;
/** Minimum gap between two reminders about the same ASN / PO. */
const REMINDER_GAP_MS = 30 * 60_000;
const CLOSED = ['CANCELLED', 'CONVERTED'];

type Fact = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v : null);
/** Timeline text of an ASN audit row (D-78 N04). */
const TIMELINE: Record<string, (after: Fact) => string> = {
  'gate.asn_received': (a) =>
    a.source === 'VENDOR_API' ? 'ASN submitted by the vendor' : 'ASN recorded',
  'gate.asn_matched': (a) => (a.result === 'MATCHED' ? 'PO matched' : 'PO match failed'),
  'gate.asn_document_requested': (a) =>
    `${(str(a.docType) ?? 'Document').replaceAll('_', ' ')} requested`,
  'gate.asn_document_attached': (a) =>
    `${(str(a.docType) ?? 'Document').replaceAll('_', ' ')} attached`,
  'gate.asn_linked': () => 'Linked to a shipment',
  'gate.asn_converted': () => 'Shipment created',
  'gate.asn_reminder_sent': () => 'Reminder sent to the vendor',
  'gate.asn_held': () => 'Placed on hold',
  'gate.asn_hold_released': () => 'Hold released',
  'gate.asn_correction_requested': () => 'Correction requested from the vendor',
};

/**
 * Vendor ASN (W5.12, D-62): staff entry now, vendor portal / EDI later (internal API, idempotent
 * on vendor + ASN ref). Matching locks the PO (approved procurement request) and checks vendor,
 * SKUs and the open quantity; conversion locks the ASN and turns all or part of it into one
 * inbound shipment per truck (split consignments).
 */
export class GateAsnService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'gateRegistersRepository'
      | 'gateSupport'
      | 'gateShipments'
      | 'stockService'
      | 'restockService'
      | 'runInTransaction'
      | 'gateRepository'
      | 'auditService'
      | 'authClient'
    >,
  ) {}

  private get repo() {
    return this.deps.gateRegistersRepository;
  }
  private get support() {
    return this.deps.gateSupport;
  }

  /** `hasLr`: an LR copy is on file (see `asnsWithLr`). */
  private view(a: AsnRow, w: Pick<WarehouseRecord, 'timezone'>, hasLr = false) {
    const expectedUnits = a.lines.reduce((n, l) => n + l.qty, 0);
    const converted = a.lines.reduce((n, l) => n + l.convertedQty, 0);
    const issues = (a.matchIssues ?? []) as unknown as MatchIssue[];
    const onHold = a.holdAt !== null;
    // D-78: "Verified" = matched to its PO, documents in, not on hold.
    const verified = a.status === 'MATCHED' && !a.awaitingDocuments && !onHold;
    const documentState: keyof typeof DOC_STATE_LABEL = a.awaitingDocuments
      ? 'DOCS_PENDING'
      : a.is3pl && !hasLr
        ? 'LR_PENDING'
        : a.status === 'CONVERTED' || a.status === 'PARTIALLY_CONVERTED'
          ? 'IN_TRANSIT'
          : 'READY';
    return {
      id: a.id,
      asnRef: a.vendorAsnRef,
      warehouseId: a.warehouseId,
      vendor: { id: a.vendorId, name: a.vendorName },
      restockRequestId: a.restockRequestId,
      poRef: a.restockRequestNo,
      vehicleRegNo: a.vehicleRegNo,
      vehicleDisplay: a.vehicleRegNo === null ? null : formatRegNo(a.vehicleRegNo),
      etaAt: a.etaAt.toISOString(),
      arrivalWindow: `${a.etaAt.toISOString().slice(0, 10)} · ${localTime(a.etaAt, w.timezone)}`,
      expectedUnits,
      convertedUnits: converted,
      declaredNetKg: a.declaredNetKg === null ? null : num(a.declaredNetKg),
      dockBookingId: a.dockBookingId,
      status: a.status,
      statusLabel: verified ? 'Verified' : (STATUS_LABEL[a.status] ?? a.status),
      action: ACTION[a.status] ?? 'VIEW',
      verified,
      documentState,
      documentStateLabel: DOC_STATE_LABEL[documentState],
      hold: {
        active: onHold,
        reason: a.holdReason,
        reasonLabel:
          a.holdReason === null
            ? null
            : ((ASN_HOLD_REASONS as Record<string, string | undefined>)[a.holdReason] ?? a.holdReason),
        note: a.holdNote,
        at: a.holdAt?.toISOString() ?? null,
        by: a.holdBy,
      },
      // The vendor channel (portal / e-mail delivery) is Future: the reminder is recorded only.
      reminder: {
        lastAt: a.lastReminderAt?.toISOString() ?? null,
        count: a.reminderCount,
        delivery: 'NOT_AVAILABLE' as const,
      },
      correction:
        a.correctionRequestedAt === null
          ? null
          : { requestedAt: a.correctionRequestedAt.toISOString(), note: a.correctionNote },
      source: a.source,
      notes: a.notes,
      // D-74 W5.02 / W5.12 review header
      expectedUnitsLabel: `${String(expectedUnits)} units`,
      arrivalLabel: `${a.etaAt.toISOString().slice(0, 10)} · ${localTime(a.etaAt, w.timezone)}`,
      dock: { bookingId: a.dockBookingId, code: null, slot: null },
      transportType: a.transportType,
      carrierName: a.carrierName,
      is3pl: a.is3pl,
      driverName: a.driverName,
      driverMobileMasked: maskMobile(a.driverMobile),
      sourceLocation: a.sourceLocation,
      destination: { warehouseId: a.warehouseId },
      submittedBy: a.createdBy,
      submittedAt: a.createdAt.toISOString(),
      awaitingDocuments: a.awaitingDocuments,
      matchIssues: issues,
      matchBanner:
        a.status === 'MATCHED' || a.status === 'PARTIALLY_CONVERTED' || a.status === 'CONVERTED'
          ? {
              tone: 'success',
              title: 'PO match successful',
              text: 'Confirm quantities, vehicle and applicable documents before creating shipment.',
            }
          : a.status === 'UNMATCHED'
            ? {
                tone: 'danger',
                title: 'PO match failed',
                text: issues.map((i) => i.message).join(' · '),
              }
            : {
                tone: 'warning',
                title: 'Not matched yet',
                text: 'Link the purchase order to validate this ASN.',
              },
      lines: a.lines.map((l) => ({
        lineNo: l.lineNo,
        variantId: l.variantId,
        sku: l.sku,
        name: l.name,
        packLabel: l.packLabel,
        qty: l.qty,
        convertedQty: l.convertedQty,
        remainingQty: l.qty - l.convertedQty,
        declaredNetKg: l.declaredNetKg === null ? null : num(l.declaredNetKg),
        uom: l.uom,
        ownerType: l.ownerType,
        ownerLabel: l.ownerType === null ? null : l.ownerType === 'SOR' ? 'SOR' : 'Purchase',
        consignmentNo: a.restockRequestNo,
        description: l.description,
      })),
      version: a.version,
      createdAt: a.createdAt.toISOString(),
    };
  }

  async summary(caller: Caller, warehouseId: string, date?: string) {
    const w = await this.support.warehouse(caller, warehouseId, 'gate.view');
    const d = date ?? this.support.today(w).date;
    const b = dayBounds(d, w.timezone);
    const [m, verified] = await Promise.all([
      this.repo.asnCounts(w.id, b.from, b.to),
      this.repo.verifiedAsnCount(w.id, b.from, b.to),
    ]);
    const n = (...s: string[]) => s.reduce((x, k) => x + (m.get(k) ?? 0), 0);
    return {
      date: d,
      received: { value: n(...Object.keys(STATUS_LABEL)), caption: 'Today' },
      matched: { value: n('MATCHED'), caption: 'PO validated' },
      verified: { value: verified, caption: 'Ready for gate entry' },
      unmatched: { value: n('UNMATCHED', 'PENDING', 'RECEIVED'), caption: 'Review required' },
      converted: { value: n('CONVERTED', 'PARTIALLY_CONVERTED'), caption: 'Shipment created' },
    };
  }

  async list(
    caller: Caller,
    q: {
      warehouseId: string;
      status?: string;
      tab?: AsnTab;
      q?: string;
      from?: string;
      to?: string;
    },
    p: Paging,
  ) {
    const w = await this.support.warehouse(caller, q.warehouseId, 'gate.view');
    const offset = offsetOf(p);
    const c = offset === null ? decodeCursor(p.cursor) : null;
    const after = c === null ? null : { at: new Date(String(c[0])), id: String(c[1]) };
    const tab = q.tab ?? 'ALL';
    const filters = {
      warehouseId: w.id,
      ...(q.status === undefined ? {} : { status: q.status }),
      ...(tab === 'ALL' ? {} : tab === 'ON_HOLD' ? { onHold: true } : { statuses: ASN_TABS[tab] }),
      ...(q.q === undefined ? {} : { q: q.q }),
      ...(q.from === undefined ? {} : { from: dayBounds(q.from, w.timezone).from }),
      ...(q.to === undefined ? {} : { to: dayBounds(q.to, w.timezone).to }),
    };
    const [rows, total] = await Promise.all([
      this.repo.listAsns(filters, after, p.limit, offset),
      offset === null ? undefined : this.repo.countAsns(filters),
    ]);
    const page = toPageResult(rows, p, (r) => [r.createdAt.toISOString(), r.id], total);
    const lr = await this.repo.asnsWithLr(page.items.filter((a) => a.is3pl).map((a) => a.id));
    return { ...page, items: page.items.map((a) => this.view(a, w, lr.has(a.id))) };
  }

  /** One ASN as the API shows it (LR lookup only for a 3PL consignment). */
  private async one(a: AsnRow, w: Pick<WarehouseRecord, 'timezone'>) {
    return this.view(a, w, a.is3pl && (await this.repo.asnsWithLr([a.id])).has(a.id));
  }

  async get(caller: Caller, id: string) {
    const a = await this.repo.asn(id);
    if (a === null) throw new NotFoundError('ASN');
    const w = await this.support.warehouse(caller, a.warehouseId, 'gate.view');
    return this.one(a, w);
  }

  // ── D-78: timeline, vendor reminder, hold before arrival, correction request ──

  /** N04: the ASN's audit trail, oldest first, with who did it and the next step. */
  async timeline(caller: Caller, id: string) {
    const a = await this.repo.asn(id);
    if (a === null) throw new NotFoundError('ASN');
    await this.support.warehouse(caller, a.warehouseId, 'gate.view');
    const rows = (await this.deps.auditService.forTargets([id], null, 200))
      .filter((r) => r.targetType === 'asn')
      .reverse();
    const names = await this.deps.authClient
      .contacts(rows.flatMap((r) => (r.actorUserId === null ? [] : [r.actorUserId])))
      .catch(() => new Map<string, { fullName: string }>());
    const onHold = a.holdAt !== null;
    const next = onHold
      ? 'Release the hold'
      : a.correctionRequestedAt !== null
        ? 'Wait for the vendor correction, then match the PO again'
        : a.status === 'RECEIVED' || a.status === 'UNMATCHED' || a.status === 'PENDING'
          ? 'Match the ASN to its purchase order'
          : a.status === 'MATCHED'
            ? a.awaitingDocuments
              ? 'Collect the pending documents'
              : 'Create the inbound shipment'
            : a.status === 'PARTIALLY_CONVERTED'
              ? 'Create a shipment for the remaining lines'
              : a.status === 'CONVERTED'
                ? 'Record arrival at the gate'
                : null;
    return {
      asnId: a.id,
      asnRef: a.vendorAsnRef,
      items: rows.map((r) => {
        const after = (r.after ?? {}) as Fact;
        return {
          id: r.id,
          type: r.action.replace('gate.asn_', '').toUpperCase(),
          label: TIMELINE[r.action]?.(after) ?? r.action,
          at: r.createdAt.toISOString(),
          by:
            r.actorUserId === null
              ? null
              : { id: r.actorUserId, name: names.get(r.actorUserId)?.fullName ?? null },
          note: r.reason ?? str(after.note),
        };
      }),
      next: next === null ? null : { label: next, deepLink: `/gate/asns/${a.id}` },
    };
  }

  /** Locks the ASN, refuses a closed one, runs `change`, then returns the fresh view. */
  private async mutate(
    caller: Caller,
    id: string,
    key: string,
    change: (tx: Tx, a: AsnRow) => Promise<void>,
  ) {
    const a0 = await this.repo.asn(id);
    if (a0 === null) throw new NotFoundError('ASN');
    const w = await this.support.warehouse(caller, a0.warehouseId, key);
    await this.deps.runInTransaction(async (tx) => {
      const a = await this.repo.lockAsn(tx, id);
      if (a === null) throw new NotFoundError('ASN');
      if (CLOSED.includes(a.status))
        throw conflict('STALE_STATE', `The ASN is ${a.status.toLowerCase()}`, { status: a.status });
      await change(tx, a);
    });
    await this.support.bump(w.id);
    return this.get(caller, id);
  }

  /**
   * N30: reminder to the vendor about an ASN (pending documents, correction). Recorded with its
   * channel and message; delivery itself (vendor portal / e-mail) is Future.
   */
  remind(caller: Caller, id: string, input: { channel: string; message?: string | null }) {
    return this.mutate(caller, id, 'gate.operate', async (tx, a) => {
      const now = new Date();
      if (a.lastReminderAt !== null && now.getTime() - a.lastReminderAt.getTime() < REMINDER_GAP_MS)
        throw conflict('REMINDER_TOO_SOON', 'A reminder was sent in the last 30 minutes', {
          lastReminderAt: a.lastReminderAt.toISOString(),
        });
      await this.repo.updateAsn(tx, id, { lastReminderAt: now, reminderCount: { increment: 1 } });
      await this.support.audit(
        tx,
        caller,
        'gate.asn_reminder_sent',
        'asn',
        id,
        { channel: input.channel, vendorId: a.vendorId },
        null,
        input.message ?? null,
      );
    });
  }

  /**
   * Figma E03: reminder to the vendor of an open PO that has no ASN yet. Nothing to update on the
   * PO (restock owns it): the audit row is the record and the 30-minute guard reads it back.
   */
  async remindPurchaseOrder(
    caller: Caller,
    input: { warehouseId: string; restockRequestId: string; channel: string; message?: string | null },
  ) {
    const w = await this.support.warehouse(caller, input.warehouseId, 'gate.operate');
    const sentAt = await this.deps.runInTransaction(async (tx) => {
      const po = await this.deps.restockService.lockProcurement(tx, input.restockRequestId);
      if (po?.type !== 'PROCUREMENT' || po.destWarehouseId !== w.id)
        throw new ValidationError([
          { path: 'body.restockRequestId', message: 'is not a purchase order of this warehouse' },
        ]);
      if (po.status !== 'APPROVED' && po.status !== 'PARTIALLY_RECEIVED')
        throw conflict('PO_NOT_OPEN', `${po.requestNo} is not approved / open`, { status: po.status });
      const last = (await this.deps.auditService.forTargets([po.id], null, 50)).find(
        (r) => r.action === 'gate.asn_reminder_sent',
      );
      const now = new Date();
      if (last !== undefined && now.getTime() - last.createdAt.getTime() < REMINDER_GAP_MS)
        throw conflict('REMINDER_TOO_SOON', 'A reminder was sent in the last 30 minutes', {
          lastReminderAt: last.createdAt.toISOString(),
        });
      await this.support.audit(
        tx,
        caller,
        'gate.asn_reminder_sent',
        'restock_request',
        po.id,
        { channel: input.channel, vendorId: po.vendorId, poNo: po.requestNo },
        null,
        input.message ?? null,
      );
      return { at: now, poNo: po.requestNo, vendorId: po.vendorId };
    });
    return {
      restockRequestId: input.restockRequestId,
      poNo: sentAt.poNo,
      vendorId: sentAt.vendorId,
      channel: input.channel,
      sentAt: sentAt.at.toISOString(),
      delivery: 'NOT_AVAILABLE' as const,
    };
  }

  /** N31: hold an ASN before arrival (no shipment can be made from it until released). */
  hold(caller: Caller, id: string, input: { reasonCode: string; note?: string | null }) {
    return this.mutate(caller, id, 'gate.approve', async (tx, a) => {
      if (a.holdAt !== null) throw conflict('ALREADY_ON_HOLD', 'The ASN is already on hold');
      await this.repo.updateAsn(tx, id, {
        holdReason: input.reasonCode,
        holdNote: input.note ?? null,
        holdAt: new Date(),
        holdBy: caller.userId,
      });
      await this.support.audit(
        tx,
        caller,
        'gate.asn_held',
        'asn',
        id,
        { reasonCode: input.reasonCode },
        null,
        input.note ?? null,
      );
    });
  }

  /** N32: release the hold (the audit trail keeps who held it and why). */
  releaseHold(caller: Caller, id: string, note: string | null) {
    return this.mutate(caller, id, 'gate.approve', async (tx, a) => {
      if (a.holdAt === null) throw conflict('NOT_ON_HOLD', 'The ASN is not on hold');
      await this.repo.updateAsn(tx, id, {
        holdReason: null,
        holdNote: null,
        holdAt: null,
        holdBy: null,
      });
      await this.support.audit(
        tx,
        caller,
        'gate.asn_hold_released',
        'asn',
        id,
        { reasonCode: a.holdReason },
        null,
        note,
      );
    });
  }

  /**
   * N33: ask the vendor to correct the ASN. Blocks conversion until the ASN is matched again
   * (the vendor channel is Future: staff re-match after the vendor confirms).
   */
  requestCorrection(caller: Caller, id: string, input: { note: string; fields?: string[] }) {
    return this.mutate(caller, id, 'gate.operate', async (tx) => {
      await this.repo.updateAsn(tx, id, {
        correctionRequestedAt: new Date(),
        correctionNote: input.note,
      });
      await this.support.audit(
        tx,
        caller,
        'gate.asn_correction_requested',
        'asn',
        id,
        { fields: input.fields ?? [] },
        null,
        input.note,
      );
    });
  }

  /**
   * Match against the PO in the caller's transaction (PO row FOR UPDATE): vendor, SKUs and open
   * quantity (other shipments / ASNs excluded from this ASN's own qty).
   */
  private async matchInTx(
    tx: Tx,
    a: AsnRow,
    restockRequestId: string,
  ): Promise<{ issues: MatchIssue[]; poNo: string | null }> {
    const po = await this.deps.restockService.lockProcurement(tx, restockRequestId);
    if (po?.type !== 'PROCUREMENT' || po.destWarehouseId !== a.warehouseId)
      throw new ValidationError([
        {
          path: 'body.restockRequestId',
          message: 'is not a procurement request (PO) of this warehouse',
        },
      ]);
    const issues: MatchIssue[] = [];
    if (po.status !== 'APPROVED' && po.status !== 'PARTIALLY_RECEIVED')
      issues.push({ code: 'PO_NOT_OPEN', message: `${po.requestNo} is not approved / open` });
    if (po.vendorId !== null && po.vendorId !== a.vendorId)
      issues.push({ code: 'VENDOR_MISMATCH', message: 'The PO belongs to another vendor' });
    const remaining = await this.deps.gateShipments.poRemaining(tx, po, { asnId: a.id });
    const want = new Map<string, number>();
    for (const l of a.lines)
      want.set(l.variantId, (want.get(l.variantId) ?? 0) + l.qty - l.convertedQty);
    for (const [variantId, qty] of want) {
      const r = remaining.get(variantId);
      const name = a.lines.find((l) => l.variantId === variantId)?.sku ?? variantId;
      if (r === undefined)
        issues.push({
          code: 'SKU_NOT_ON_PO',
          variantId,
          message: `${name} is not on ${po.requestNo}`,
        });
      else if (qty > r.remaining)
        issues.push({
          code: 'OVER_PO_QTY',
          variantId,
          message: `${name}: ${String(qty)} exceeds the open ${String(r.remaining)}`,
        });
    }
    return { issues, poNo: po.requestNo };
  }

  private async createInternal(
    caller: Caller | null,
    w: WarehouseRecord,
    input: AsnInput,
    source: 'STAFF' | 'VENDOR_API',
  ) {
    const vendor = (await this.deps.stockService.vendorFacts([input.vendorId]))[0];
    if (vendor === undefined)
      throw new ValidationError([{ path: 'body.vendorId', message: 'unknown vendor' }]);
    const variants = new Map(
      (await this.deps.stockService.ensureVariants(input.lines.map((l) => l.variantId))).map(
        (v) => [v.variantId, v],
      ),
    );
    const bad = input.lines.flatMap((l, i) =>
      variants.get(l.variantId)?.isActive === true
        ? []
        : [{ path: `body.lines.${String(i)}.variantId`, message: 'unknown or inactive SKU' }],
    );
    if (bad.length > 0) throw new ValidationError(bad);
    const userId = caller?.userId ?? null;
    try {
      const id = await this.deps.runInTransaction(async (tx) => {
        const a = await this.repo.createAsn(tx, {
          vendorAsnRef: input.vendorAsnRef.trim().toUpperCase(),
          warehouseId: w.id,
          vendorId: vendor.id,
          vendorName: vendor.name,
          vehicleRegNo:
            (input.vehicleRegNo ?? null) === null ? null : normalizeRegNo(input.vehicleRegNo ?? ''),
          etaAt: new Date(input.etaAt),
          expectedUnits: input.lines.reduce((n, l) => n + l.qty, 0),
          declaredNetKg:
            input.declaredNetKg ??
            (input.lines.every((l) => (variants.get(l.variantId)?.weightGrams ?? null) !== null)
              ? Math.round(
                  input.lines.reduce(
                    (n, l) => n + l.qty * (variants.get(l.variantId)?.weightGrams ?? 0),
                    0,
                  ) / 10,
                ) / 100
              : null),
          source,
          notes: input.notes ?? null,
          transportType: input.transportType ?? null,
          carrierName: input.carrierName ?? null,
          is3pl: input.is3pl ?? false,
          driverName: input.driverName ?? null,
          driverMobile: input.driverMobile ?? null,
          sourceLocation: input.sourceLocation ?? null,
          createdBy: userId,
          status: 'RECEIVED',
          lines: {
            create: input.lines.map((l, i) => ({
              lineNo: i + 1,
              variantId: l.variantId,
              sku: variants.get(l.variantId)?.sku ?? null,
              name: variants.get(l.variantId)?.name ?? null,
              packLabel: variants.get(l.variantId)?.packLabel ?? null,
              qty: l.qty,
              declaredNetKg: l.declaredNetKg ?? null,
              uom: l.uom ?? null,
              ownerType: l.ownerType ?? null,
              description: l.description ?? null,
            })),
          },
        });
        if ((input.restockRequestId ?? null) !== null) {
          const m = await this.matchInTx(tx, a, input.restockRequestId ?? '');
          // D-79 P6: a vendor-portal dispatch must fit its PO exactly (rolls the ASN back).
          if (source === 'VENDOR_API' && m.issues.length > 0)
            throw conflict('ASN_NOT_MATCHED', m.issues.map((i) => i.message).join('; '), {
              issues: m.issues,
            });
          await this.repo.updateAsn(tx, a.id, {
            restockRequestId: input.restockRequestId,
            restockRequestNo: m.poNo,
            status: m.issues.length === 0 ? 'MATCHED' : 'UNMATCHED',
            matchIssues: m.issues as unknown as object,
          });
        }
        for (const d of input.documents ?? [])
          await this.deps.gateRepository.createDocument(tx, {
            shipmentId: a.id,
            asnId: a.id,
            warehouseId: w.id,
            gateEntryId: null,
            docType: GATE_DOC_OF[d.type],
            refNo: d.docNo ?? null,
            validUntil:
              (d.validUntil ?? null) === null ? null : new Date(`${d.validUntil ?? ''}T00:00:00.000Z`),
            mediaKey: d.fileKey,
            fileName: d.fileName,
            sizeBytes: d.size,
            contentType: d.mime,
            required: false,
            note: d.type === 'GOODS_ON_APPROVAL' ? 'Goods-on-approval note (vendor)' : 'From the vendor portal',
            uploadedBy: null,
          });
        await this.support.audit(tx, caller, 'gate.asn_received', 'asn', a.id, {
          vendorAsnRef: a.vendorAsnRef,
          vendorId: vendor.id,
          source,
          lines: input.lines.length,
        });
        return a.id;
      });
      await this.support.bump(w.id);
      const a = await this.repo.asn(id);
      if (a === null) throw new NotFoundError('ASN');
      return this.view(a, w);
    } catch (error) {
      if (isDuplicate(error)) {
        const prev = await this.repo.asnByRef(vendor.id, input.vendorAsnRef.trim().toUpperCase());
        if (prev !== null && source === 'VENDOR_API') return this.one(prev, w);
        throw conflict('DUPLICATE_ASN', `ASN ${input.vendorAsnRef} of this vendor already exists`, {
          id: prev?.id ?? null,
        });
      }
      throw error;
    }
  }

  async create(caller: Caller, input: AsnInput) {
    const w = await this.support.warehouse(caller, input.warehouseId, 'gate.operate');
    return this.createInternal(caller, w, input, 'STAFF');
  }

  /** Vendor portal / EDI (service token): idempotent on (vendor, ASN ref). */
  async createFromVendor(input: AsnInput, w: WarehouseRecord) {
    return this.createInternal(null, w, input, 'VENDOR_API');
  }

  async match(caller: Caller, id: string, restockRequestId: string) {
    const a0 = await this.repo.asn(id);
    if (a0 === null) throw new NotFoundError('ASN');
    const w = await this.support.warehouse(caller, a0.warehouseId, 'gate.operate');
    await this.deps.runInTransaction(async (tx) => {
      const a = await this.repo.lockAsn(tx, id);
      if (a === null) throw new NotFoundError('ASN');
      if (!['RECEIVED', 'PENDING', 'MATCHED', 'UNMATCHED'].includes(a.status))
        throw conflict('STALE_STATE', `The ASN is ${a.status.toLowerCase()}`, { status: a.status });
      const m = await this.matchInTx(tx, a, restockRequestId);
      await this.repo.updateAsn(tx, id, {
        restockRequestId,
        restockRequestNo: m.poNo,
        status: m.issues.length === 0 ? 'MATCHED' : 'UNMATCHED',
        matchIssues: m.issues as unknown as object,
        // D-78: a re-match closes an open correction request.
        correctionRequestedAt: null,
        correctionNote: null,
      });
      await this.support.audit(tx, caller, 'gate.asn_matched', 'asn', id, {
        restockRequestId,
        result: m.issues.length === 0 ? 'MATCHED' : 'UNMATCHED',
        issues: m.issues.length,
      });
    });
    await this.support.bump(w.id);
    return this.get(caller, id);
  }

  /**
   * ASN (all or some lines) → one inbound shipment, one transaction: ASN FOR UPDATE, converted
   * qty incremented FIRST, then the shipment is created with the PO locked and re-checked.
   */
  // ── D-74 W5.02 documents / W5.12a link ──

  async documents(caller: Caller, id: string) {
    const a = await this.repo.asn(id);
    if (a === null) throw new NotFoundError('ASN');
    const w = await this.support.warehouse(caller, a.warehouseId, 'gate.view');
    return this.deps.gateShipments.asnDocuments(a.id, w);
  }

  async attachDocument(caller: Caller, id: string, input: DocumentInput) {
    const a = await this.repo.asn(id);
    if (a === null) throw new NotFoundError('ASN');
    if (a.status === 'CANCELLED') throw conflict('STALE_STATE', 'The ASN is cancelled');
    const doc = await this.deps.gateShipments.attachAsnDocument(caller, a, input);
    // D-78 timeline: the document audit row targets the document, so the ASN gets its own.
    await this.deps.runInTransaction((tx) =>
      this.support.audit(tx, caller, 'gate.asn_document_attached', 'asn', id, {
        docType: input.docType,
      }),
    );
    return doc;
  }

  /** Asks the vendor for a document (flag + audit; the vendor channel is Future). */
  async requestDocument(caller: Caller, id: string, input: { docType: string; note?: string | null }) {
    const a0 = await this.repo.asn(id);
    if (a0 === null) throw new NotFoundError('ASN');
    const w = await this.support.warehouse(caller, a0.warehouseId, 'gate.operate');
    await this.deps.runInTransaction(async (tx) => {
      const a = await this.repo.lockAsn(tx, id);
      if (a === null) throw new NotFoundError('ASN');
      await this.repo.updateAsn(tx, id, { awaitingDocuments: true });
      await this.support.audit(tx, caller, 'gate.asn_document_requested', 'asn', id, {
        docType: input.docType,
        note: input.note ?? null,
      });
    });
    await this.support.bump(w.id);
    return this.get(caller, id);
  }

  /** Matches the ASN to an existing EXPECTED shipment of the same vendor (instead of convert). */
  async linkShipment(caller: Caller, id: string, shipmentId: string) {
    const a0 = await this.repo.asn(id);
    if (a0 === null) throw new NotFoundError('ASN');
    const w = await this.support.warehouse(caller, a0.warehouseId, 'gate.operate');
    await this.deps.runInTransaction(async (tx) => {
      const a = await this.repo.lockAsn(tx, id);
      if (a === null) throw new NotFoundError('ASN');
      if (a.status === 'CANCELLED' || a.status === 'CONVERTED')
        throw conflict('STALE_STATE', 'The ASN is closed', { status: a.status });
      this.assertFree(a);
      const s = await this.deps.gateRepository.lockShipment(tx, shipmentId);
      if (s?.warehouseId !== a.warehouseId) throw new NotFoundError('Inbound shipment');
      if (s.vendorId !== a.vendorId)
        throw new ValidationError([{ path: 'body.shipmentId', message: 'belongs to another vendor' }]);
      if (s.asnId !== null && s.asnId !== id)
        throw conflict('ALREADY_LINKED', 'The shipment is linked to another ASN');
      if (s.stage === 'COMPLETED' || s.stage === 'CANCELLED' || s.stage === 'REJECTED')
        throw conflict('STALE_STATE', 'The shipment is closed', { status: s.stage });
      await this.deps.gateRepository.updateShipment(tx, shipmentId, {
        asnId: id,
        ...(s.restockRequestId === null && a.restockRequestId !== null
          ? { restockRequestId: a.restockRequestId, restockRequestNo: a.restockRequestNo }
          : {}),
      });
      for (const l of a.lines) {
        const sl = s.lines.find((x) => x.variantId === l.variantId);
        const take = Math.min(l.qty - l.convertedQty, sl?.expectedQty ?? 0);
        if (take > 0) await this.repo.addConverted(tx, id, l.lineNo, take);
      }
      const after = await this.repo.asn(id, tx);
      const done = (after?.lines ?? []).every((l) => l.convertedQty >= l.qty);
      await this.repo.updateAsn(tx, id, { status: done ? 'CONVERTED' : 'PARTIALLY_CONVERTED' });
      await this.deps.gateRepository.repointAsnDocuments(tx, id, shipmentId);
      await this.support.audit(tx, caller, 'gate.asn_linked', 'asn', id, { shipmentId });
    });
    await this.support.bump(w.id);
    return this.get(caller, id);
  }

  /** D-78: no shipment from an ASN that is on hold or waiting for a vendor correction. */
  private assertFree(a: AsnRow): void {
    if (a.holdAt !== null)
      throw conflict('ASN_ON_HOLD', 'The ASN is on hold; release it first', {
        holdReason: a.holdReason,
      });
    if (a.correctionRequestedAt !== null)
      throw conflict('CORRECTION_PENDING', 'A vendor correction is pending; match the ASN again');
  }

  async convert(caller: Caller, id: string, input: ConvertInput) {
    const a0 = await this.repo.asn(id);
    if (a0 === null) throw new NotFoundError('ASN');
    const w = await this.support.warehouse(caller, a0.warehouseId, 'gate.operate');
    const pick =
      input.lines ??
      a0.lines
        .filter((l) => l.qty > l.convertedQty)
        .map((l) => ({ lineNo: l.lineNo, qty: l.qty - l.convertedQty }));
    if (pick.length === 0)
      throw conflict('NOTHING_TO_CONVERT', 'Every ASN line is already converted');
    const shipmentInput = {
      warehouseId: w.id,
      purpose: 'INBOUND_CONSIGNMENT' as const,
      vendorId: a0.vendorId,
      restockRequestId: a0.restockRequestId,
      transportType: input.transportType ?? 'TRUCK',
      etaAt: input.etaAt ?? a0.etaAt.toISOString(),
      plannedVehicleRegNo: input.vehicleRegNo ?? a0.vehicleRegNo,
      plannedDriverName: input.plannedDriverName ?? null,
      plannedDriverMobile: input.plannedDriverMobile ?? null,
      dockDoorId: input.dockDoorId ?? null,
      vendorPoNo: null,
      notes: `From ASN ${a0.vendorAsnRef}`,
      lines: pick.map((p) => {
        const l = a0.lines.find((x) => x.lineNo === p.lineNo);
        if (l === undefined)
          throw new ValidationError([
            { path: 'body.lines', message: `ASN line ${String(p.lineNo)} does not exist` },
          ]);
        return { variantId: l.variantId, expectedQty: p.qty };
      }),
    };
    const prep = await this.deps.gateShipments.prepare(caller, w, shipmentInput);
    let shipmentId: string;
    try {
      shipmentId = await this.deps.runInTransaction(async (tx) => {
        const a = await this.repo.lockAsn(tx, id);
        if (a === null) throw new NotFoundError('ASN');
        if (a.status !== 'MATCHED' && a.status !== 'PARTIALLY_CONVERTED')
          throw conflict('ASN_NOT_MATCHED', 'Match the ASN to its purchase order first', {
            status: a.status,
          });
        this.assertFree(a);
        for (const p of pick) {
          const l = a.lines.find((x) => x.lineNo === p.lineNo);
          if (l === undefined || p.qty > l.qty - l.convertedQty)
            throw conflict(
              'OVER_ASN_QTY',
              `ASN line ${String(p.lineNo)} has only ${String((l?.qty ?? 0) - (l?.convertedQty ?? 0))} left`,
            );
          await this.repo.addConverted(tx, id, p.lineNo, p.qty);
        }
        const sid = await this.deps.gateShipments.createInTx(tx, caller, w, shipmentInput, prep, {
          asnId: id,
        });
        // D-74: ASN documents move to the first shipment made from it.
        await this.deps.gateRepository.repointAsnDocuments(tx, id, sid);
        const after = await this.repo.asn(id, tx);
        const done = (after?.lines ?? []).every((l) => l.convertedQty >= l.qty);
        await this.repo.updateAsn(tx, id, { status: done ? 'CONVERTED' : 'PARTIALLY_CONVERTED' });
        await this.support.audit(tx, caller, 'gate.asn_converted', 'asn', id, {
          shipmentId: sid,
          lines: pick,
          status: done ? 'CONVERTED' : 'PARTIALLY_CONVERTED',
        });
        return sid;
      });
    } catch (error) {
      if (isOverlapViolation(error))
        throw conflict('DOCK_BUSY', 'The dock door is booked for that time');
      throw error;
    }
    await this.support.bump(w.id);
    return {
      asn: await this.get(caller, id),
      shipment: await this.deps.gateShipments.view(caller, shipmentId),
    };
  }
}
