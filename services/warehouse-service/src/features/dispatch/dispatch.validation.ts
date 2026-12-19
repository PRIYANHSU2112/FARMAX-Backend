import Joi from 'joi';

import { ID, REASON, VERSION } from '../../middleware/http.js';
import { PAGING } from '../../middleware/paging.js';

const DATE = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/);
const PIN = Joi.string().pattern(/^[1-9]\d{5}$/);
const PHONE = Joi.string()
  .trim()
  .pattern(/^\+?\d{10,15}$/);
const STOP = Joi.object({
  name: Joi.string().trim().min(1).max(120).required(),
  lat: Joi.number().min(-90).max(90).allow(null),
  lng: Joi.number().min(-180).max(180).allow(null),
  shipmentId: ID.allow(null),
});
const VEHICLE_CLASS = Joi.string().valid('MINI_TRUCK', 'TRUCK', 'HEAVY_TRUCK', 'ANY');
const FLEET_STATUS = Joi.string().valid('ACTIVE', 'INACTIVE', 'MAINTENANCE');
/** D-67: EMPLOYEE (FarmX staff) · PARTNER (own-vehicle contractor) · THREE_PL (works for a carrier). */
const DRIVER_TYPE = Joi.string().valid('EMPLOYEE', 'PARTNER', 'THREE_PL');

/** D-75: OWN_FLEET · THREE_PL · COURIER (AWB consignments). */
const CARRIER_TYPE = Joi.string().valid('OWN_FLEET', 'THREE_PL', 'COURIER');
/** D-75 W11.03 fit check fields of a carrier. */
const CARRIER_FIT = {
  coldCapable: Joi.boolean(),
  routeIds: Joi.array().items(ID).max(200).unique().description('Routes served; empty = any'),
  slaHours: Joi.number().integer().min(1).max(720).allow(null),
};
const TRANSIT = Joi.number()
  .integer()
  .min(1)
  .max(10_080)
  .allow(null)
  .description('Planned drive time (min)');
const DISTANCE = Joi.number().min(0).max(5000).allow(null);
const AWB = Joi.string()
  .trim()
  .uppercase()
  .pattern(/^[A-Z0-9-]{6,40}$/);

/** D-75 W18.02 vehicle master: volume, cold compartment, make / model / fuel (null clears). */
const VEHICLE_FLEET = {
  capacityM3: Joi.number().min(0.1).max(500).allow(null),
  coldCapacityKg: Joi.number().min(1).max(100_000).allow(null),
  coldMinC: Joi.number().min(-30).max(30).allow(null),
  coldMaxC: Joi.number().min(-30).max(30).allow(null),
  make: Joi.string().trim().max(40).allow(null),
  model: Joi.string().trim().max(60).allow(null),
  fuelType: Joi.string().valid('DIESEL', 'PETROL', 'CNG', 'ELECTRIC').allow(null),
  vehicleTypeCode: Joi.string()
    .pattern(/^[A-Z][A-Z0-9_]{1,29}$/)
    .allow(null)
    .description(
      'D-80: delivery vehicle type of the published rates (trip cost, minimum route load)',
    ),
};
const PAISE = Joi.number().integer().min(1).max(100_000_000);

export const idParams = { params: Joi.object({ id: ID.required() }) };
export const shipmentParams = { params: Joi.object({ shipmentId: ID.required() }) };

export const routesQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    active: Joi.boolean().truthy('1').falsy('0'),
    q: Joi.string().trim().max(40),
  }),
};
export const routeCreate = {
  body: Joi.object({
    warehouseId: ID.required(),
    code: Joi.string()
      .trim()
      .pattern(/^[A-Za-z0-9#][A-Za-z0-9#/_-]{0,19}$/)
      .required(),
    name: Joi.string().trim().min(2).max(120).required(),
    corridorName: Joi.string().trim().max(120).allow(null),
    pinCodes: Joi.array().items(PIN).max(2000).default([]),
    districts: Joi.array().items(Joi.string().trim().max(80)).max(100),
    stops: Joi.array().items(STOP).max(100),
    transitMinutes: TRANSIT,
    distanceKm: DISTANCE,
  }),
};
export const routePatch = {
  ...idParams,
  body: Joi.object({
    name: Joi.string().trim().min(2).max(120),
    corridorName: Joi.string().trim().max(120).allow(null),
    pinCodes: Joi.array().items(PIN).max(2000),
    districts: Joi.array().items(Joi.string().trim().max(80)).max(100),
    stops: Joi.array().items(STOP).max(100),
    isActive: Joi.boolean(),
    transitMinutes: TRANSIT,
    distanceKm: DISTANCE,
    expectedVersion: VERSION.required(),
  }).min(2),
};

export const carriersQuery = {
  querystring: Joi.object({
    type: CARRIER_TYPE,
    status: FLEET_STATUS,
    q: Joi.string().trim().max(60),
    minOnTimePct: Joi.number().min(0).max(100),
    vehicleClass: VEHICLE_CLASS.description('D-78: carriers with an active vehicle of this class'),
  }),
};
export const carrierCreate = {
  body: Joi.object({
    name: Joi.string().trim().min(2).max(120).required(),
    type: CARRIER_TYPE.required(),
    phone: PHONE.allow(null),
    gstin: Joi.string().trim().uppercase().length(15).allow(null),
    ...CARRIER_FIT,
  }),
};
export const carrierPatch = {
  ...idParams,
  body: Joi.object({
    name: Joi.string().trim().min(2).max(120),
    phone: PHONE.allow(null),
    gstin: Joi.string().trim().uppercase().length(15).allow(null),
    status: FLEET_STATUS,
    ...CARRIER_FIT,
    expectedVersion: VERSION.required(),
  }).min(2),
};

export const vehiclesQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: FLEET_STATUS,
    carrierId: ID,
    q: Joi.string().trim().max(20),
    available: Joi.boolean().truthy('1').falsy('0'),
    vehicleClass: VEHICLE_CLASS,
  }),
};
export const vehicleCreate = {
  body: Joi.object({
    regNo: Joi.string().trim().min(4).max(20).required(),
    carrierId: ID.allow(null),
    warehouseId: ID.allow(null),
    vehicleClass: VEHICLE_CLASS.required(),
    capacityKg: Joi.number().min(1).max(100_000).required(),
    refrigerated: Joi.boolean(),
    sensorsEnabled: Joi.boolean(),
    ...VEHICLE_FLEET,
  }),
};
export const vehiclePatch = {
  ...idParams,
  body: Joi.object({
    carrierId: ID.allow(null),
    warehouseId: ID.allow(null),
    vehicleClass: VEHICLE_CLASS,
    capacityKg: Joi.number().min(1).max(100_000),
    refrigerated: Joi.boolean(),
    sensorsEnabled: Joi.boolean(),
    status: FLEET_STATUS,
    ...VEHICLE_FLEET,
    expectedVersion: VERSION.required(),
  }).min(2),
};

export const driversQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: FLEET_STATUS,
    carrierId: ID,
    vehicleClass: VEHICLE_CLASS.description('D-78: by the default vehicle'),
    q: Joi.string().trim().max(60),
  }),
};
export const driverCreate = {
  body: Joi.object({
    name: Joi.string().trim().min(2).max(120).required(),
    phone: PHONE.required(),
    userId: ID.allow(null),
    licenceNo: Joi.string().trim().max(30).allow(null),
    kycStatus: Joi.string().valid('PENDING', 'VERIFIED', 'REJECTED'),
    carrierId: ID.allow(null),
    warehouseId: ID.allow(null).description(
      'Home warehouse; null = shared pool (any warehouse may assign)',
    ),
    driverType: DRIVER_TYPE,
    defaultVehicleId: ID.allow(null),
    appAccess: Joi.boolean().description(
      'D-67: also create the driver-app login (phone OTP) for this phone. 409 PHONE_IN_USE when the phone belongs to another FarmX account (a farmer, staff …).',
    ),
  }).oxor('userId', 'appAccess'),
};
export const driverPatch = {
  ...idParams,
  body: Joi.object({
    name: Joi.string().trim().min(2).max(120),
    phone: PHONE,
    userId: ID.allow(null),
    licenceNo: Joi.string().trim().max(30).allow(null),
    kycStatus: Joi.string().valid('PENDING', 'VERIFIED', 'REJECTED'),
    carrierId: ID.allow(null),
    warehouseId: ID.allow(null),
    status: FLEET_STATUS,
    driverType: DRIVER_TYPE,
    defaultVehicleId: ID.allow(null),
    reason: Joi.string()
      .trim()
      .min(3)
      .max(500)
      .description('Why (audit; required by the app login suspension when status changes)'),
    expectedVersion: VERSION.required(),
  }).min(2),
};

export const tripCreate = {
  body: Joi.object({
    warehouseId: ID.required(),
    shipmentIds: Joi.array().items(ID).min(1).max(100).unique().required(),
    type: Joi.string().valid('STANDARD', 'BULK'),
    vehicleId: ID.allow(null),
    driverId: ID.allow(null),
    carrierId: ID.allow(null),
    routeId: ID.allow(null),
    dockDoorId: ID.allow(null),
    dockBookingId: ID.allow(null),
    routeStops: Joi.array().items(STOP).max(100),
    plannedDepartAt: Joi.date().iso().allow(null),
    etaAt: Joi.date().iso().allow(null),
    windowStart: Joi.date().iso().allow(null).description('D-75 W11.04 delivery window start'),
    windowEnd: Joi.date().iso().allow(null).description('After windowStart'),
    note: Joi.string().trim().max(500).allow(null),
  }),
};
/** D-67 Phase 7: a TRANSFER trip carrying dispatched restock transfers of this warehouse. */
export const transferTripCreate = {
  body: Joi.object({
    warehouseId: ID.required(),
    transferIds: Joi.array().items(ID).min(1).max(50).unique().required(),
    vehicleId: ID.allow(null),
    driverId: ID.allow(null),
    carrierId: ID.allow(null),
    dockDoorId: ID.allow(null),
    plannedDepartAt: Joi.date().iso().allow(null),
    etaAt: Joi.date().iso().allow(null),
    note: Joi.string().trim().max(500).allow(null),
  }),
};
export const tripsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid('PLANNED', 'LOADING', 'DEPARTED', 'COMPLETED', 'CANCELLED'),
    type: Joi.string().valid('STANDARD', 'BULK'),
    vehicleId: ID,
    q: Joi.string().trim().max(20),
    ...PAGING,
  }),
};
export const tripShipments = {
  ...idParams,
  body: Joi.object({ shipmentIds: Joi.array().items(ID).min(1).max(100).unique().required() }),
};
export const tripShipmentParams = {
  params: Joi.object({ id: ID.required(), shipmentId: ID.required() }),
};
export const loadingSchema = {
  ...idParams,
  body: Joi.object({
    gateIn: Joi.boolean(),
    loadedPct: Joi.number().integer().min(0).max(100),
    shipments: Joi.array()
      .items(
        Joi.object({
          shipmentId: ID.required(),
          loadedKg: Joi.number().min(0).max(100_000).required(),
        }),
      )
      .max(100),
  }).min(1),
};
export const weighSchema = {
  ...idParams,
  body: Joi.object({
    grossKg: Joi.number().min(1).max(200_000).required(),
    tareKg: Joi.number().min(0).max(200_000).required(),
    slipNo: Joi.string().trim().max(40).allow(null),
    receipt: Joi.string().trim().min(20).max(4000).allow(null),
  }),
};
export const departSchema = {
  ...idParams,
  body: Joi.object({
    etaAt: Joi.date().iso().allow(null),
    note: Joi.string().trim().max(500).allow(null),
  })
    .empty(null)
    .default({}),
};
export const cancelSchema = { ...idParams, body: Joi.object({ reason: REASON.required() }) };
export const reassignSchema = {
  ...idParams,
  body: Joi.object({ vehicleId: ID, driverId: ID, reason: REASON.required() }).or(
    'vehicleId',
    'driverId',
  ),
};
export const pingSchema = {
  ...idParams,
  body: Joi.object({
    lat: Joi.number().min(-90).max(90).required(),
    lng: Joi.number().min(-180).max(180).required(),
    speedKmh: Joi.number().min(0).max(200).allow(null),
    remainingKm: Joi.number().min(0).max(5000).allow(null),
    network: Joi.string().trim().max(10).allow(null),
    at: Joi.date().iso().max('now').allow(null),
    batteryPct: Joi.number().integer().min(0).max(100).allow(null),
  }),
};
export const weighRecentQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    limit: Joi.number().integer().min(1).max(50).default(10),
  }),
};

export const dispatchedQuery = {
  querystring: Joi.object({
    status: Joi.string().valid('DISPATCHED', 'OUT_FOR_DELIVERY'),
    q: Joi.string().trim().min(1).max(60),
    from: DATE,
    to: DATE,
    warehouseId: ID,
    ...PAGING,
  }),
};
export const bulkKpisQuery = { querystring: Joi.object({ warehouseId: ID }) };
export const bulkOrdersQuery = {
  querystring: Joi.object({
    tab: Joi.string().valid('all', 'direct', 'ready', 'transit').default('all'),
    q: Joi.string().trim().min(1).max(60),
    status: Joi.string().valid(
      'RELEASED',
      'ALLOCATED',
      'ASSIGNED',
      'PICKING',
      'PACKING',
      'QC',
      'READY_TO_DISPATCH',
      'DISPATCHED',
      'OUT_FOR_DELIVERY',
    ),
    warehouseId: ID,
    ...PAGING,
  }),
};
export const whRequired = { querystring: Joi.object({ warehouseId: ID.required() }) };

// ── D-75 W11 dispatch wizard + courier ──
/** D-78 C43 */
const BOARD_FILTERS = {
  channel: Joi.string().trim().max(12),
  priority: Joi.string().valid('STANDARD', 'PRIORITY'),
  zone: Joi.string().trim().min(1).max(80),
};
export const boardQuery = {
  querystring: Joi.object({
    ...BOARD_FILTERS,
    tab: Joi.string().valid('ready', 'assigned', 'in_transit', 'completed').default('ready'),
    warehouseId: ID,
    q: Joi.string().trim().min(1).max(60),
    ...PAGING,
  }),
};
export const warehouseQuery = { querystring: Joi.object({ warehouseId: ID }) };
export const boardKpisQuery = { querystring: Joi.object({ warehouseId: ID, ...BOARD_FILTERS }) };
export const activityQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    limit: Joi.number().integer().min(1).max(50).default(20),
  }),
};
export const fitCheckSchema = {
  body: Joi.object({
    warehouseId: ID.required(),
    shipmentIds: Joi.array().items(ID).min(1).max(100).unique().required(),
    vehicleId: ID.allow(null),
    driverId: ID.allow(null),
    carrierId: ID.allow(null),
    routeId: ID.allow(null),
  }),
};
export const checklistConfirmSchema = {
  ...idParams,
  body: Joi.object({
    assignmentVersion: Joi.number()
      .integer()
      .min(0)
      .required()
      .description('From the checklist read (shipments + vehicle + driver + carrier)'),
  }),
};
export const scanOutSchema = {
  ...idParams,
  body: Joi.object({ code: Joi.string().trim().min(3).max(60).required() }),
};
export const acknowledgeSchema = {
  ...idParams,
  body: Joi.object({ name: Joi.string().trim().min(2).max(120).allow(null) })
    .empty(null)
    .default({}),
};
export const gateEntrySchema = { ...idParams, body: Joi.object({ gateEntryId: ID.required() }) };
export const couriersQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid('BOOKED', 'HANDED_OVER', 'CANCELLED'),
    shipmentId: ID,
    q: Joi.string().trim().min(2).max(40),
    limit: PAGING.limit,
    cursor: ID,
  }),
};
export const courierCreate = {
  body: Joi.object({
    shipmentId: ID.required(),
    carrierId: ID.required(),
    awbNo: AWB.required(),
    boxAwbs: Joi.array()
      .items(
        Joi.object({
          boxNo: Joi.number().integer().min(1).max(500).required(),
          awbNo: AWB.required(),
        }),
      )
      .max(200)
      .unique('boxNo')
      .unique('awbNo'),
    receipt: Joi.string().trim().min(20).max(4000).allow(null),
    note: Joi.string().trim().max(300).allow(null),
  }),
};
export const courierHandover = {
  ...idParams,
  body: Joi.object({
    codes: Joi.array().items(Joi.string().trim().min(3).max(60)).min(1).max(200).required(),
  }),
};

// ── D-75 W18 fleet ──

export const completeSchema = {
  ...idParams,
  body: Joi.object({
    closureNote: Joi.string()
      .trim()
      .min(3)
      .max(500)
      .allow(null)
      .description('Required (422 CLOSURE_NOTE_REQUIRED) when loaded ≠ delivered + returned'),
  })
    .empty(null)
    .default({}),
};
export const fleetBoardQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    vehicleClass: VEHICLE_CLASS,
    status: Joi.string().valid(
      'AVAILABLE',
      'ASSIGNED',
      'LOADING',
      'EN_ROUTE',
      'DELAYED',
      'IN_SERVICE',
      'INACTIVE',
    ),
    q: Joi.string().trim().max(20).description('Reg no contains'),
    limit: PAGING.limit,
    cursor: PAGING.cursor,
  }),
};
export const loadPlanConfirmSchema = {
  ...idParams,
  body: Joi.object({
    assignmentVersion: Joi.number()
      .integer()
      .min(0)
      .required()
      .description('From the load-plan read'),
  }),
};
export const routeUpdateSchema = {
  ...idParams,
  body: Joi.object({
    sequence: Joi.array()
      .items(Joi.number().integer().min(0).max(199))
      .min(1)
      .max(200)
      .description('Current stop indexes (0-based) in the new order; every stop once'),
    etaAt: Joi.date().iso().allow(null),
    expectedVersion: VERSION.required(),
  }).or('sequence', 'etaAt'),
};
export const costsAddSchema = {
  ...idParams,
  body: Joi.object({
    items: Joi.array()
      .items(
        Joi.object({
          type: Joi.string().valid('FUEL', 'TOLL', 'MAINTENANCE', 'OTHER').required(),
          amountPaise: PAISE.required(),
          note: Joi.string().trim().max(300).allow(null),
        }),
      )
      .min(1)
      .max(20)
      .required(),
  }),
};
export const costVoidSchema = {
  params: Joi.object({ id: ID.required(), costId: ID.required() }),
  body: Joi.object({ reason: REASON.required() }),
};
export const runningCostQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    vehicleId: ID,
    from: DATE.description('IST day; default the 1st of this month'),
    to: DATE.description('IST day, inclusive; default today'),
  }),
};
export const maintenanceQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid('SCHEDULED', 'IN_PROGRESS', 'DONE', 'CANCELLED'),
    vehicleId: ID,
    dueBefore: DATE,
    limit: PAGING.limit,
    cursor: PAGING.cursor,
  }),
};
export const serviceCreateSchema = {
  ...idParams,
  body: Joi.object({
    type: Joi.string().valid('SERVICE', 'REPAIR', 'INSPECTION', 'OTHER').required(),
    dueDate: DATE.required().description('IST day, today or later'),
    note: Joi.string().trim().max(500).allow(null),
  }),
};
export const serviceStartSchema = {
  ...idParams,
  body: Joi.object({
    note: Joi.string().trim().max(500).allow(null),
    expectedVersion: VERSION.required(),
  }),
};
export const serviceCompleteSchema = {
  ...idParams,
  body: Joi.object({
    costPaise: Joi.number().integer().min(0).max(100_000_000).allow(null),
    note: Joi.string().trim().max(500).allow(null),
    expectedVersion: VERSION.required(),
  }),
};
export const serviceCancelSchema = {
  ...idParams,
  body: Joi.object({ reason: REASON.required(), expectedVersion: VERSION.required() }),
};
