import Joi from 'joi';

import { DAY, EXPECTED_VERSION, ID, PAGE, REASON, idParams } from '../../middleware/http.js';

import { DOC_TYPES, LINE_STATES, QUOTATION_STATUSES } from './procurement.rules.js';

const QTY = Joi.number().integer().min(0).max(1_000_000);
const NOTE = Joi.string().trim().max(500).allow(null, '');
const LADDER = Joi.string().trim().max(40).allow(null);
const MOBILE = Joi.string()
  .trim()
  .pattern(/^(\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}$/)
  .messages({ 'string.pattern.base': 'must be a 10-digit Indian mobile number' });
const VEHICLE = Joi.string()
  .trim()
  .min(4)
  .max(16)
  .pattern(/^[A-Za-z0-9 -]+$/)
  .messages({ 'string.pattern.base': 'must be a vehicle number, e.g. AP 37 BC 2210' });

export const V = {
  quotations: { querystring: Joi.object({ status: Joi.string().valid(...QUOTATION_STATUSES), ...PAGE }) },
  adminQuotations: { querystring: Joi.object({ status: Joi.string().valid(...QUOTATION_STATUSES), vendorId: ID, ...PAGE }) },
  create: {
    body: Joi.object({
      source: Joi.string().valid('MANUAL', 'FORECAST').default('MANUAL'),
      warehouseId: ID.allow(null).description('Delivery node you propose (FarmX confirms it at accept)'),
      validUntil: DAY.description('Default: 30 days from today'),
      note: NOTE,
      lines: Joi.array()
        .items(
          Joi.object({
            rateId: Joi.string().trim().max(60).required().description('From the rate card, e.g. VAG-2612-00001/r3'),
            quantity: QTY.min(1).required(),
            saleOrReturn: Joi.boolean().default(false),
            ladder: LADDER,
          }),
        )
        .max(200)
        .description('Omit: one suggested line per quotable SKU of your rate card'),
    })
      .empty(null)
      .default({}),
  },
  update: {
    ...idParams,
    body: Joi.object({
      lines: Joi.array()
        .items(
          Joi.object({
            lineId: Joi.string().pattern(/^\d{1,3}$/).required(),
            quantity: QTY,
            saleOrReturn: Joi.boolean(),
            ladder: LADDER,
            state: Joi.string().valid(...LINE_STATES.filter((s) => s !== 'SUGGESTED')),
          }),
        )
        .max(200),
      warehouseId: ID.allow(null),
      validUntil: DAY,
      note: NOTE,
      expectedVersion: Joi.number().integer().min(0),
    }),
  },
  withdraw: { ...idParams, body: Joi.object({ reason: REASON.required() }) },
  accept: {
    ...idParams,
    body: Joi.object({
      destWarehouseId: ID.required().description('Delivery node of the PO'),
      requiredBy: DAY.required().description('PO delivery date'),
      note: NOTE,
      expectedVersion: EXPECTED_VERSION,
    }),
  },
  decide: { ...idParams, body: Joi.object({ reason: REASON.required(), expectedVersion: EXPECTED_VERSION }) },
  rateCard: { querystring: Joi.object({ vendorId: ID.required() }) },
  orders: { querystring: Joi.object({ ...PAGE }) },
  adminOrders: { querystring: Joi.object({ vendorId: ID.required(), ...PAGE }) },
  adminOrder: { ...idParams, querystring: Joi.object({ vendorId: ID.required() }) },
  document: {
    ...idParams,
    body: Joi.object({
      type: Joi.string()
        .valid(...DOC_TYPES)
        .required(),
      receipt: Joi.string().trim().max(4000).required().description('Signed receipt from `POST /v1/upload?purpose=vendor_document`'),
      docNo: Joi.string().trim().max(40).allow(null, ''),
      amount: Joi.number().min(0).max(100_000_000).precision(2).allow(null).description('Proforma total incl. GST (₹)'),
      validUntil: DAY.allow(null).description('E-way bill: valid through'),
    }),
  },
  documentFile: { params: Joi.object({ id: ID.required(), docId: ID.required() }) },
  dispatch: {
    ...idParams,
    body: Joi.object({
      vehicleNo: VEHICLE.required(),
      driverName: Joi.string().trim().min(2).max(120).required(),
      driverMobile: MOBILE.required(),
      loggerId: Joi.string().trim().max(40).allow(null, '').description('Temperature logger (required for cold-chain SKUs)'),
      etaAt: Joi.date().iso().description('Default: 24 hours from now'),
      lines: Joi.array()
        .items(Joi.object({ variantId: ID.required(), qty: QTY.min(1).required() }))
        .min(1)
        .max(200)
        .description('Omit: everything still open on the PO'),
    }),
  },
  match: {
    body: Joi.object({
      vendorId: ID.required(),
      poId: ID.required(),
      asnId: ID.allow(null).required(),
      lines: Joi.array()
        .items(
          Joi.object({
            variantId: ID.required(),
            item: Joi.string().max(300).required(),
            poQty: Joi.number().integer().min(0).required(),
            poRate: Joi.string().allow(null).required(),
            gstRate: Joi.number().allow(null),
            grnQty: Joi.number().integer().allow(null).required(),
          }),
        )
        .max(200)
        .required(),
    }),
  },
};
