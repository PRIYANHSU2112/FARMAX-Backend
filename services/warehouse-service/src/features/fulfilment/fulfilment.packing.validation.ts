import Joi from 'joi';

import { ID } from '../../middleware/http.js';
import { PAGING } from '../../middleware/paging.js';
import { PACK_CHECKS } from './fulfilment.packing.rules.js';

const VERSION = Joi.number().integer().min(0).required();
const NOTE = Joi.string().trim().max(300).allow(null, '');
const REASON = Joi.string().trim().min(5).max(300).required();
const CM = Joi.number().min(0.1).max(1000).allow(null);
const KG = Joi.number().min(0.001).max(5000).allow(null);
const TAG = Joi.string().trim().max(40).allow(null);
const QTY = Joi.number().integer().min(1).max(100_000);
const KIND = Joi.string().valid('CONTAINER', 'CONSUMABLE');
export const PACKAGE_TYPES = ['BAG', 'BOX', 'PALLET', 'DRUM', 'CAN', 'CASK', 'TANK'] as const;
export const REQUEST_STATUSES = ['OPEN', 'APPROVED', 'REJECTED', 'RECEIVED', 'CANCELLED'] as const;

export const idParams = { params: Joi.object({ id: ID.required() }) };

export const packScan = {
  ...idParams,
  body: Joi.object({
    code: Joi.string()
      .trim()
      .min(1)
      .max(120)
      .required()
      .description('Unit QR, carton / case label, GS1 / GTIN / vendor barcode'),
    qty: Joi.number()
      .integer()
      .min(1)
      .max(10_000)
      .description('Barcode scans only (default 1); labels carry their own count'),
  }),
};

const packageItem = Joi.object({
  materialId: ID.allow(null).description(
    'An active CONTAINER material (size, type and kit come from it)',
  ),
  packageType: Joi.string().valid(...PACKAGE_TYPES),
  count: Joi.number().integer().min(1).max(50).default(1),
  lengthCm: CM,
  widthCm: CM,
  heightCm: CM,
  grossKg: KG,
  netKg: KG,
  shipperTag: TAG,
  loggerSerial: TAG,
  sealNo: TAG,
  coolantCount: Joi.number().integer().min(0).max(50),
  note: NOTE,
});
export const savePackages = {
  ...idParams,
  body: Joi.object({
    stationId: ID.allow(null),
    packages: Joi.array()
      .items(packageItem)
      .max(50)
      .required()
      .description('Replaces the OPEN packages; [] clears them'),
  }),
};

export const verifyPackage = {
  params: Joi.object({ id: ID.required(), packageId: ID.required() }),
  body: Joi.object({
    expectedVersion: VERSION,
    grossKg: Joi.number().min(0.001).max(5000).required(),
    lengthCm: CM,
    widthCm: CM,
    heightCm: CM,
    sealNo: TAG.allow(''),
    checks: Joi.array()
      .items(
        Joi.object({
          key: Joi.string()
            .valid(...PACK_CHECKS)
            .required(),
          passed: Joi.boolean().required(),
        }),
      )
      .length(PACK_CHECKS.length)
      .unique('key')
      .required(),
    photoKeys: Joi.array()
      .items(Joi.string().trim().max(300))
      .max(6)
      .description('Media keys (purpose wms_evidence)'),
    issueNote: NOTE,
  }),
};

export const packComplete = {
  ...idParams,
  body: Joi.object({ stationId: ID.allow(null), note: NOTE }),
};

export const cartonApply = {
  ...idParams,
  body: Joi.object({
    materialId: ID,
    packageCount: Joi.number().integer().min(1).max(50),
    lengthCm: CM,
    widthCm: CM,
    heightCm: CM,
    grossKg: KG,
    stationId: ID.allow(null),
  }),
};

export const stationList = { querystring: Joi.object({ warehouseId: ID, active: Joi.boolean() }) };
export const stationCreate = {
  body: Joi.object({
    warehouseId: ID.required(),
    code: Joi.string()
      .trim()
      .uppercase()
      .pattern(/^[A-Z0-9-]{2,20}$/)
      .required(),
    name: Joi.string().trim().min(2).max(80).required(),
    coldCapable: Joi.boolean(),
    note: NOTE,
  }),
};
export const stationPatch = {
  ...idParams,
  body: Joi.object({
    name: Joi.string().trim().min(2).max(80),
    coldCapable: Joi.boolean(),
    active: Joi.boolean(),
    note: NOTE,
    expectedVersion: VERSION,
  }).or('name', 'coldCapable', 'active', 'note'),
};

const KIT = Joi.array()
  .items(
    Joi.object({
      materialId: ID.required(),
      qty: Joi.number().integer().min(1).max(100).required(),
    }),
  )
  .max(10)
  .unique('materialId');
const materialFields = {
  packageType: Joi.string()
    .valid(...PACKAGE_TYPES)
    .allow(null),
  lengthCm: CM,
  widthCm: CM,
  heightCm: CM,
  maxKg: Joi.number().min(0.001).max(10_000).allow(null).description('Rated load of a container'),
  tareKg: Joi.number().min(0).max(1000).allow(null).description('Own weight of a container'),
  coldCapable: Joi.boolean(),
  kit: KIT.description('Consumables one package of this container uses'),
  uom: Joi.string().trim().uppercase().max(10),
  note: NOTE,
};
export const materialList = { querystring: Joi.object({ kind: KIND, active: Joi.boolean() }) };
export const materialCreate = {
  body: Joi.object({
    code: Joi.string()
      .trim()
      .uppercase()
      .pattern(/^[A-Z0-9-]{2,30}$/)
      .required(),
    name: Joi.string().trim().min(2).max(120).required(),
    kind: KIND.required(),
    ...materialFields,
  }),
};
export const materialPatch = {
  ...idParams,
  body: Joi.object({
    name: Joi.string().trim().min(2).max(120),
    ...materialFields,
    active: Joi.boolean(),
    expectedVersion: VERSION,
  }),
};

export const stockQuery = { querystring: Joi.object({ warehouseId: ID.required(), kind: KIND }) };
export const stockLimits = {
  ...idParams,
  body: Joi.object({
    warehouseId: ID.required(),
    minStock: Joi.number().integer().min(0).max(1_000_000),
    reorderQty: Joi.number().integer().min(0).max(1_000_000),
  }).or('minStock', 'reorderQty'),
};

export const requestList = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string()
      .valid(...REQUEST_STATUSES, 'all')
      .default('all'),
    materialId: ID,
    cursor: PAGING.cursor,
    limit: Joi.number().integer().min(1).max(50).default(20),
  }),
};
export const requestCreate = {
  body: Joi.object({
    warehouseId: ID.required(),
    materialId: ID.required(),
    qty: QTY.required(),
    note: NOTE,
  }),
};
export const requestApprove = {
  ...idParams,
  body: Joi.object({ expectedVersion: VERSION, note: NOTE }),
};
export const requestReject = {
  ...idParams,
  body: Joi.object({ expectedVersion: VERSION, reason: REASON }),
};
export const requestReceive = {
  ...idParams,
  body: Joi.object({ expectedVersion: VERSION, receivedQty: QTY }),
};
export const requestCancel = {
  ...idParams,
  body: Joi.object({ expectedVersion: VERSION, note: NOTE }),
};
