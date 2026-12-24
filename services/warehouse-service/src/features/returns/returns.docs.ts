import Joi from 'joi';

import { IF_VERSION, wmsDoc } from '../../docs/shared.js';

export const RETURNS_AREA = 'Returns & reverse logistics';

const any = Joi.object().unknown(true);
const VERSIONED = `${IF_VERSION} 409 INVALID_STATE outside the allowed statuses.`;
const summary = Joi.object({
  id: Joi.string(),
  returnNo: Joi.string().example('RX-2612-0004'),
  type: Joi.string()
    .valid('CUSTOMER_RETURN', 'RTO', 'FOUND')
    .description('FOUND (D-84): units of a loss case that turned up again'),
  status: Joi.string().valid(
    'EXPECTED',
    'PICKUP_SCHEDULED',
    'PICKED_UP',
    'RECEIVED',
    'INSPECTED',
    'CLOSED',
    'CANCELLED',
  ),
  statusLabel: Joi.string(),
  orderReturnId: Joi.string().allow(null),
  orderReturnNo: Joi.string().allow(null).example('RET-26-0000042'),
  orderId: Joi.string(),
  shipmentId: Joi.string(),
  shipmentNo: Joi.string(),
  warehouseId: Joi.string(),
  biological: Joi.boolean(),
  buyerFault: Joi.boolean()
    .allow(null)
    .description('D-80, RTO: the warehouse checked that the buyer caused the failed delivery'),
  reasonCode: Joi.string()
    .allow(null)
    .description("D-84: the customer's reason; suggests who pays for a bad unit"),
  units: Joi.number().integer().description('RTO: everything that was sent out'),
  receivedUnits: Joi.number().integer(),
  pickupDate: Joi.string().allow(null),
  receivedAt: Joi.string().allow(null),
  closedAt: Joi.string().allow(null),
  version: Joi.number().integer(),
  createdAt: Joi.string(),
  reason: Joi.string().allow(null).description('D-78 (list): RTO failed-delivery reason'),
  productSummary: Joi.string().allow(null),
  valuePaise: Joi.number().integer().allow(null),
  refund: Joi.object().unknown(true).allow(null).description('Future: order-service'),
}).meta({ className: 'WarehouseReturn' });
const lossCase = Joi.object({
  id: Joi.string(),
  caseNo: Joi.string().example('LC-2612-0003'),
  kind: Joi.string()
    .valid('SHORT', 'LOST')
    .description('SHORT = delivered with units missing; LOST = came back with units missing'),
  status: Joi.string().valid('OPEN', 'SUBMITTED', 'CONFIRMED', 'FOUND', 'CANCELLED'),
  statusLabel: Joi.string(),
  shipmentId: Joi.string(),
  shipmentNo: Joi.string(),
  orderId: Joi.string(),
  warehouseId: Joi.string(),
  units: Joi.number().integer().description('Units still missing'),
  valuePaise: Joi.number().integer().description('Their selling value (decides the approver)'),
  borneBy: Joi.string().valid('VENDOR', 'FARMX', 'LOGISTICS').allow(null),
  reason: Joi.string().allow(null),
  approval: Joi.object({ tier: Joi.number().integer(), permission: Joi.string() }).allow(null),
  decidedAt: Joi.string().allow(null),
  version: Joi.number().integer(),
  createdAt: Joi.string(),
}).meta({ className: 'WarehouseLossCase' });

export const returnsDocs = (aud: 'panel' | 'admin') => {
  const d = (s: string, p: string, o: Parameters<typeof wmsDoc>[4] = {}) =>
    wmsDoc(aud, RETURNS_AREA, s, p, o);
  const step = (s: string, p: string, description: string) =>
    d(s, p, { data: any, errors: [404, 409, 422], description: `${description} ${VERSIONED}` });
  return {
    list: d('W17.04–06 Returns at the warehouse', 'returns.view', {
      paginated: true,
      data: Joi.array().items(summary),
      description:
        'Customer returns (approved in order-service) and RTOs (failed deliveries returned). `status` takes one or more comma-separated values (e.g. `EXPECTED,PICKUP_SCHEDULED` = pickups to plan, `PICKED_UP` = to receive, `RECEIVED` = to grade, `INSPECTED` = disposition). Newest first.',
    }),
    kpis: d('D-78 Returns KPIs', 'returns.view', {
      data: any,
      description:
        'Returns created in the range (default the last 30 IST days) by state, with delta against the period before. refundCreditPaise is Future (order-service).',
    }),
    analytics: d('D-78 Returns analytics', 'returns.view', {
      data: any,
      description:
        "Trend per day, reasons (RTO: failed-delivery reason; customer returns: the customer's reason), cycle time, return rate (÷ delivered), damage ratio, value at risk, flow and unit dispositions.",
    }),
    detail: d('W17 Return detail', 'returns.view', {
      data: any,
      errors: [404],
      description:
        'Lines (approved / received / accepted), received units with batch, owner, grade, disposition, who pays (`borneBy`, with a suggested default in `suggestedBorneBy`), pickup, RT receipt and the audit trail.',
    }),
    pickup: step(
      'W17.05 Schedule a reverse pickup',
      'returns.manage',
      'EXPECTED / PICKUP_SCHEDULED (reschedule) → PICKUP_SCHEDULED. Driver and vehicle must be ACTIVE fleet masters. Customer returns only.',
    ),
    pickedUp: step('W17.05 Mark picked up', 'returns.manage', 'PICKUP_SCHEDULED → PICKED_UP.'),
    pickupFail: step(
      'W17.05 Pickup failed',
      'returns.manage',
      'PICKUP_SCHEDULED → EXPECTED with the reason; the attempt is counted.',
    ),
    cancel: step(
      'Cancel an expected return',
      'returns.manage',
      'EXPECTED / PICKUP_SCHEDULED → CANCELLED (before pickup); the order return follows.',
    ),
    receive: step(
      'W17.06 Receive returned goods',
      'inventory.receive',
      'Units into RETURNED with an RT receipt, each on the owner it was sold from. Each line names the batch scanned: it must be a batch this shipment delivered for that order line (409 WRONG_BATCH with `delivered`), and the total per line stays within the approved quantity (409 OVER_RECEIPT). → RECEIVED; order-service is told (`warehouse.return_updated.v1`).',
    ),
    inspect: step(
      'W17.07 Grade the returned units',
      'inventory.receive',
      'Every received unit row gets a grade: RESELLABLE · DAMAGED · EXPIRED · NOT_ELIGIBLE (customer-caused: no credit; customer returns only). Cold-chain returns need `coldChainIntact` per unit. → INSPECTED; acceptedQty (credit-eligible) goes to order-service.',
    ),
    disposition: step(
      'W17.08 Disposition of returned units',
      'inventory.receive (+ quality.hold_release to restock, quality.hold_create to hold)',
      'Per unit: RESTOCK (RESELLABLE only, RETURNED → AVAILABLE; cold chain or a broken chain needs GLOBAL inventory.quarantine_release → 403 SUPER_ADMIN_ONLY) or HOLD / RTV / DISPOSAL (a W14 quality hold from RETURNED; its investigation decides return-to-vendor or disposal). 409 NOT_RESELLABLE / ALREADY_DISPOSED. Every unit done → CLOSED. D-84 who pays: RESTOCK = nobody and RTV = the vendor (its sale is taken back); DISPOSAL needs `borneBy` (VENDOR = its sale is taken back; FARMX / LOGISTICS = the vendor keeps its money and the units are worth ₹0 here, for disposal only); HOLD leaves it open until the hold is decided. A NOT_ELIGIBLE unit is the customer’s loss (409 NOT_ELIGIBLE_TO_VENDOR on RTV). 409 TITLE_PENDING until the shipment is marked fulfilled, when the vendor’s goods change hands only then.',
    ),
    losses: d('D-84 Loss cases', 'returns.view', {
      paginated: true,
      data: Joi.array().items(lossCase),
      description:
        'Units that left on a shipment and neither reached the buyer nor came back. The system opens one case per shipment: SHORT (delivered with units missing) or LOST (came back with units missing). The money of the vendor of these units waits until the case is confirmed. `status` takes one or more comma-separated values. Newest first.',
    }),
    loss: d('D-84 Loss case', 'returns.view', {
      data: any,
      errors: [404],
      description:
        'Missing units per lot (SKU, batch, owner, vendor, unit price), who pays with the reason, evidence, the approver key and the audit trail.',
    }),
    lossSubmit: step(
      'D-84 Say who pays for the lost units',
      'returns.manage',
      'OPEN → SUBMITTED with `borneBy` and a reason. VENDOR = its sale is taken back, nothing is due; FARMX / LOGISTICS = the vendor is paid; LOGISTICS also becomes a claim. The WRITE_OFF approval tier follows the units and their selling value.',
    ),
    lossConfirm: step(
      'D-84 Confirm a loss',
      'the WRITE_OFF tier key of the case (GLOBAL)',
      'SUBMITTED → CONFIRMED: final. From tier 2 another person than the submitter (403 SOD_VIOLATION; Super Admin is exempt).',
    ),
    lossReject: step(
      'D-84 Send a loss case back',
      'the WRITE_OFF tier key of the case (GLOBAL)',
      'SUBMITTED → OPEN with the reason.',
    ),
    lossFound: step(
      'D-84 Lost units turned up',
      'inventory.receive',
      'OPEN / SUBMITTED: units come into RETURNED on a FOUND return (grading and who pays follow there). Nothing left missing → FOUND, else the case is decided again for the rest.',
    ),
  };
};
