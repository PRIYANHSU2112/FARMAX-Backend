import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { wmsDoc } from '../../docs/shared.js';
import { documents } from './fulfilment.control.docs.js';

export const HANDOVER_AREA = 'Handover & tracking';
export const TRACK_TAG = 'WMS · Public tracking';

const attempt = Joi.object({
  attemptNo: Joi.number().integer().example(1),
  outcome: Joi.string().valid('FAILED', 'DELIVERED'),
  reason: Joi.string().allow(null).example('Customer not available'),
  note: Joi.string().allow(null),
  tripId: Joi.string().allow(null),
  actorType: Joi.string().example('DRIVER'),
  at: Joi.string(),
  decision: Joi.string().valid('REATTEMPT', 'RETURN').allow(null),
  slotStart: Joi.string().allow(null),
  slotEnd: Joi.string().allow(null),
  decidedAt: Joi.string().allow(null),
});
const link = Joi.object({
  shipmentId: Joi.string(),
  status: Joi.string().valid('NONE', 'ACTIVE', 'EXPIRED'),
  url: Joi.string()
    .allow(null)
    .example('…/track/••••')
    .description('Always masked: the token is a bearer secret.'),
  expiresAt: Joi.string().allow(null),
  createdAt: Joi.string().allow(null),
});
const message = Joi.object({
  id: Joi.string(),
  templateKey: Joi.string().example('shipment.dispatched'),
  title: Joi.string(),
  body: Joi.string(),
  sms: Joi.string()
    .allow(null)
    .example('FarmX: order FX-2612-0042 has left our warehouse. Track it: …/track/••••'),
  createdAt: Joi.string(),
  deliveries: Joi.array().items(
    Joi.object({
      channel: Joi.string().example('SMS'),
      status: Joi.string().example('SENT'),
      attempts: Joi.number().integer(),
      sentAt: Joi.string().allow(null),
      lastError: Joi.string().allow(null),
    }),
  ),
});

const ROAD =
  'The shipment must be DISPATCHED, OUT_FOR_DELIVERY or DELIVERY_FAILED (409 INVALID_STATE).';

/** D-75 P4 handover (W11.05 documents, W11.10 attempts, W11.13 link + messages). */
export const handoverDocs = (aud: 'panel' | 'admin') => {
  const d = (s: string, p: string, o: Parameters<typeof wmsDoc>[4] = {}) =>
    wmsDoc(aud, HANDOVER_AREA, s, p, o);
  return {
    addDocument: d('W11.05 enter e-way bill / LR copy', 'logistics.dispatch_assign', {
      status: 201,
      data: documents,
      errors: [404, 409, 422],
      description:
        'Entered by hand (the NIC / GSP feed is Future). E-way bill: 12 or 14 digits + `validUntil` in the future (the checklist also needs it valid past departure + route transit time). A new entry of the same type replaces the ACTIVE one (cancelled with "Replaced"). `receipt` = photo / PDF upload (`purpose=wms_document`). Any status from ALLOCATED to DELIVERY_FAILED (409 INVALID_STATE). Optional `Idempotency-Key`.',
      requestExample: {
        docType: 'EWAY_BILL',
        refNo: '331004567890',
        validUntil: '2026-12-12T23:59:00.000Z',
        receipt: null,
      },
    }),
    enterIrn: d('Enter the IRN of the invoice', 'logistics.dispatch_assign', {
      data: documents,
      errors: [404, 409, 422],
      description:
        'D-84: for a B2B invoice that staff uploaded on the government portal. order-service keeps the IRN, prints it and the QR on the invoice PDF, and refuses a QR of another document (409 QR_MISMATCH). The same IRN again changes nothing. 404 = no invoice yet, or not a B2B invoice.',
      requestExample: {
        irn: '3f7a1c0e9b24d5f8a6c1e0b2d4f6a8c0e2b4d6f8a1c3e5b7d9f0a2c4e6b8d0f1',
        ackNo: '112610012345678',
        ackDate: '2026-12-23T10:15:00.000Z',
        signedQr: 'eyJhbGciOiJSUzI1NiJ9.…',
      },
    }),
    cancelDocument: d('W11.05 cancel a document', 'logistics.dispatch_assign', {
      data: documents,
      errors: [404, 409, 422],
      description: 'Reason required; 409 DOC_CANCELLED when already cancelled.',
      requestExample: { reason: 'Wrong vehicle number on the e-way bill' },
    }),
    attempts: d('W11.10 delivery attempts', 'fulfilment.view', {
      data: Joi.object({
        shipmentId: Joi.string(),
        shipmentNo: Joi.string(),
        status: Joi.string(),
        deliveryAttempts: Joi.number().integer(),
        redelivery: Joi.object({
          slotStart: Joi.string(),
          slotEnd: Joi.string().allow(null),
        }).allow(null),
        items: Joi.array().items(attempt),
      }),
      errors: [404],
      description:
        'One row per attempt (failed or delivered) with the REATTEMPT (slot) / RETURN decision. Decide through `POST /fulfilment/exceptions/{id}/resolve` on the DELIVERY exception.',
    }),
    link: d('W11.13 tracking link (masked)', 'fulfilment.view', {
      data: link,
      errors: [404],
      description:
        'Created at dispatch. Expiry: every move before delivery sets now + 30 days; DELIVERED now + 7 days; cancelled / returned now. The URL is never shown (bearer secret): the buyer receives it by SMS only.',
    }),
    rotate: d('W11.13 rotate the tracking link', 'logistics.dispatch_assign', {
      data: link,
      errors: [404, 409],
      description: `Delete + insert in one transaction: the old link answers 410 at once. A REATTEMPT never rotates (the buyer keeps the link). ${ROAD}`,
    }),
    notify: d('W11.13 message the buyer', 'logistics.dispatch_assign', {
      data: Joi.object({
        shipmentId: Joi.string(),
        template: Joi.string(),
        channel: Joi.string(),
        requestedAt: Joi.string(),
        remainingThisHour: Joi.number().integer().example(2),
      }),
      errors: [404, 409, 422],
      description:
        'Publishes `shipment.notify_requested.v1` (ids + template only). `shipment.dispatched` (SMS carries the tracking link, filled in at send time) needs the shipment on the road (409 NOT_DISPATCHED); `shipment.slot_confirmed` needs a re-delivery slot (409 NO_SLOT). At most 3 an hour per shipment (409 NOTIFY_LIMIT).',
      requestExample: { template: 'shipment.dispatched', channel: 'SMS' },
    }),
    notifications: d('W11.13 messages sent (log)', 'fulfilment.view', {
      data: Joi.object({
        shipmentId: Joi.string(),
        available: Joi.boolean().description('false = notification-service did not answer.'),
        items: Joi.array().items(message),
      }),
      errors: [404],
      description:
        "Proxy to notification-service (service token, 2 s timeout): the order's shipment messages with their channel deliveries. Any `/track/…` value is masked again here.",
    }),
  };
};

/** `GET /v1/public/track/{token}`: no login; the token is the credential. */
export const trackDocs: RouteDocs = {
  tag: TRACK_TAG,
  summary: 'Track a shipment (public link)',
  description:
    'Status, ETA, re-delivery window and district; the live position only while OUT_FOR_DELIVERY. No names, phones or addresses. 410 LINK_EXPIRED for an unknown, rotated or expired link (same answer for all three). 30 requests / minute per IP.',
  auth: 'Public: the tracking token in the path is the credential.',
  success: {
    status: 200,
    description: 'Tracking',
    data: Joi.object({
      shipmentNo: Joi.string().example('SHP-2612-0042'),
      orderNo: Joi.string().allow(null),
      status: Joi.string().example('OUT_FOR_DELIVERY'),
      statusLabel: Joi.string().example('Out for delivery'),
      district: Joi.string().allow(null).example('West Godavari'),
      etaAt: Joi.string().allow(null),
      window: Joi.object({ start: Joi.string(), end: Joi.string().allow(null) }).allow(null),
      position: Joi.object({ lat: Joi.number(), lng: Joi.number() }).allow(null),
      positionAt: Joi.string().allow(null),
      steps: Joi.array().items(Joi.object({ key: Joi.string(), at: Joi.string().allow(null) })),
    }),
  },
  errors: [410, 422] as never,
};
