import { INWARD_EWAY_NO, INWARD_EWAY_NO_TEXT } from '@farmx/common/gst';
import Joi from 'joi';

import { ID, REASON, RES_CODE, VERSION } from '../../middleware/http.js';
import { PAGING } from '../../middleware/paging.js';
import { ASN_HOLD_REASONS, VENDOR_DOC_TYPES } from './gate.rules.js';

/** Joi request schemas of the gate & weighbridge routes (D-62). */

const DATE = Joi.string()
  .pattern(/^\d{4}-\d{2}-\d{2}$/)
  .messages({ 'string.pattern.base': 'must be a date YYYY-MM-DD' });
const ISO = Joi.string().isoDate();
/** Printed in groups of four, so spaces are dropped. */
const INWARD_EWAY = Joi.string()
  .replace(/\s+/g, '')
  .pattern(INWARD_EWAY_NO)
  .messages({ 'string.pattern.base': INWARD_EWAY_NO_TEXT });
const DOC_REF = Joi.string()
  .trim()
  .max(60)
  .allow(null, '')
  .when('docType', { is: 'EWAY_BILL', then: INWARD_EWAY });
const REG = Joi.string()
  .trim()
  .min(4)
  .max(16)
  .pattern(/^[A-Za-z0-9 -]+$/)
  .messages({ 'string.pattern.base': 'must be a vehicle number, e.g. AP 37 BC 2210' });
const MOBILE = Joi.string()
  .trim()
  .pattern(/^(\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}$/)
  .messages({ 'string.pattern.base': 'must be a 10-digit Indian mobile number' });
const NAME = Joi.string().trim().min(2).max(120);
const NOTE = Joi.string().trim().max(500).allow(null, '');
const KG = Joi.number().positive().max(200_000).precision(2);
const QTY = Joi.number().integer().min(1).max(1_000_000);
const VEHICLE_TYPE = Joi.string().valid(
  'MINI_TRUCK',
  'LCV',
  'TRUCK',
  'HEAVY_TRUCK',
  'MULTI_AXLE',
  'REEFER',
  'TRACTOR_TRAILER',
  'OTHER',
);
const PURPOSE = Joi.string().valid(
  'INBOUND_CONSIGNMENT',
  'STOCK_TRANSFER',
  'CUSTOMER_RETURN',
  'OTHER',
  'DISPATCH_TRIP',
);
export const DOC_TYPES = [
  'PURCHASE_ORDER',
  'DELIVERY_CHALLAN',
  'INVOICE',
  'EWAY_BILL',
  'RC_BOOK',
  'PERMIT',
  'INSURANCE',
  'DRIVER_LICENCE',
  'OTHER',
  'BATCH_COA',
  'LR_RECEIPT',
] as const;
const DOC_TYPE = Joi.string().valid(...DOC_TYPES);
const RECEIPT = Joi.string()
  .max(2048)
  .description('Signed receipt of `POST /v1/upload?purpose=gate_document`.');
const PAGE = { cursor: PAGING.cursor, limit: PAGING.limit };
/** D-78: lists the Figma shows with page numbers also take `page` (then `meta.total` is returned). */
const PAGED = { ...PAGE, page: PAGING.page };

const wh = { warehouseId: ID.required() };
export const whQuery = { querystring: Joi.object(wh) };
export const whDateQuery = { querystring: Joi.object({ ...wh, date: DATE }) };
export const liveQuery = {
  querystring: Joi.object({
    ...wh,
    tab: Joi.string()
      .valid('AT_GATE', 'WEIGHBRIDGE', 'BLOCKED', 'ON_HOLD', 'CLEARED')
      .default('AT_GATE'),
    // D-78 gate queue: search + numbered pages (default: the latest 50, as before).
    q: Joi.string().trim().max(60),
    page: PAGING.page,
    limit: Joi.number().integer().min(1).max(100).default(50),
  }),
};
export const whPageQuery = { querystring: Joi.object({ ...wh, ...PAGE }) };
export const idParam = { params: Joi.object({ id: ID.required() }) };
const passNoParam = Joi.object({
  passNo: Joi.string()
    .pattern(/^GP[IO]-\d{4}-\d{4,}$/)
    .required()
    .messages({ 'string.pattern.base': 'must be a gate pass number, e.g. GPI-2611-0042' }),
});
export const passNoParams = { params: passNoParam };
const reasonBody = Joi.object({ reason: REASON.required() });

// ── lookups ──

export const purchaseOrdersQuery = {
  querystring: Joi.object({
    ...wh,
    vendorId: ID,
    q: Joi.string().trim().max(40),
    limit: PAGING.limit,
  }),
};
export const productsQuery = {
  querystring: Joi.object({
    ...wh,
    q: Joi.string().trim().min(2).max(60).required(),
    limit: PAGING.limit,
  }),
};

// ── dashboard ──

const TAB = Joi.string().valid(
  'all',
  'expected',
  'arrived',
  'inProgress',
  'blocked',
  'completed',
  'IN_TRANSIT',
  'AT_DOCK',
  'RECEIVING',
  'RECEIVED',
);
const listFilters = {
  ...wh,
  statuses: Joi.string()
    .pattern(
      /^(expected|arrived|inProgress|blocked|completed)(,(expected|arrived|inProgress|blocked|completed))*$/,
    )
    .messages({
      'string.pattern.base':
        'comma-separated tabs: expected, arrived, inProgress, blocked, completed',
    }),
  q: Joi.string().trim().max(60),
  bayId: ID,
  from: DATE,
  to: DATE,
};
export const shipmentsQuery = { querystring: Joi.object({ ...listFilters, tab: TAB, ...PAGED }) };
export const countsQuery = { querystring: Joi.object(listFilters) };

// ── shipments ──

const LINES = Joi.array()
  .items(Joi.object({ variantId: ID.required(), expectedQty: QTY.required() }))
  .min(1)
  .max(100);
const DOCS = Joi.array()
  .items(
    Joi.object({
      docType: DOC_TYPE.required(),
      receipt: RECEIPT.allow(null),
      refNo: DOC_REF,
      validUntil: DATE.allow(null),
      note: NOTE,
    }),
  )
  .max(20);
const shipmentFields = {
  purpose: PURPOSE,
  vendorId: ID.allow(null),
  restockRequestId: ID.allow(null).description('PO = approved PROCUREMENT restock request.'),
  vendorPoNo: Joi.string().trim().max(40).allow(null, ''),
  transferId: ID.allow(null),
  sourceLocation: Joi.string().trim().max(160).allow(null, ''),
  transportType: VEHICLE_TYPE,
  etaAt: ISO,
  plannedVehicleRegNo: REG.allow(null, ''),
  plannedDriverName: NAME.allow(null, ''),
  plannedDriverMobile: MOBILE.allow(null, ''),
  dockDoorId: ID.allow(null),
  invoiceNetKg: KG.allow(null),
  invoiceGrossKg: KG.allow(null),
  palletCount: Joi.number().integer().min(0).max(500).allow(null),
  notes: NOTE,
};
const netNotAboveGross: Joi.CustomValidator<{
  invoiceNetKg?: number | null;
  invoiceGrossKg?: number | null;
}> = (value, helpers) =>
  typeof value.invoiceNetKg === 'number' &&
  typeof value.invoiceGrossKg === 'number' &&
  value.invoiceNetKg > value.invoiceGrossKg
    ? helpers.message({ custom: '"invoiceGrossKg" must not be below "invoiceNetKg"' })
    : value;
export const shipmentSchema = {
  body: Joi.object({
    ...wh,
    ...shipmentFields,
    transportType: VEHICLE_TYPE.required(),
    etaAt: ISO.required(),
    // D-75: an outbound DISPATCH_TRIP truck carries no expected products.
    // Base array with .when (not Joi.when): the admin form keeps the line editor.
    lines: LINES.when('purpose', {
      is: 'DISPATCH_TRIP',
      then: Joi.array().min(0).default([]),
      otherwise: Joi.required(),
    }),
    documents: DOCS,
  }).custom(netNotAboveGross),
};
export const previewSchema = {
  body: Joi.object({
    ...wh,
    ...shipmentFields,
    transportType: VEHICLE_TYPE.default('TRUCK'),
    etaAt: ISO.required(),
    lines: Joi.array()
      .items(Joi.object({ variantId: ID.required(), expectedQty: QTY.required() }))
      .max(100)
      .default([]),
    documents: DOCS,
  }).custom(netNotAboveGross),
};
export const shipmentUpdateSchema = {
  ...idParam,
  body: Joi.object({ ...shipmentFields, lines: LINES, expectedVersion: VERSION.required() })
    .min(2)
    .custom(netNotAboveGross),
};
export const cancelSchema = { ...idParam, body: reasonBody };
export const attachDocSchema = {
  ...idParam,
  body: Joi.object({
    docType: DOC_TYPE.required(),
    receipt: RECEIPT.allow(null),
    refNo: DOC_REF,
    validUntil: DATE.allow(null),
    note: NOTE,
  }).or('receipt', 'refNo'),
};
export const docParams = { params: Joi.object({ id: ID.required(), docId: ID.required() }) };
export const docIdParams = { params: Joi.object({ docId: ID.required() }) };
export const verifyDocSchema = {
  ...docIdParams,
  body: Joi.object({
    decision: Joi.string().valid('VERIFIED', 'REJECTED', 'EXEMPTED').required(),
    refNo: Joi.string().trim().max(60).allow(null, ''),
    validUntil: DATE.allow(null),
    note: NOTE,
  }),
};

// ── entries ──

export const arrivalsQuery = {
  querystring: Joi.object({ ...wh, q: Joi.string().trim().max(60), limit: PAGING.limit }),
};
const GROSS = Joi.object({
  weightKg: KG.required(),
  scaleId: ID.allow(null),
  slipNo: Joi.string().trim().max(40).allow(null, ''),
  slipReceipt: RECEIPT.allow(null),
});
/** Manual reefer reading (°C, one decimal). */
const TEMP_C = Joi.number().min(-40).max(40).precision(1).allow(null);
const TRANSPORTER = Joi.string().trim().max(120).allow(null, '');
const SEAL_NO = Joi.string()
  .trim()
  .max(40)
  .pattern(/^[A-Za-z0-9/_ -]+$/)
  .allow(null, '')
  .messages({ 'string.pattern.base': 'letters, digits, space, "-", "_" or "/"' });
export const SEAL_CONDITIONS = ['INTACT', 'BROKEN', 'MISSING'] as const;
export const VARIANCE_TYPES = ['OVERWEIGHT', 'UNDERWEIGHT', 'EXCESS_LOAD'] as const;
export const VARIANCE_REASONS = [
  'MOISTURE',
  'PACKAGING_WEIGHT',
  'SHORT_LOADED',
  'EXTRA_MATERIAL',
  'SCALE_DIFFERENCE',
  'OTHER',
] as const;
export const entrySchema = {
  body: Joi.object({
    shipmentId: ID.required(),
    vehicleRegNo: REG.required(),
    vehicleType: VEHICLE_TYPE.required(),
    driverName: NAME.required(),
    driverMobile: MOBILE.required(),
    driverLicenceNo: Joi.string().trim().max(30).allow(null, ''),
    driverLicenceValidUntil: DATE.allow(null),
    reeferTempC: TEMP_C,
    driverVerified: Joi.boolean(),
    arrivedAt: ISO,
    dockDoorId: ID.required().description('D-74 W5.05: the bay is required'),
    plateNote: Joi.string().trim().max(300).allow(null, ''),
    transporterName: TRANSPORTER,
    sealNo: SEAL_NO,
    appointmentId: ID.allow(null).description('D-78: the dock appointment the truck came for'),
    gross: GROSS,
  }),
};
export const entryPatchSchema = {
  ...idParam,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    vehicleRegNo: REG,
    vehicleType: VEHICLE_TYPE,
    driverName: NAME,
    driverMobile: MOBILE,
    driverLicenceNo: Joi.string().trim().max(30).allow(null, ''),
    driverLicenceValidUntil: DATE.allow(null),
    reeferTempC: TEMP_C,
    driverVerified: Joi.boolean(),
    dockDoorId: ID,
    plateNote: Joi.string().trim().max(300).allow(null, ''),
    transporterName: TRANSPORTER,
    sealNo: SEAL_NO,
    seal: Joi.object({
      condition: Joi.string()
        .valid(...SEAL_CONDITIONS)
        .required(),
      photoReceipt: RECEIPT.allow(null),
    }).description('D-78 seal check; the caller is recorded as the verifier'),
  }).min(2),
};
export const entriesQuery = {
  querystring: Joi.object({
    ...wh,
    flag: Joi.string().valid('NO_RECEIPT').required(),
    limit: PAGING.limit,
  }),
};
export const approveSchema = {
  ...idParam,
  body: Joi.object({
    remarks: NOTE,
    driverVerified: Joi.boolean(),
    ewayBill: Joi.object({
      refNo: INWARD_EWAY.required(),
      validUntil: DATE.required(),
    }).allow(null),
  }),
};
/** D-79 P6 #214 / #215. */
export const verifyDocumentsSchema = {
  ...idParam,
  body: Joi.object({
    rejected: Joi.array()
      .items(Joi.object({ docId: ID.required(), note: REASON.required() }))
      .max(20),
    note: NOTE,
  })
    .empty(null)
    .default({}),
};
export const notifyVendorSchema = {
  ...idParam,
  body: Joi.object({
    docTypes: Joi.array()
      .items(Joi.string().valid(...VENDOR_DOC_TYPES))
      .min(1)
      .max(4)
      .unique()
      .required(),
    note: REASON.required(),
  }),
};

export const blockSchema = {
  ...idParam,
  body: Joi.object({
    reason: Joi.string()
      .valid(
        'MISSING_DOCUMENT',
        'INVALID_DOCUMENT',
        'EWAY_BILL_EXPIRED',
        'VEHICLE_MISMATCH',
        'DRIVER_UNVERIFIED',
        'SECURITY_CONCERN',
        'OTHER',
      )
      .required(),
    holdLocation: Joi.string().trim().max(120).allow(null, ''),
    remarks: REASON.required(),
  }),
};
export const remarksSchema = { ...idParam, body: Joi.object({ remarks: REASON.required() }) };
export const turnAwaySchema = {
  ...idParam,
  body: Joi.object({
    reason: REASON.required(),
    shipmentAction: Joi.string().valid('REEXPECT', 'CANCEL').required(),
  }),
};
export const unloadedSchema = {
  ...idParam,
  body: Joi.object({ reason: Joi.string().trim().max(500).allow(null, '') })
    .empty(null)
    .default({}),
};
export const emptyBody = { ...idParam, body: Joi.object({}).empty(null).default({}) };

// ── passes ──

export const scanSchema = { body: Joi.object({ qrToken: Joi.string().max(1024).required() }) };
export const reissueSchema = { ...passNoParams, body: reasonBody };

// ── weighbridge ──

export const lookupQuery = { querystring: Joi.object({ ...wh, regNo: REG.required() }) };
export const weighSchema = {
  ...idParam,
  body: Joi.object({
    kind: Joi.string().valid('GROSS', 'TARE', 'EXIT_CHECK').required(),
    weightKg: KG.required(),
    scaleId: ID.allow(null),
    slipNo: Joi.string().trim().max(40).allow(null, ''),
    slipReceipt: RECEIPT.allow(null),
  }),
};
/** D-78 N05 weighbridge history (range defaults to the last 7 days). */
export const weighHistoryQuery = {
  querystring: Joi.object({ ...wh, from: DATE, to: DATE, vehicleRegNo: REG, ...PAGED }),
};
/** D-78 (D13): one more product on a shipment that is already at the gate. */
export const addLineSchema = {
  ...idParam,
  body: Joi.object({
    variantId: ID.required(),
    expectedQty: QTY.required(),
    expectedVersion: VERSION.required(),
    reason: REASON.required(),
  }),
};
export const holdSchema = {
  ...idParam,
  body: Joi.object({
    reasonCode: Joi.string().valid('MANUAL', 'WEIGHT_VARIANCE').default('MANUAL'),
    note: REASON.allow(null, '').when('reasonCode', {
      is: 'WEIGHT_VARIANCE',
      otherwise: REASON.required(),
    }),
    varianceType: Joi.string()
      .valid(...VARIANCE_TYPES)
      .allow(null),
    varianceReason: Joi.string()
      .valid(...VARIANCE_REASONS)
      .allow(null),
  }),
};
export const OVERRIDE_REASONS = [
  'SENSOR_UNAVAILABLE',
  'SCALE_ERROR',
  'CORRECTION',
  'OTHER',
] as const;
export const resolveSchema = {
  ...idParam,
  body: Joi.object({
    resolution: Joi.string()
      .valid('ACCEPT_VARIANCE', 'REWEIGH', 'ACCEPT_WITH_DEBIT_NOTE')
      .required(),
    note: REASON.required(),
    reweigh: Joi.object({
      kind: Joi.string().valid('GROSS', 'TARE').required(),
      weightKg: KG.required(),
      scaleId: ID.allow(null),
      slipNo: Joi.string().trim().max(40).allow(null, ''),
    })
      .allow(null)
      .when('resolution', { is: 'REWEIGH', then: Joi.required() }),
  }),
};
export const overrideSchema = {
  ...idParam,
  body: Joi.object({
    weightKg: KG.required(),
    reasonCode: Joi.string()
      .valid(...OVERRIDE_REASONS)
      .required(),
    reason: REASON.required(),
    scaleId: ID.allow(null),
  }),
};
export const reviewSchema = {
  ...idParam,
  body: Joi.object({ decision: Joi.string().valid('APPROVE', 'REJECT').required(), note: NOTE }),
};
export const approvalsQuery = { querystring: Joi.object({ ...wh, limit: PAGING.limit }) };
export const outwardPassSchema = {
  ...idParam,
  body: Joi.object({ emptyTruckVerified: Joi.boolean(), remarks: NOTE }).empty(null).default({}),
};

// ── appointments ──

export const bookSchema = {
  body: Joi.object({
    ...wh,
    vendorId: ID.required(),
    restockRequestId: ID.allow(null),
    asnId: ID.allow(null),
    inboundShipmentId: ID.allow(null),
    slotStart: ISO.required(),
    dockDoorId: ID.required(),
    loadQty: Joi.number().positive().max(100_000).allow(null),
    // D-78 dock board card (information only: the booked window stays the slot length)
    unloadMinutes: Joi.number().integer().min(5).max(720).allow(null),
    storageClass: Joi.string().valid('AMB', 'AMB_CTL', 'CC_REF', 'CC_FRZ', 'HAZ').allow(null),
    priority: Joi.string().valid('HIGH', 'NORMAL', 'LOW').allow(null),
  }).custom(
    (
      v: {
        restockRequestId?: string | null;
        asnId?: string | null;
        inboundShipmentId?: string | null;
      },
      h,
    ) =>
      (v.restockRequestId ?? v.asnId ?? v.inboundShipmentId ?? null) === null
        ? h.message({ custom: 'link a PO (restockRequestId), an ASN or a shipment' })
        : v,
  ),
};
export const apptQuery = { ...idParam, querystring: Joi.object(wh) };
export const apptListQuery = {
  querystring: Joi.object({ ...wh, date: DATE, from: DATE, to: DATE, ...PAGED }).oxor(
    'date',
    'from',
  ),
};
export const rescheduleSchema = {
  ...idParam,
  body: Joi.object({ ...wh, slotStart: ISO.required(), dockDoorId: ID.allow(null) }),
};
export const apptActionSchema = { ...idParam, body: Joi.object(wh) };
export const apptCancelSchema = {
  ...idParam,
  body: Joi.object({ ...wh, reason: REASON.required() }),
};

// ── ASN ──

const ASN_STATUS = Joi.string().valid(
  'RECEIVED',
  'PENDING',
  'MATCHED',
  'UNMATCHED',
  'PARTIALLY_CONVERTED',
  'CONVERTED',
  'CANCELLED',
);
export const asnListQuery = {
  querystring: Joi.object({
    ...wh,
    status: ASN_STATUS,
    tab: Joi.string().valid(
      'ALL',
      'ASN_SUBMITTED',
      'UNDER_VERIFICATION',
      'VERIFIED',
      'EXPECTED',
      'ON_HOLD',
    ),
    q: Joi.string().trim().max(60),
    from: DATE,
    to: DATE,
    ...PAGED,
  }),
};
// D-78 vendor reminder / hold before arrival / correction request
const REMINDER = {
  channel: Joi.string().valid('VENDOR_PORTAL', 'EMAIL').default('VENDOR_PORTAL'),
  message: NOTE,
};
export const asnRemindSchema = { ...idParam, body: Joi.object(REMINDER).empty(null).default({}) };
export const poRemindSchema = {
  body: Joi.object({ ...wh, restockRequestId: ID.required(), ...REMINDER }),
};
export const asnHoldSchema = {
  ...idParam,
  body: Joi.object({
    reasonCode: Joi.string()
      .valid(...Object.keys(ASN_HOLD_REASONS))
      .required(),
    note: NOTE.when('reasonCode', { is: 'OTHER', then: REASON.required() }),
  }),
};
export const asnReleaseSchema = {
  ...idParam,
  body: Joi.object({ note: NOTE }).empty(null).default({}),
};
export const asnCorrectionSchema = {
  ...idParam,
  body: Joi.object({
    note: REASON.required(),
    fields: Joi.array()
      .items(
        Joi.string().valid(
          'VEHICLE',
          'QUANTITY',
          'PO_REFERENCE',
          'ETA',
          'CARRIER',
          'DOCUMENTS',
          'OTHER',
        ),
      )
      .unique()
      .max(7),
  }),
};
const asnBody = {
  vendorId: ID.required(),
  vendorAsnRef: Joi.string()
    .trim()
    .max(40)
    .pattern(/^[A-Za-z0-9/_-]+$/)
    .required()
    .messages({ 'string.pattern.base': 'letters, digits, "-", "_" or "/"' }),
  restockRequestId: ID.allow(null),
  vehicleRegNo: REG.allow(null, ''),
  etaAt: ISO.required(),
  declaredNetKg: KG.allow(null),
  notes: NOTE,
  transportType: VEHICLE_TYPE.allow(null),
  carrierName: Joi.string().trim().max(120).allow(null, ''),
  is3pl: Joi.boolean(),
  driverName: NAME.allow(null, ''),
  driverMobile: MOBILE.allow(null, ''),
  sourceLocation: Joi.string().trim().max(160).allow(null, ''),
  lines: Joi.array()
    .items(
      Joi.object({
        variantId: ID.required(),
        qty: QTY.required(),
        declaredNetKg: KG.allow(null),
        uom: Joi.string().trim().max(20).allow(null, ''),
        ownerType: Joi.string().valid('FARMX', 'SOR', 'JIT').allow(null),
        description: Joi.string().trim().max(300).allow(null, ''),
      }),
    )
    .min(1)
    .max(100)
    .required(),
};
export const asnSchema = { body: Joi.object({ ...wh, ...asnBody }) };
export const asnInternalSchema = {
  body: Joi.object({
    ...wh,
    ...asnBody,
    // D-79 P6: vendor-portal papers (media keys already checked by vendor-service).
    documents: Joi.array()
      .items(
        Joi.object({
          type: Joi.string()
            .valid(...VENDOR_DOC_TYPES)
            .required(),
          docNo: Joi.string().trim().max(60).allow(null, ''),
          validUntil: DATE.allow(null),
          fileKey: Joi.string().trim().max(300).required(),
          fileName: Joi.string().trim().max(160).required(),
          size: Joi.number().integer().min(1).required(),
          mime: Joi.string().trim().max(60).required(),
        }),
      )
      .max(8),
  }),
};
export const matchSchema = { ...idParam, body: Joi.object({ restockRequestId: ID.required() }) };
export const linkShipmentSchema = { ...idParam, body: Joi.object({ shipmentId: ID.required() }) };
export const requestDocSchema = {
  ...idParam,
  body: Joi.object({ docType: DOC_TYPE.required(), note: NOTE }),
};
export const convertSchema = {
  ...idParam,
  body: Joi.object({
    lines: Joi.array()
      .items(Joi.object({ lineNo: Joi.number().integer().min(1).required(), qty: QTY.required() }))
      .min(1)
      .max(100),
    vehicleRegNo: REG.allow(null, ''),
    transportType: VEHICLE_TYPE,
    etaAt: ISO,
    dockDoorId: ID.allow(null),
    plannedDriverName: NAME.allow(null, ''),
    plannedDriverMobile: MOBILE.allow(null, ''),
  })
    .empty(null)
    .default({}),
};

// ── visitors & security ──

export const visitorsQuery = {
  querystring: Joi.object({
    ...wh,
    status: Joi.string().valid('PENDING', 'ON_SITE', 'CHECKED_OUT', 'DENIED'),
    date: DATE,
    q: Joi.string().trim().max(60),
    ...PAGE,
  }),
};
export const visitorSchema = {
  body: Joi.object({
    ...wh,
    name: NAME.required(),
    mobile: MOBILE.allow(null, ''),
    company: Joi.string().trim().max(120).allow(null, ''),
    purpose: Joi.string().trim().min(2).max(80).required(),
    hostLabel: Joi.string().trim().max(120).allow(null, ''),
    hostUserId: ID.allow(null),
    gateEntryId: ID.allow(null),
    checkIn: Joi.boolean(),
  }),
};
export const outwardQuery = {
  querystring: Joi.object({
    ...wh,
    status: Joi.string().valid('PENDING_AUTH', 'AUTHORIZED', 'EXITED', 'REJECTED'),
    date: DATE,
    ...PAGE,
  }),
};
export const outwardSchema = {
  body: Joi.object({
    ...wh,
    material: Joi.string().trim().min(2).max(160).required(),
    qty: Joi.number().positive().max(1_000_000).precision(2).required(),
    unit: Joi.string().trim().min(1).max(20).required(),
    vehicleRegNo: REG.allow(null, ''),
    receiver: Joi.string().trim().max(120).allow(null, ''),
    remarks: NOTE,
  }),
};
export const noteSchema = { ...idParam, body: Joi.object({ note: NOTE }).empty(null).default({}) };
const CHECK = Joi.string().valid('PASS', 'FAIL', 'NA');
export const checksQuery = {
  querystring: Joi.object({
    ...wh,
    result: Joi.string().valid('CLEAR', 'HOLD'),
    open: Joi.boolean(),
    ...PAGE,
  }),
};
export const checkSchema = {
  body: Joi.object({
    ...wh,
    subjectType: Joi.string().valid('ENTRY', 'VISITOR', 'OUTWARD').required(),
    subjectId: ID.required(),
    identityCheck: CHECK,
    plateCheck: CHECK,
    outwardCheck: CHECK,
    remarks: NOTE,
  }),
};
export const resolveCheckSchema = {
  ...idParam,
  body: Joi.object({ note: REASON.required(), deny: Joi.boolean() }),
};

// ── admin: scales + settings ──

const scaleFields = {
  code: RES_CODE,
  name: Joi.string().trim().min(2).max(80),
  maxCapacityKg: Joi.number().positive().max(200_000),
  divisionKg: Joi.number().positive().max(1_000),
  calibratedAt: DATE.allow(null),
  calibrationValidUntil: DATE.allow(null),
  status: Joi.string().valid('ACTIVE', 'INACTIVE', 'MAINTENANCE'),
};
export const scaleCreateSchema = {
  ...idParam,
  body: Joi.object({
    ...scaleFields,
    code: RES_CODE.required(),
    name: scaleFields.name.required(),
    maxCapacityKg: scaleFields.maxCapacityKg.required(),
  }),
};
export const scaleParams = { params: Joi.object({ id: ID.required(), scaleId: ID.required() }) };
export const scaleUpdateSchema = {
  ...scaleParams,
  body: Joi.object({ ...scaleFields, expectedVersion: VERSION.required() }).min(2),
};
const PCT = Joi.number().min(0).max(25);
const purposeMap = (item: Joi.Schema) =>
  Joi.object({
    INBOUND_CONSIGNMENT: item,
    STOCK_TRANSFER: item,
    CUSTOMER_RETURN: item,
    OTHER: item,
  });
export const settingsSchema = {
  ...idParam,
  body: Joi.object({
    'gate.weightTolerance': Joi.object({
      pct: PCT.required(),
      minKg: Joi.number().min(0).max(5_000).required(),
    }),
    'gate.packagingAllowance': purposeMap(
      Joi.object({ pct: PCT.required(), perPalletKg: Joi.number().min(0).max(200).required() }),
    ),
    'gate.requiredDocs': purposeMap(Joi.array().items(DOC_TYPE).unique().max(9)),
    'gate.slotMinutes': Joi.number().integer().valid(30, 45, 60, 90, 120),
    'gate.delayGraceMinutes': Joi.number().integer().min(0).max(240),
    'gate.grossRequired': Joi.boolean(),
    'gate.exitCheckOnReject': Joi.boolean(),
    'gate.passValidityHours': Joi.number().integer().min(1).max(168),
    'gate.visitorRetentionDays': Joi.number().integer().min(7).max(3650),
    'gate.driverRetentionDays': Joi.number().integer().min(30).max(3650),
  }).min(1),
};
