import Joi from 'joi';

import { DATE, ID, PAGE, REASON, VERSION } from '../../middleware/http.js';

const PAISE = Joi.number().integer().min(0).max(100_000_000);
const GRAMS = Joi.number().integer().min(0).max(100_000_000);
const KM = Joi.number().integer().min(1).max(5_000);
const BP = Joi.number().integer().min(0).max(10_000);
const PIN = Joi.string().pattern(/^[1-9]\d{5}$/);
const CODE = Joi.string().pattern(/^[A-Z][A-Z0-9_]{1,29}$/);

export const idParam = { params: Joi.object({ id: ID.required() }) };
const versionQuery = { querystring: Joi.object({ expectedVersion: VERSION.required() }) };
export const deleteByVersion = { ...idParam, ...versionQuery };

const vehicleFields = {
  name: Joi.string().trim().min(2).max(80),
  maxGrams: GRAMS.min(1),
  maxKm: KM.allow(null),
  coldCapable: Joi.boolean(),
  isCourier: Joi.boolean(),
  minDrops: Joi.number().integer().min(1).max(500).allow(null),
  warehouseIds: Joi.array().items(ID).unique().max(50),
};
export const createVehicleTypeBody = {
  body: Joi.object({
    code: CODE.required(),
    ...vehicleFields,
    name: vehicleFields.name.required(),
    maxGrams: vehicleFields.maxGrams.required(),
    maxKm: vehicleFields.maxKm.default(null),
    coldCapable: vehicleFields.coldCapable.default(false),
    isCourier: vehicleFields.isCourier.default(false),
    minDrops: vehicleFields.minDrops.default(null),
    warehouseIds: vehicleFields.warehouseIds.default([]),
  }),
};
export const updateVehicleTypeBody = {
  ...idParam,
  body: Joi.object({
    ...vehicleFields,
    status: Joi.string().valid('ACTIVE', 'PAUSED'),
    expectedVersion: VERSION.required(),
  }).or(...Object.keys(vehicleFields), 'status'),
};

const costFields = {
  perKmPaise: PAISE,
  driverPaise: PAISE,
  helperPaise: PAISE,
  tollsPaise: PAISE,
  routeKm: KM,
  drops: Joi.number().integer().min(1).max(500),
};
export const createCostBody = {
  body: Joi.object({
    vehicleTypeId: ID.required(),
    warehouseId: ID.allow(null).default(null),
    ...Object.fromEntries(Object.entries(costFields).map(([k, v]) => [k, v.required()])),
  }),
};
export const updateCostBody = {
  ...idParam,
  body: Joi.object({ ...costFields, expectedVersion: VERSION.required() }).or(
    ...Object.keys(costFields),
  ),
};

const BANDS = Joi.array()
  .items(
    Joi.object({
      overKm: Joi.number().integer().min(0).max(5_000).required(),
      addPaise: PAISE.required(),
    }),
  )
  .unique('overKm')
  .max(20);
const cardFields = {
  basePaise: PAISE,
  includedGrams: GRAMS,
  perKmPaise: PAISE,
  routeShareBp: BP,
  perExtraKgPaise: PAISE,
  distanceBands: BANDS,
};
export const createCardBody = {
  body: Joi.object({
    vehicleTypeId: ID.required(),
    warehouseId: ID.allow(null).default(null),
    kind: Joi.string().valid('NORMAL', 'COLD').required(),
    basePaise: PAISE.required(),
    includedGrams: GRAMS.required(),
    perKmPaise: PAISE.required(),
    routeShareBp: BP.required(),
    perExtraKgPaise: PAISE.required(),
    distanceBands: BANDS.default([]),
  }),
};
export const updateCardBody = {
  ...idParam,
  body: Joi.object({ ...cardFields, expectedVersion: VERSION.required() }).or(
    ...Object.keys(cardFields),
  ),
};

export const courierBody = {
  body: Joi.object({
    zones: Joi.array()
      .items(
        Joi.object({
          upToKm: KM.allow(null).default(null),
          bands: Joi.array()
            .items(
              Joi.object({
                upToGrams: GRAMS.min(1).required(),
                chargePaise: PAISE.required(),
                costPaise: PAISE.required(),
              }),
            )
            .unique('upToGrams')
            .min(1)
            .max(20)
            .required(),
          extraChargePaise: PAISE.required(),
          extraCostPaise: PAISE.required(),
        }),
      )
      .max(20)
      .required(),
    expectedVersion: VERSION.required(),
  }),
};

export const bulkBody = {
  body: Joi.object({
    rows: Joi.array()
      .items(
        Joi.object({
          warehouseId: ID.allow(null).default(null),
          upToKm: KM.allow(null).default(null),
          perTonnePaise: PAISE.required(),
          minPaise: PAISE.required(),
        }),
      )
      .max(50)
      .required(),
    expectedVersion: VERSION.required(),
  }),
};

const settingFields = {
  minFeePaise: PAISE,
  volumetricDivisor: Joi.number().integer().min(1_000_000).max(10_000_000),
  bulkKg: Joi.number().integer().min(100).max(100_000),
  defaultGrams: GRAMS.min(1),
  defaultGramsByCategory: Joi.object().pattern(ID, GRAMS.min(1)).max(200),
  fuelBasePaise: PAISE.min(1),
  fuelStepPaise: PAISE.min(1),
  fuelStepBp: BP,
  failedDeliveryBp: BP,
  handlingPaise: PAISE,
  latePenaltyPaise: PAISE,
  roadFactorBp: Joi.number().integer().min(10_000).max(30_000),
  baseDeliveryDays: Joi.number().integer().min(0).max(30),
  kmPerExtraDay: Joi.number().integer().min(1).max(2_000),
};
export const settingsBody = {
  body: Joi.object({ ...settingFields, expectedVersion: VERSION.required() }).or(
    ...Object.keys(settingFields),
  ),
};

export const minimumBody = {
  params: Joi.object({ warehouseId: ID.required() }),
  body: Joi.object({ minFeePaise: PAISE.allow(null).default(null) }),
};

export const fuelBody = {
  body: Joi.object({ effectiveOn: DATE.required(), pricePaise: PAISE.min(1).required() }),
};
export const fuelEdit = {
  ...idParam,
  body: Joi.object({ pricePaise: PAISE.min(1).required() }),
};

export const pinParam = { params: Joi.object({ pinCode: PIN.required() }) };
export const pincodeBody = {
  ...pinParam,
  body: Joi.object({
    latitude: Joi.number().min(6).max(38).required(),
    longitude: Joi.number().min(68).max(98).required(),
    district: Joi.string().trim().max(80),
    stateCode: Joi.string().pattern(/^\d{2}$/),
    reason: REASON.required(),
  }),
};

export const lanesQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    pinCode: PIN,
    estimated: Joi.boolean(),
    ...PAGE,
    cursor: Joi.string().pattern(/^[0-9a-f-]{36}:[1-9]\d{5}$/),
  }),
};
const laneParams = { params: Joi.object({ warehouseId: ID.required(), pinCode: PIN.required() }) };
export const overrideBody = {
  ...laneParams,
  body: Joi.object({
    roadKm: Joi.number().min(0).max(5_000).precision(1),
    deliveryDays: Joi.number().integer().min(0).max(30),
    outOfRoutePaise: PAISE,
    reason: REASON.required(),
  }).or('roadKm', 'deliveryDays', 'outOfRoutePaise'),
};
export const clearOverrideBody = { ...laneParams, body: Joi.object({ reason: REASON.required() }) };
export const rebuildBody = { body: Joi.object({ warehouseId: ID }) };

export const publishesQuery = {
  querystring: Joi.object({
    status: Joi.string().valid('PENDING', 'PUBLISHED', 'REJECTED', 'CANCELLED'),
    ...PAGE,
  }),
};
export const requestPublishBody = { body: Joi.object({ reason: REASON.required() }) };
export const approveBody = { ...idParam, body: Joi.object({ reason: REASON }) };
export const rejectBody = { ...idParam, body: Joi.object({ reason: REASON.required() }) };

export const simulateBody = {
  body: Joi.object({
    source: Joi.string().valid('DRAFT', 'PUBLISHED').default('DRAFT'),
    warehouseId: ID.required(),
    pinCode: PIN,
    km: Joi.number().min(0).max(5_000),
    normalGrams: GRAMS.default(0),
    coldGrams: GRAMS.default(0),
    bulkBuyer: Joi.boolean().default(false),
  }).xor('pinCode', 'km'),
};
