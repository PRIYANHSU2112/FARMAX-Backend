import { randomBytes } from 'node:crypto';

import {
  AppError,
  ConflictError,
  ErrorCode,
  NotFoundError,
  ValidationError,
} from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import { TRACKING_URL_MASK } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import { emitWarehouseEvent } from '../../adapters/events.js';
import type { WarehouseScope } from '../../middleware/access.js';
import type { Caller } from '../../middleware/guards.js';
import type { AlertCandidate, AlertSource } from '../dashboard/index.js';
import { type FlowActor, SYSTEM_ACTOR } from './fulfilment.flow.js';
import type {
  DocRow,
  LinkRow,
  LoadPackageRow,
  RegisterDocRow,
} from './fulfilment.handover.repository.js';
import type { ShipmentRow } from './fulfilment.repository.js';
import {
  type ShipmentStatus,
  RANK,
  invoiceLinesHash,
  invoiceLinesOf,
  istDay,
} from './fulfilment.rules.js';

const DAY_MS = 86_400_000;
/** Before delivery a link lives 30 days from the latest move (a late re-delivery keeps it alive). */
const OPEN_LINK_MS = 30 * DAY_MS;
const DELIVERED_LINK_MS = 7 * DAY_MS;
const NOTIFY_PER_HOUR = 3;
/** Stored / shown in place of a tracking URL (the token is a bearer secret). */
export const TRACK_MASK = TRACKING_URL_MASK;
const TOKEN = /^[A-Za-z0-9_-]{22}$/;
/** Statuses that take e-way bill / LR entries (planned → out on the road). */
const DOC_STATUSES: readonly ShipmentStatus[] = [
  'ALLOCATED',
  'ASSIGNED',
  'PICKING',
  'PACKING',
  'QC',
  'READY_TO_DISPATCH',
  'DISPATCHED',
  'OUT_FOR_DELIVERY',
  'DELIVERY_FAILED',
];
const ON_ROAD: readonly ShipmentStatus[] = ['DISPATCHED', 'OUT_FOR_DELIVERY', 'DELIVERY_FAILED'];
const DOC_LABEL: Record<DocRow['docType'], string> = {
  EWAY_BILL: 'E-way bill',
  LR_COPY: 'LR copy',
};
const STATUS_LABEL: Partial<Record<ShipmentStatus, string>> = {
  DISPATCHED: 'Dispatched',
  OUT_FOR_DELIVERY: 'Out for delivery',
  DELIVERY_FAILED: 'Delivery rescheduled',
  DELIVERED: 'Delivered',
  FULFILLED: 'Delivered',
  RETURNED_TO_WAREHOUSE: 'Returned',
  CANCELLED: 'Cancelled',
};

const staff = (c: Caller): FlowActor => ({
  type: 'STAFF',
  id: c.userId,
  requestId: c.requestId,
  access: c.access,
});

/** 98•••••210: first 2 and last 3 digits of the national number. */
export const maskPhone = (phone: string | null): string | null => {
  if (phone === null) return null;
  const d = phone.replace(/\D/g, '').slice(-10);
  return d.length < 6 ? '••••' : `${d.slice(0, 2)}•••••${d.slice(-3)}`;
};

/** Any `/track/<token>` in a text → masked (second guard on the message log). */
export const maskTracking = (text: string): string =>
  text.replace(/\/track\/[A-Za-z0-9_-]+/g, '/track/••••');

const IST_DAY = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit',
  month: 'short',
});
const IST_TIME = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
/** "10 Dec, 10:00-13:00" (ASCII only: keeps the SMS in the GSM alphabet). */
export const slotLabel = (start: Date, end: Date): string =>
  `${IST_DAY.format(start)}, ${IST_TIME.format(start)}-${IST_TIME.format(end)}`;

/** Package label `SHP-2512-0001-03` → shipment no + box no. */
export const parsePackageCode = (code: string): { shipmentNo: string; boxNo: number } | null => {
  const m = /^(.+)-(\d{1,3})$/.exec(code.trim().toUpperCase());
  return m === null ? null : { shipmentNo: m[1] ?? '', boxNo: Number(m[2]) };
};

const gone = () =>
  new AppError(ErrorCode.NOT_FOUND, 'This tracking link has expired', 410, {
    details: { reason: 'LINK_EXPIRED' },
  });

const refuse = (reason: string, message: string, extra: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...extra } });

/**
 * D-75 P4 handover (W11): e-way bill / LR entries, delivery attempts with the REATTEMPT / RETURN
 * decision, the customer tracking link (created at dispatch, expiry moved with every status move,
 * rotate = delete + insert), buyer "Notify" (≤ 3 an hour) and the package scan-out state used by
 * dispatch. The tracking token never leaves this service except in the internal link lookup.
 */
export class FulfilmentHandover {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'fulfilmentHandoverRepository'
      | 'fulfilmentRepository'
      | 'fulfilmentPickingRepository'
      | 'fulfilmentInvoices'
      | 'shipmentFlow'
      | 'fulfilmentSettings'
      | 'mediaClient'
      | 'notificationClient'
      | 'dispatchService'
      | 'config'
      | 'runInTransaction'
      | 'auditService'
      | 'ewayBills'
      | 'orderClient'
    >,
  ) {}

  private get repo() {
    return this.deps.fulfilmentHandoverRepository;
  }

  private get fr() {
    return this.deps.fulfilmentRepository;
  }

  // ── e-way bill / LR copy (W11.05) ──

  async addDocument(
    caller: Caller,
    shipmentId: string,
    input: {
      docType: DocRow['docType'];
      refNo: string;
      validUntil?: string | null;
      receipt?: string | null;
      note?: string | null;
    },
  ) {
    const media =
      input.receipt == null
        ? null
        : this.deps.mediaClient.verify(
            input.receipt,
            caller.userId,
            'body.receipt',
            'wms_document',
          );
    const validUntil = input.validUntil == null ? null : new Date(input.validUntil);
    if (input.docType === 'EWAY_BILL' && (validUntil === null || validUntil <= new Date()))
      throw new ValidationError([
        { path: 'body.validUntil', message: 'an e-way bill needs a validity in the future' },
      ]);
    const refNo = input.refNo.trim().toUpperCase();
    await this.deps.runInTransaction(async (tx) => {
      const s = await this.lock(tx, caller, shipmentId, 'logistics.dispatch_assign');
      if (!DOC_STATUSES.includes(s.status))
        throw refuse('INVALID_STATE', `A ${s.status} shipment takes no transport documents`);
      const replaced = await this.repo.cancelActive(
        tx,
        s.id,
        input.docType,
        caller.userId,
        'Replaced',
      );
      const d = await this.repo.createDocument(tx, {
        shipmentId: s.id,
        warehouseId: s.warehouseId,
        docType: input.docType,
        refNo,
        validUntil,
        mediaKey: media?.key ?? null,
        note: input.note ?? null,
        createdBy: caller.userId,
      });
      if (input.docType === 'EWAY_BILL')
        await this.deps.ewayBills.recordInTx(tx, caller.userId, {
          subjectType: 'SHIPMENT',
          subjectId: s.id,
          subjectNo: s.shipmentNo,
          warehouseId: s.warehouseId,
          ewbNo: refNo,
          validUntil,
        });
      await this.deps.shipmentFlow.note(
        tx,
        s,
        'DOCUMENT_ADDED',
        staff(caller),
        `${DOC_LABEL[input.docType]} ${refNo}${replaced > 0 ? ' (replaces the previous one)' : ''}`,
      );
      await this.audit(tx, caller, 'shipment.document_added', s.id, {
        docId: d.id,
        docType: input.docType,
        refNo,
        validUntil,
        replaced,
      });
    });
    return this.deps.fulfilmentInvoices.documents(caller, shipmentId);
  }

  /** D-84: the IRN of the shipment's B2B invoice, typed in from the government portal. */
  async enterIrn(
    caller: Caller,
    shipmentId: string,
    input: { irn: string; ackNo: string; ackDate: string; signedQr: string },
  ) {
    const s = await this.visible(caller, shipmentId);
    caller.access.require('logistics.dispatch_assign', s.warehouseId);
    await this.deps.orderClient.enterShipmentIrn(s.orderId, s.id, { ...input, by: caller.userId });
    await this.deps.runInTransaction(async (tx) => {
      const cur = await this.lock(tx, caller, s.id, 'logistics.dispatch_assign');
      await this.deps.shipmentFlow.note(
        tx,
        cur,
        'DOCUMENT_ADDED',
        staff(caller),
        `IRN ${input.irn}`,
      );
      await this.audit(tx, caller, 'shipment.irn_entered', s.id, { irn: input.irn });
    });
    return this.deps.fulfilmentInvoices.documents(caller, shipmentId);
  }

  async cancelDocument(caller: Caller, shipmentId: string, docId: string, reason: string) {
    await this.deps.runInTransaction(async (tx) => {
      const s = await this.lock(tx, caller, shipmentId, 'logistics.dispatch_assign');
      const d = (await this.repo.documents([s.id], tx)).find((x) => x.id === docId);
      if (d === undefined) throw new NotFoundError('Document');
      if ((await this.repo.cancelDocument(tx, d.id, caller.userId, reason)) === 0)
        throw refuse('DOC_CANCELLED', 'The document is already cancelled');
      if (d.docType === 'EWAY_BILL')
        await this.deps.ewayBills.cancelForSubjectInTx(tx, caller.userId, 'SHIPMENT', s.id, reason);
      await this.deps.shipmentFlow.note(
        tx,
        s,
        'DOCUMENT_CANCELLED',
        staff(caller),
        `${DOC_LABEL[d.docType]} ${d.refNo}: ${reason}`,
      );
      await this.audit(tx, caller, 'shipment.document_cancelled', s.id, { docId }, reason);
    });
    return this.deps.fulfilmentInvoices.documents(caller, shipmentId);
  }

  /** D-84 gate check: an ACTIVE e-way bill that is still valid. */
  async hasValidEway(shipmentId: string): Promise<boolean> {
    const docs = (await this.activeDocs([shipmentId])).get(shipmentId) ?? [];
    const now = new Date();
    return docs.some(
      (d) => d.docType === 'EWAY_BILL' && d.validUntil !== null && d.validUntil > now,
    );
  }

  /** D-84: the invoice changed, so its e-way bill is no longer valid for these goods. */
  async dropEwayInTx(tx: Tx, s: ShipmentRow, reason: string): Promise<void> {
    if ((await this.repo.cancelActive(tx, s.id, 'EWAY_BILL', null, reason)) === 0) return;
    await this.deps.ewayBills.cancelForSubjectInTx(tx, null, 'SHIPMENT', s.id, reason);
    await this.deps.shipmentFlow.note(
      tx,
      s,
      'DOCUMENT_CANCELLED',
      SYSTEM_ACTOR,
      `E-way bill: ${reason}`,
    );
  }

  /** ACTIVE documents per shipment (dispatch checklist). */
  async activeDocs(shipmentIds: readonly string[]): Promise<Map<string, DocRow[]>> {
    const out = new Map<string, DocRow[]>();
    for (const d of await this.repo.documents(shipmentIds))
      if (d.status === 'ACTIVE') out.set(d.shipmentId, [...(out.get(d.shipmentId) ?? []), d]);
    return out;
  }

  /** 05.04 / W11.05 documents block: e-way bill, LR copy and the history (files signed). */
  async documentsSection(s: Pick<ShipmentRow, 'id' | 'value'>) {
    const docs = await this.repo.documents([s.id]);
    const urls = await this.deps.mediaClient.signRead(
      docs.flatMap((d) => (d.mediaKey === null || d.status !== 'ACTIVE' ? [] : [d.mediaKey])),
    );
    const active = (t: DocRow['docType']) =>
      docs.find((d) => d.docType === t && d.status === 'ACTIVE') ?? null;
    const eway = active('EWAY_BILL');
    const lr = active('LR_COPY');
    const threshold = this.deps.config.EWAY_BILL_THRESHOLD_PAISE;
    const required = Math.round(Number(s.value) * 100) > threshold;
    const now = new Date();
    const view = (d: DocRow) => ({
      id: d.id,
      shipmentId: d.shipmentId,
      docType: d.docType,
      refNo: d.refNo,
      validUntil: d.validUntil,
      status: d.status,
      note: d.note,
      fileUrl: d.mediaKey === null ? null : (urls[d.mediaKey] ?? null),
      createdBy: d.createdBy,
      createdAt: d.createdAt,
      cancelledAt: d.cancelledAt,
      cancelReason: d.cancelReason,
    });
    return {
      ewayBill: {
        required,
        status:
          eway === null
            ? required
              ? 'NOT_ENTERED'
              : 'NOT_REQUIRED'
            : eway.validUntil !== null && eway.validUntil <= now
              ? 'EXPIRED'
              : 'ENTERED',
        thresholdPaise: threshold,
        docId: eway?.id ?? null,
        refNo: eway?.refNo ?? null,
        validUntil: eway?.validUntil ?? null,
      },
      lrCopy: lr === null ? null : view(lr),
      references: docs.map(view),
    };
  }

  // ── delivery attempts (W11.10) ──

  async attempts(caller: Caller, shipmentId: string) {
    const s = await this.visible(caller, shipmentId);
    const rows = await this.repo.attempts(s.id);
    return {
      shipmentId: s.id,
      shipmentNo: s.shipmentNo,
      status: s.status,
      deliveryAttempts: s.deliveryAttempts,
      redelivery:
        s.rescheduledFor === null
          ? null
          : { slotStart: s.rescheduledFor, slotEnd: s.rescheduledUntil },
      items: rows.map((a) => ({
        attemptNo: a.attemptNo,
        outcome: a.outcome,
        reason: a.reason,
        note: a.note,
        tripId: a.tripId,
        actorType: a.actorType,
        at: a.at,
        decision: a.decision,
        slotStart: a.slotStart,
        slotEnd: a.slotEnd,
        decidedAt: a.decidedAt,
      })),
    };
  }

  /** One row per attempt (number = attempts before this one + 1); replays keep the first row. */
  async attemptInTx(
    tx: Tx,
    s: ShipmentRow,
    o: {
      outcome: 'FAILED' | 'DELIVERED';
      reason?: string | null;
      note?: string | null;
      actor: FlowActor;
      tripId?: string | null;
    },
  ): Promise<void> {
    await this.repo.addAttempt(tx, {
      shipmentId: s.id,
      attemptNo: s.deliveryAttempts + 1,
      tripId: o.tripId ?? null,
      outcome: o.outcome,
      reason: o.reason?.slice(0, 300) ?? null,
      note: o.note?.slice(0, 500) ?? null,
      actorType: o.actor.type,
      actorId: o.actor.id,
      at: new Date(),
    });
  }

  /**
   * REATTEMPT `{slotStart, slotEnd}` (W11.10): the shipment stays DELIVERY_FAILED with the slot, the
   * latest failed attempt gets the decision, the buyer hears the slot (`shipment.slot_confirmed`).
   * The tracking link is NOT rotated. A later day goes on a new trip as a re-delivery leg.
   */
  async reattemptInTx(
    tx: Tx,
    caller: Caller,
    s: ShipmentRow,
    p: Record<string, unknown>,
    note: string | null,
  ) {
    if (s.status !== 'DELIVERY_FAILED')
      throw refuse('INVALID_STATE', 'Only a failed delivery can be re-attempted');
    const start = typeof p.slotStart === 'string' ? new Date(p.slotStart) : null;
    const end = typeof p.slotEnd === 'string' ? new Date(p.slotEnd) : null;
    const now = Date.now();
    if (start === null || Number.isNaN(start.getTime()))
      throw new ValidationError([{ path: 'body.params.slotStart', message: 'is required' }]);
    if (end === null || Number.isNaN(end.getTime()) || end <= start)
      throw new ValidationError([
        { path: 'body.params.slotEnd', message: 'must be after slotStart' },
      ]);
    if (start.getTime() < now - 3_600_000 || start.getTime() > now + 30 * DAY_MS)
      throw new ValidationError([
        { path: 'body.params.slotStart', message: 'must be within the next 30 days' },
      ]);
    if (end.getTime() - start.getTime() > DAY_MS)
      throw new ValidationError([
        { path: 'body.params.slotEnd', message: 'the window is at most 24 hours' },
      ]);
    await this.fr.updateShipment(tx, s.id, { rescheduledFor: start, rescheduledUntil: end });
    await this.repo.decide(tx, s.id, {
      decision: 'REATTEMPT',
      slotStart: start,
      slotEnd: end,
      decidedBy: caller.userId,
      decidedAt: new Date(),
    });
    const label = slotLabel(start, end);
    await this.emitNotify(tx, s, 'shipment.slot_confirmed', 'SMS', caller.requestId, label);
    await this.deps.shipmentFlow.note(
      tx,
      s,
      'REATTEMPT_PLANNED',
      staff(caller),
      `Re-delivery ${label}${note === null ? '' : ` · ${note}`}`,
    );
    return { decision: 'REATTEMPT', slotStart: start, slotEnd: end };
  }

  /** RETURN: the decision is recorded; the caller then returns the goods (delivery.returnInTx). */
  async returnDecisionInTx(tx: Tx, caller: Caller, s: ShipmentRow): Promise<void> {
    await this.repo.decide(tx, s.id, {
      decision: 'RETURN',
      decidedBy: caller.userId,
      decidedAt: new Date(),
    });
  }

  // ── tracking link (W11.13) ──

  /** ShipmentFlow.move hook (same transaction as the status move). */
  async onMove(tx: Tx, s: ShipmentRow, to: ShipmentStatus, actor: FlowActor): Promise<void> {
    const now = Date.now();
    if (to === 'DISPATCHED') {
      await this.repo.ensureLink(tx, {
        token: randomBytes(16).toString('base64url'),
        shipmentId: s.id,
        expiresAt: new Date(now + OPEN_LINK_MS),
        createdBy: actor.id,
        createdAt: new Date(now),
      });
      await this.repo.setLinkExpiry(tx, s.id, new Date(now + OPEN_LINK_MS));
    } else if (to === 'OUT_FOR_DELIVERY' || to === 'DELIVERY_FAILED')
      await this.repo.setLinkExpiry(tx, s.id, new Date(now + OPEN_LINK_MS));
    else if (to === 'DELIVERED')
      await this.repo.setLinkExpiry(tx, s.id, new Date(now + DELIVERED_LINK_MS));
    else if (to === 'CANCELLED' || to === 'RETURNED_TO_WAREHOUSE')
      await this.repo.setLinkExpiry(tx, s.id, new Date(now));
  }

  /** Manual rotate: the old link answers 410 at once (delete + insert in one transaction). */
  async rotate(caller: Caller, shipmentId: string) {
    await this.deps.runInTransaction(async (tx) => {
      const s = await this.lock(tx, caller, shipmentId, 'logistics.dispatch_assign');
      if (!ON_ROAD.includes(s.status))
        throw refuse(
          'INVALID_STATE',
          'A tracking link exists only while the shipment is on the road',
        );
      const now = new Date();
      await this.repo.replaceLink(tx, {
        token: randomBytes(16).toString('base64url'),
        shipmentId: s.id,
        expiresAt: new Date(now.getTime() + OPEN_LINK_MS),
        createdBy: caller.userId,
        createdAt: now,
      });
      await this.deps.shipmentFlow.note(tx, s, 'TRACKING_LINK_ROTATED', staff(caller), null);
      await this.audit(tx, caller, 'shipment.tracking_link_rotated', s.id, {});
    });
    return this.linkState(caller, shipmentId);
  }

  async linkState(caller: Caller, shipmentId: string) {
    const s = await this.visible(caller, shipmentId);
    return { shipmentId: s.id, ...this.linkView(await this.repo.link(s.id)) };
  }

  linkView(l: LinkRow | null) {
    const live = l !== null && l.expiresAt > new Date();
    return {
      status: l === null ? 'NONE' : live ? 'ACTIVE' : 'EXPIRED',
      url: l === null ? null : TRACK_MASK,
      expiresAt: l?.expiresAt ?? null,
      createdAt: l?.createdAt ?? null,
    };
  }

  /** notification-service at SMS send time (service token): the real URL, or null. */
  async internalLink(shipmentId: string) {
    const base = this.deps.config.TRACKING_LINK_BASE_URL;
    // An SMS needs an absolute link: without the public base URL no link is handed out.
    if (base === undefined) return null;
    const l = await this.repo.link(shipmentId);
    if (l === null || l.expiresAt <= new Date()) return null;
    return { url: `${base.replace(/\/$/, '')}/${l.token}`, expiresAt: l.expiresAt };
  }

  /** Public page: status, ETA, window, district; the position only while out for delivery. */
  async track(token: string) {
    if (!TOKEN.test(token)) throw gone();
    const l = await this.repo.linkByToken(token);
    if (l === null || l.expiresAt <= new Date()) throw gone();
    const s = await this.fr.shipment(l.shipmentId);
    if (s === null) throw gone();
    const [order, live] = await Promise.all([
      this.fr.order(s.orderId),
      ON_ROAD.includes(s.status)
        ? this.deps.dispatchService.customerTracking(s.id)
        : Promise.resolve(null),
    ]);
    const out = s.status === 'OUT_FOR_DELIVERY';
    return {
      shipmentNo: s.shipmentNo,
      orderNo: order?.orderNo ?? null,
      status: s.status,
      statusLabel: STATUS_LABEL[s.status] ?? 'In progress',
      district: order?.district ?? null,
      etaAt: ON_ROAD.includes(s.status) ? (live?.etaAt ?? null) : null,
      window:
        s.status === 'DELIVERY_FAILED' && s.rescheduledFor !== null
          ? { start: s.rescheduledFor, end: s.rescheduledUntil }
          : null,
      position: out ? (live?.position ?? null) : null,
      positionAt: out ? (live?.lastPingAt ?? null) : null,
      steps: [
        { key: 'DISPATCHED', at: s.dispatchedAt },
        { key: 'OUT_FOR_DELIVERY', at: s.outForDeliveryAt },
        { key: 'DELIVERED', at: s.deliveredAt },
      ],
    };
  }

  // ── buyer messages (W11.13) ──

  async notify(
    caller: Caller,
    shipmentId: string,
    input: { template: 'shipment.dispatched' | 'shipment.slot_confirmed'; channel: 'SMS' | 'PUSH' },
  ) {
    const left = await this.deps.runInTransaction(async (tx) => {
      const s = await this.lock(tx, caller, shipmentId, 'logistics.dispatch_assign');
      if (input.template === 'shipment.dispatched' && !ON_ROAD.includes(s.status))
        throw refuse('NOT_DISPATCHED', 'The shipment has not left the warehouse');
      if (
        input.template === 'shipment.slot_confirmed' &&
        (s.status !== 'DELIVERY_FAILED' || s.rescheduledFor === null)
      )
        throw refuse('NO_SLOT', 'No re-delivery slot is set');
      const n = await this.repo.notifyCount(tx, s.id, new Date(Date.now() - 3_600_000));
      if (n >= NOTIFY_PER_HOUR)
        throw refuse('NOTIFY_LIMIT', `At most ${String(NOTIFY_PER_HOUR)} messages an hour`);
      await this.emitNotify(
        tx,
        s,
        input.template,
        input.channel,
        caller.requestId,
        s.rescheduledFor === null
          ? null
          : slotLabel(s.rescheduledFor, s.rescheduledUntil ?? s.rescheduledFor),
      );
      await this.deps.shipmentFlow.note(
        tx,
        s,
        'NOTIFY_REQUESTED',
        staff(caller),
        `${input.template} by ${input.channel}`,
      );
      return NOTIFY_PER_HOUR - n - 1;
    });
    return {
      shipmentId,
      template: input.template,
      channel: input.channel,
      requestedAt: new Date(),
      remainingThisHour: left,
    };
  }

  /** Message log (notification-service), tracking URLs masked again. */
  async notifications(caller: Caller, shipmentId: string) {
    const s = await this.visible(caller, shipmentId);
    const rows = await this.deps.notificationClient.byEntity('order', s.orderId);
    if (rows === null) return { shipmentId: s.id, available: false, items: [] };
    return {
      shipmentId: s.id,
      available: true,
      items: rows
        .filter(
          (r) =>
            r.templateKey.startsWith('shipment.') &&
            (r.data.shipmentId === undefined || r.data.shipmentId === s.id),
        )
        .map((r) => ({
          id: r.id,
          templateKey: r.templateKey,
          title: r.title,
          body: maskTracking(r.body),
          sms: r.sms === null ? null : maskTracking(r.sms),
          createdAt: r.createdAt,
          deliveries: r.deliveries,
        })),
    };
  }

  private async emitNotify(
    tx: Tx,
    s: ShipmentRow,
    template: 'shipment.dispatched' | 'shipment.slot_confirmed',
    channel: 'SMS' | 'PUSH',
    requestId: string,
    slot: string | null,
  ) {
    const order = await this.fr.order(s.orderId, tx);
    await emitWarehouseEvent(
      tx,
      'shipment.notify_requested.v1',
      {
        shipmentId: s.id,
        shipmentNo: s.shipmentNo,
        orderId: s.orderId,
        orderNo: order?.orderNo ?? '',
        template,
        channel,
        slotLabel: slot,
        requestedAt: new Date().toISOString(),
      },
      requestId,
    );
  }

  // ── W11.02 readiness (one composed read; dispatch adds the trip) ──

  async readiness(caller: Caller, shipmentId: string) {
    const s = await this.visible(caller, shipmentId);
    const [order, docs, pkgs, attempts, link] = await Promise.all([
      this.fr.order(s.orderId),
      this.documentsSection(s),
      this.repo.packagesOf([s.id]),
      this.repo.attempts(s.id),
      this.repo.link(s.id),
    ]);
    const packed = invoiceLinesOf(s.lines);
    const paid = order?.paymentStatus === 'PAID' && order.paidAt !== null;
    return {
      shipmentId: s.id,
      shipmentNo: s.shipmentNo,
      orderId: s.orderId,
      orderNo: order?.orderNo ?? null,
      warehouseId: s.warehouseId,
      status: s.status,
      holdActive: s.holdActive,
      coldRequired: s.coldRequired,
      customer: {
        name: order?.customerName ?? null,
        farmName: order?.farmName ?? null,
        phoneMasked: maskPhone(order?.customerPhone ?? null),
      },
      destination: { district: order?.district ?? null, pinCode: order?.pinCode ?? null },
      weightKg: Number(s.weightKg.toFixed(3)),
      value: s.value.toFixed(2),
      slaDueAt: s.slaDueAt,
      lines: s.lines.map((l) => ({
        lineNo: l.lineNo,
        variantId: l.variantId,
        qty: l.qty - l.cancelledQty,
        packedQty: l.packedQty,
      })),
      packages: {
        total: pkgs.length,
        verified: pkgs.filter((p) => p.status === 'VERIFIED').length,
        loaded: pkgs.filter((p) => p.loadedTripId !== null).length,
      },
      payment: {
        verified: paid,
        label: paid ? 'Prepaid payment confirmed' : 'Prepaid · awaiting payment',
      },
      qaRelease: {
        released: !s.holdActive && (RANK.get(s.status) ?? 0) >= (RANK.get('ALLOCATED') ?? 0),
        holdActive: s.holdActive,
      },
      packingQc: { passed: s.qcPassedAt !== null, at: s.qcPassedAt },
      invoice: {
        docNo: s.invoiceDocNo,
        issuedAt: s.invoiceIssuedAt,
        matchesPacked:
          s.invoiceHash !== null &&
          packed !== null &&
          packed.length > 0 &&
          s.invoiceHash === invoiceLinesHash(packed),
      },
      ...docs,
      deliveryNote: { pdfPath: `/fulfilment/shipments/${s.id}/manifest.pdf` },
      attempts: attempts.length,
      redelivery:
        s.rescheduledFor === null
          ? null
          : { slotStart: s.rescheduledFor, slotEnd: s.rescheduledUntil },
      trackingLink: this.linkView(link),
    };
  }

  /**
   * W11.05 checklist facts per shipment (dispatch computes the items): payment, hold, QC, invoice
   * matching the packed lines, ACTIVE e-way bill, packages, re-delivery slot.
   */
  async checklistFacts(shipmentIds: readonly string[]) {
    if (shipmentIds.length === 0) return new Map<string, never>();
    const [rows, docs, pkgs] = await Promise.all([
      this.fr.shipmentsByIds(shipmentIds),
      this.activeDocs(shipmentIds),
      this.repo.packagesOf(shipmentIds),
    ]);
    const orders = new Map(
      (await this.fr.ordersByIds(rows.map((s) => s.orderId))).map((o) => [o.orderId, o]),
    );
    const threshold = this.deps.config.EWAY_BILL_THRESHOLD_PAISE;
    return new Map(
      rows.map((s) => {
        const o = orders.get(s.orderId) ?? null;
        const packed = invoiceLinesOf(s.lines);
        const eway = docs.get(s.id)?.find((d) => d.docType === 'EWAY_BILL') ?? null;
        const mine = pkgs.filter((p) => p.shipmentId === s.id);
        return [
          s.id,
          {
            id: s.id,
            shipmentNo: s.shipmentNo,
            status: s.status,
            holdActive: s.holdActive,
            coldRequired: s.coldRequired,
            paid: o?.paymentStatus === 'PAID' && o.paidAt !== null,
            qcPassedAt: s.qcPassedAt,
            invoiceDocNo: s.invoiceDocNo,
            invoiceMatchesPacked:
              s.invoiceHash !== null &&
              packed !== null &&
              packed.length > 0 &&
              s.invoiceHash === invoiceLinesHash(packed),
            ewayRequired: Math.round(Number(s.value) * 100) > threshold,
            eway: eway === null ? null : { refNo: eway.refNo, validUntil: eway.validUntil },
            packages: {
              total: mine.length,
              verified: mine.filter((p) => p.status === 'VERIFIED').length,
            },
            rescheduledFor: s.rescheduledFor,
            rescheduledUntil: s.rescheduledUntil,
            deliveryAttempts: s.deliveryAttempts,
          },
        ] as const;
      }),
    );
  }

  // ── package scan-out (dispatch W11.06; caller holds the trip lock) ──

  packagesOf(shipmentIds: readonly string[], tx?: Tx): Promise<LoadPackageRow[]> {
    return this.repo.packagesOf(shipmentIds, tx);
  }

  /** W18.09 trip closure: REATTEMPT / RETURN / null on each shipment's latest failed attempt. */
  failedDecisions(shipmentIds: readonly string[]): Promise<Map<string, string | null>> {
    return this.repo.failedDecisions(shipmentIds);
  }

  /**
   * One scan: package label of a shipment on the trip → loaded on this trip (package row lock).
   * 409 NOT_ON_TRIP · UNKNOWN_PACKAGE · ALREADY_LOADED · LOADED_ON_OTHER_TRIP.
   */
  async loadInTx(
    tx: Tx,
    o: {
      code: string;
      tripId: string;
      shipments: readonly { id: string; shipmentNo: string }[];
      userId: string;
    },
  ): Promise<LoadPackageRow & { shipmentNo: string }> {
    const c = parsePackageCode(o.code);
    const ship = c === null ? undefined : o.shipments.find((x) => x.shipmentNo === c.shipmentNo);
    if (c === null || ship === undefined)
      throw refuse('NOT_ON_TRIP', 'This package is not on the trip');
    const p = await this.repo.lockPackage(tx, ship.id, c.boxNo);
    if (p === null) throw refuse('UNKNOWN_PACKAGE', `Box ${String(c.boxNo)} does not exist`);
    if (p.loadedTripId === o.tripId)
      throw refuse('ALREADY_LOADED', 'Already loaded on this trip', { packageId: p.id });
    if (p.loadedTripId !== null)
      throw refuse('LOADED_ON_OTHER_TRIP', 'Loaded on another trip', {
        packageId: p.id,
        tripId: p.loadedTripId,
      });
    const now = new Date();
    await this.repo.setLoaded(tx, p.id, {
      loadedTripId: o.tripId,
      loadedAt: now,
      loadedBy: o.userId,
    });
    return {
      ...p,
      loadedTripId: o.tripId,
      loadedAt: now,
      loadedBy: o.userId,
      shipmentNo: ship.shipmentNo,
    };
  }

  /** Scan log of a LOAD scan (refusals are written outside the rejected transaction: tx null). */
  logLoad(
    tx: Tx | null,
    r: {
      warehouseId: string;
      result: string;
      code: string;
      tripId: string;
      shipmentId?: string | null;
      packageId?: string | null;
      userId: string;
      detail?: Record<string, unknown> | null;
    },
  ): Promise<void> {
    return this.deps.fulfilmentPickingRepository.logScan(tx, { stage: 'LOAD', qty: 1, ...r });
  }

  /**
   * Packages scanned out again: a re-delivery leg (shipment), a cancelled trip (trip), a shipment
   * taken off a trip (both).
   */
  resetLoadsInTx(tx: Tx, where: { shipmentId?: string; loadedTripId?: string }) {
    return this.repo.resetLoads(tx, where);
  }

  // ── dispatch board (07 / W11.01) ──

  /** Open dispatch counts + document pipeline (dispatch adds the trip counts). */
  boardCounts(
    scope: WarehouseScope,
    warehouseId: string | undefined,
    f: { channel?: string; priority?: string; zone?: string } = {},
  ) {
    return this.repo.dispatchCounts(
      scope,
      warehouseId,
      this.deps.config.EWAY_BILL_THRESHOLD_PAISE,
      f,
    );
  }

  dayMoves(
    scope: WarehouseScope,
    warehouseId: string | undefined,
    f: { channel?: string; priority?: string; zone?: string },
    today: Date,
  ) {
    return this.repo.dayMoves(scope, warehouseId, f, today);
  }

  tripCargo(ids: readonly string[]) {
    return this.repo.tripCargo(ids);
  }

  registerDocs(
    scope: WarehouseScope,
    f: {
      warehouseId?: string;
      docType?: string;
      status?: string;
      q?: string;
      from?: Date;
      to?: Date;
    },
    limit: number,
    after: { at: Date; id: string } | null,
  ): Promise<RegisterDocRow[]> {
    return this.repo.registerDocs(scope, f, limit, after);
  }

  /** Latest dispatch-stage shipment events of the last 2 days. */
  async activity(scope: WarehouseScope, warehouseId: string | undefined, limit: number) {
    return await this.repo.activity(scope, warehouseId, new Date(Date.now() - 2 * DAY_MS), limit);
  }

  /** Trip create / add-shipments: every shipment row locked (the lock courier booking takes). */
  lockShipmentsInTx(tx: Tx, ids: readonly string[]): Promise<void> {
    return this.fr.lockShipmentIds(tx, ids);
  }

  /** Re-delivery leg: the shipment row lock (dispatch adds the leg under it). */
  async lockForLeg(tx: Tx, shipmentId: string) {
    const s = await this.fr.lockShipment(tx, shipmentId);
    return s === null
      ? null
      : {
          id: s.id,
          shipmentNo: s.shipmentNo,
          warehouseId: s.warehouseId,
          status: s.status,
          holdActive: s.holdActive,
          rescheduledFor: s.rescheduledFor,
        };
  }

  // ── alerts ──

  alertSources(): AlertSource[] {
    return [
      {
        types: ['REDELIVERY'],
        candidates: async () => {
          // shortcut: GLOBAL hold days for every warehouse; per-warehouse value if one is asked for.
          const days = await this.deps.fulfilmentSettings.get('fulfilment.redeliveryHoldDays');
          const rows = await this.repo.redeliveryHolds(new Date(Date.now() - days * DAY_MS), 2_000);
          return rows.map((r): AlertCandidate => ({
            warehouseId: r.warehouseId,
            type: 'REDELIVERY',
            severity: r.decision === null ? 'HIGH' : 'MEDIUM',
            dedupeKey: `REDELIVERY:${r.id}`,
            subject: { kind: 'SHIPMENT', id: r.id, label: r.shipmentNo },
            detail: `Held since the failed delivery of ${istDay(r.failedAt)}${
              r.decision === null ? ' · no decision yet' : ` · ${r.decision}`
            }`,
            action: { label: 'Decide re-delivery', kind: 'SHIPMENT', refId: r.id },
          }));
        },
      },
    ];
  }

  // ── helpers ──

  private async visible(caller: Caller, shipmentId: string) {
    const s = await this.fr.shipment(shipmentId);
    if (s === null) throw new NotFoundError('Shipment');
    caller.access.require('fulfilment.view', s.warehouseId);
    return s;
  }

  private async lock(tx: Tx, caller: Caller, shipmentId: string, key: string) {
    const s = await this.fr.lockShipment(tx, shipmentId);
    if (s === null) throw new NotFoundError('Shipment');
    caller.access.require(key, s.warehouseId);
    return s;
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
        targetType: 'shipment',
        targetId: id,
        after: after as Record<string, unknown>,
        reason,
      },
    );
  }
}
