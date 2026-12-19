import type { RouteDocs } from '@farmx/common/server';

type Errors = RouteDocs['errors'];

import { AUTH_GLOBAL, IDS, tagOf } from '../../docs/shared.js';

export const DELIVERY_RATES_AREA = 'Delivery fee rates';
const TAG = tagOf('admin', DELIVERY_RATES_AREA);
const VIEW = '`delivery_rates.view` (GLOBAL)';
const MANAGE = '`delivery_rates.manage` (GLOBAL)';
const APPROVE = '`delivery_rates.approve` (GLOBAL)';
const DRAFT =
  'Draft only: buyers see nothing until a publish request is approved by a second admin.';

const at = '2026-12-18T10:00:00.000Z';
const vehicleType = {
  id: IDS.vehicle,
  code: 'SMALL_TRUCK',
  name: 'Small truck (Tata Ace)',
  maxGrams: 750_000,
  maxKm: 200,
  coldCapable: false,
  isCourier: false,
  minDrops: 14,
  status: 'ACTIVE',
  warehouseIds: [],
  version: 0,
  updatedBy: IDS.staff,
  createdAt: at,
  updatedAt: at,
};
const cost = {
  id: IDS.checklist,
  vehicleTypeId: IDS.vehicle,
  warehouseId: null,
  perKmPaise: 1_400,
  driverPaise: 80_000,
  helperPaise: 50_000,
  tollsPaise: 20_000,
  routeKm: 120,
  drops: 12,
  costPerDropPaise: 26_500,
  version: 0,
  updatedBy: IDS.staff,
  updatedAt: at,
};
const card = {
  id: IDS.checklist,
  vehicleTypeId: IDS.vehicle,
  warehouseId: null,
  kind: 'NORMAL',
  basePaise: 6_000,
  includedGrams: 20_000,
  perKmPaise: 1_400,
  routeShareBp: 2_500,
  perExtraKgPaise: 200,
  distanceBands: [],
  version: 0,
  updatedBy: IDS.staff,
  updatedAt: at,
};
const settings = {
  minFeePaise: 4_900,
  volumetricDivisor: 5_000_000,
  bulkKg: 5_000,
  defaultGrams: 1_000,
  defaultGramsByCategory: {},
  fuelBasePaise: 9_000,
  fuelStepPaise: 300,
  fuelStepBp: 200,
  failedDeliveryBp: 6_000,
  handlingPaise: 3_000,
  latePenaltyPaise: 10_000,
  roadFactorBp: 13_000,
  baseDeliveryDays: 2,
  kmPerExtraDay: 100,
  version: 3,
  updatedBy: IDS.staff,
  updatedAt: at,
};
const lane = {
  laneId: `${IDS.warehouse}:534101`,
  warehouseId: IDS.warehouse,
  pinCode: '534101',
  roadKm: 25.4,
  deliveryDays: 2,
  outOfRoutePaise: 0,
  estimated: false,
  source: 'AUTO',
  laneVersion: 4,
};
const publish = {
  publishId: IDS.document,
  version: null,
  status: 'PENDING',
  reason: 'Diesel up ₹3; new small-truck card for Tanuku',
  requestedBy: IDS.staff,
  requestedAt: at,
  decidedBy: null,
  decidedAt: null,
  decisionReason: null,
};

const page = (item: unknown) => ({
  success: true,
  data: [item],
  meta: { nextCursor: null, limit: 50 },
});
const one = (data: unknown) => ({ success: true, data });

const read = (
  summary: string,
  description: string,
  example: unknown,
  errors: Errors = [403],
): RouteDocs => ({
  tag: TAG,
  summary,
  description: `${description} ${VIEW}.`,
  auth: AUTH_GLOBAL,
  rateLimit: 'none',
  success: { status: 200, description: 'OK', example },
  errors,
});
const write = (
  summary: string,
  description: string,
  requestExample: unknown,
  example: unknown,
  opts: { status?: 200 | 201; errors?: Errors; key?: string } = {},
): RouteDocs => ({
  tag: TAG,
  summary,
  description: `${description} ${opts.key ?? MANAGE}. Audited.`,
  auth: AUTH_GLOBAL,
  rateLimit: '60 writes per user per minute',
  ...(requestExample === undefined ? {} : { requestExample }),
  success: { status: opts.status ?? 200, description: 'OK', example },
  errors: opts.errors ?? [403, 404, 409, 422],
});

export const deliveryRatesDocs = {
  vehicleTypes: read(
    'List delivery vehicle types',
    'Bike, small truck, truck, courier, cold van… A PAUSED type is left out of the next published version.',
    one([vehicleType]),
  ),
  createVehicleType: write(
    'Add a delivery vehicle type',
    `\`code\` is fixed for life (rate cards and costs refer to it); \`warehouseIds\` empty = every warehouse; \`maxKm\` null = any distance; \`minDrops\` = drops a route needs to cover the vehicle's day cost (after publishing, dispatch shows a hint on shorter trips; nothing is blocked or charged). 409 \`VEHICLE_CODE_TAKEN\`. ${DRAFT}`,
    { code: 'SMALL_TRUCK', name: 'Small truck (Tata Ace)', maxGrams: 750_000, maxKm: 200 },
    one(vehicleType),
    { status: 201, errors: [403, 409, 422] },
  ),
  updateVehicleType: write(
    'Edit or pause a vehicle type',
    `Guarded by \`expectedVersion\` (409 \`VERSION_CONFLICT\`). ${DRAFT}`,
    { status: 'PAUSED', expectedVersion: 0 },
    one({ ...vehicleType, status: 'PAUSED', version: 1 }),
  ),
  costs: read(
    'List vehicle running costs',
    "FarmX's own cost (never shown to buyers): per km, driver / helper / tolls per day, route km and drops per day, with the cost per drop = (route km × per km + driver + helper + tolls) ÷ drops. Per warehouse rows win over the all-warehouse row.",
    one([cost]),
  ),
  createCost: write(
    'Add a running cost row',
    `One row per vehicle type × warehouse (null = all); 409 \`COST_EXISTS\`. ${DRAFT}`,
    {
      vehicleTypeId: IDS.vehicle,
      warehouseId: null,
      perKmPaise: 1_400,
      driverPaise: 80_000,
      helperPaise: 50_000,
      tollsPaise: 20_000,
      routeKm: 120,
      drops: 12,
    },
    one(cost),
    { status: 201 },
  ),
  updateCost: write(
    'Edit a running cost row',
    `Guarded by \`expectedVersion\`. ${DRAFT}`,
    { perKmPaise: 1_500, expectedVersion: 0 },
    one({ ...cost, perKmPaise: 1_500, version: 1 }),
  ),
  deleteCost: write(
    'Remove a running cost row',
    `\`?expectedVersion=\` required. ${DRAFT}`,
    undefined,
    one({ id: IDS.checklist, deleted: true }),
  ),
  cards: read(
    'List buyer rate cards',
    'Vehicle fee = (base + km × per km × route share + ⌈extra kg⌉ × per extra kg) × fuel factor; COLD cards add their distance bands and take no fuel factor. A warehouse card wins over the all-warehouse card.',
    one([card]),
  ),
  createCard: write(
    'Add a buyer rate card',
    `One card per vehicle type × warehouse (null = all) × kind (NORMAL / COLD); 409 \`CARD_EXISTS\`. \`routeShareBp\` 2,500 = the drop pays 25 % of the route km. ${DRAFT}`,
    {
      vehicleTypeId: IDS.vehicle,
      warehouseId: null,
      kind: 'NORMAL',
      basePaise: 6_000,
      includedGrams: 20_000,
      perKmPaise: 1_400,
      routeShareBp: 2_500,
      perExtraKgPaise: 200,
    },
    one(card),
    { status: 201 },
  ),
  updateCard: write(
    'Edit a buyer rate card',
    `Guarded by \`expectedVersion\`. ${DRAFT}`,
    { basePaise: 6_500, expectedVersion: 0 },
    one({ ...card, basePaise: 6_500, version: 1 }),
  ),
  deleteCard: write(
    'Remove a buyer rate card',
    `\`?expectedVersion=\` required. ${DRAFT}`,
    undefined,
    one({ id: IDS.checklist, deleted: true }),
  ),
  courier: read(
    'Courier zones',
    'Weight bands per distance zone (charge to the buyer, cost to FarmX), plus each extra 10 kg above the last band. `upToKm` null = beyond the last zone.',
    one({
      version: 1_797_500_000_000,
      zones: [
        {
          id: IDS.checklist,
          upToKm: 50,
          bands: [{ upToGrams: 1_000, chargePaise: 6_000, costPaise: 4_500 }],
          extraChargePaise: 4_000,
          extraCostPaise: 3_000,
          updatedAt: '2026-12-18T09:00:00.000Z',
        },
      ],
    }),
  ),
  replaceCourier: write(
    'Replace the courier zones',
    `The whole list in one go; \`expectedVersion\` = the list \`version\` you read (409 VERSION_CONFLICT when someone saved after that). ${DRAFT}`,
    {
      zones: [
        {
          upToKm: 50,
          bands: [{ upToGrams: 1_000, chargePaise: 6_000, costPaise: 4_500 }],
          extraChargePaise: 4_000,
          extraCostPaise: 3_000,
        },
      ],
      expectedVersion: 1_797_500_000_000,
    },
    one({
      version: 1_797_500_000_000,
      zones: [
        {
          id: IDS.checklist,
          upToKm: 50,
          bands: [{ upToGrams: 1_000, chargePaise: 6_000, costPaise: 4_500 }],
          extraChargePaise: 4_000,
          extraCostPaise: 3_000,
          updatedAt: '2026-12-18T09:00:00.000Z',
        },
      ],
    }),
    { errors: [403, 409, 422] },
  ),
  bulk: read(
    'Bulk (per tonne) card',
    'Feed-mill buyers, or more billable kg than the bulk limit: per tonne × tonnes, never below the row minimum. `upToKm` null = any distance; a warehouse row wins.',
    one({
      version: 1_797_500_000_000,
      rows: [
        {
          id: IDS.checklist,
          warehouseId: null,
          upToKm: 100,
          perTonnePaise: 60_000,
          minPaise: 150_000,
          updatedAt: '2026-12-18T09:00:00.000Z',
        },
      ],
    }),
  ),
  replaceBulk: write(
    'Replace the bulk card',
    `The whole list in one go; \`expectedVersion\` = the list \`version\` you read (409 VERSION_CONFLICT when someone saved after that). ${DRAFT}`,
    {
      rows: [{ warehouseId: null, upToKm: 100, perTonnePaise: 60_000, minPaise: 150_000 }],
      expectedVersion: 1_797_500_000_000,
    },
    one({
      version: 1_797_500_000_000,
      rows: [
        {
          id: IDS.checklist,
          warehouseId: null,
          upToKm: 100,
          perTonnePaise: 60_000,
          minPaise: 150_000,
          updatedAt: '2026-12-18T09:00:00.000Z',
        },
      ],
    }),
    { errors: [403, 409, 422] },
  ),
  settings: read(
    'Delivery settings',
    "Minimum fee (₹49), volumetric divisor, bulk kg, default pack weights, fuel base / step, failed-delivery share, scoring (handling, late penalty), lanes (road factor, days). Also each warehouse minimum and today's diesel price.",
    one({ ...settings, warehouseMinimums: [], fuelTodayPaise: 9_300 }),
  ),
  updateSettings: write(
    'Edit delivery settings',
    `Guarded by \`expectedVersion\`. Changing the road factor or the days rule re-queues every warehouse's lanes (\`lanesQueued\`). ${DRAFT}`,
    { minFeePaise: 5_900, expectedVersion: 3 },
    one({ ...settings, minFeePaise: 5_900, version: 4, lanesQueued: 0 }),
    { errors: [403, 409, 422] },
  ),
  setMinimum: write(
    "Set a warehouse's own minimum fee",
    `Replaces the general minimum for fees from that warehouse; \`null\` removes it. ${DRAFT}`,
    { minFeePaise: 3_900 },
    one({ warehouseId: IDS.warehouse, minFeePaise: 3_900 }),
    { errors: [403, 422] },
  ),
  fuelPrices: read(
    'Diesel prices',
    'Newest 60, national.',
    one([
      {
        id: IDS.checklist,
        area: 'ALL',
        effectiveOn: '2026-12-18',
        pricePaise: 9_300,
        createdBy: IDS.staff,
        createdAt: at,
      },
    ]),
  ),
  addFuelPrice: write(
    'Add a diesel price',
    'Price per litre from a date. The fuel factor = +`fuelStepBp` per FULL `fuelStepPaise` above (or below) the base, counted toward zero; it applies to the normal vehicle fee only. It reaches buyers with the next approved publish. 409 `FUEL_PRICE_EXISTS`.',
    { effectiveOn: '2026-12-18', pricePaise: 9_300 },
    one({ id: IDS.checklist, area: 'ALL', effectiveOn: '2026-12-18', pricePaise: 9_300 }),
    { status: 201, errors: [403, 409, 422] },
  ),
  updateFuelPrice: write(
    'Correct a diesel price',
    `The date cannot change; add another price for another day. No version guard: the last save wins and the audit keeps both prices. ${DRAFT}`,
    { pricePaise: 9_450 },
    one({ id: IDS.checklist, area: 'ALL', effectiveOn: '2026-12-18', pricePaise: 9_450 }),
    { errors: [403, 404, 422] },
  ),
  pincode: read(
    'PIN location',
    'Centroid, district and GST state code of one PIN (India Post import or an admin correction).',
    one({
      pinCode: '534101',
      latitude: 16.75,
      longitude: 81.68,
      district: 'WEST GODAVARI',
      stateCode: '37',
      source: 'IMPORT',
    }),
    [403, 404, 422],
  ),
  correctPincode: write(
    'Correct a PIN location',
    'Saved as an ADMIN correction (a re-import never overwrites it); the lanes of every warehouse that serves the PIN are rebuilt within a minute (`lanesQueued`).',
    {
      latitude: 16.7512,
      longitude: 81.6843,
      reason: 'Centroid was in the river; moved to the town',
    },
    one({ pinCode: '534101', latitude: 16.7512, longitude: 81.6843, lanesQueued: 2 }),
    { errors: [403, 422] },
  ),
  lanes: read(
    'List delivery lanes',
    'Road km + days from a warehouse to each PIN it serves (straight line × road factor; `estimated` = district average because the PIN has no centroid; `source` ADMIN = an override applied). Cursor = `warehouseId:pinCode`.',
    page(lane),
  ),
  setOverride: write(
    'Correct one lane',
    'Road km, days and/or an out-of-route extra (no fuel factor) for one warehouse → PIN; wins over every rebuild. The lane rebuilds within a minute and goes to order-service as a new lane version.',
    { roadKm: 31.5, reason: 'Bridge closed; trucks go round by Tadepalligudem' },
    one({
      warehouseId: IDS.warehouse,
      pinCode: '534101',
      roadKm: 31.5,
      deliveryDays: null,
      outOfRoutePaise: null,
      reason: 'Bridge closed',
      updatedBy: IDS.staff,
      updatedAt: at,
    }),
  ),
  clearOverride: write(
    'Remove a lane correction',
    'The lane goes back to the measured km within a minute.',
    { reason: 'Bridge open again' },
    one({ warehouseId: IDS.warehouse, pinCode: '534101', cleared: true }),
  ),
  rebuildLanes: write(
    'Rebuild lanes now',
    'One warehouse or (no body) all. Runs as a background job; a rebuild that changes nothing cuts no new lane version.',
    { warehouseId: IDS.warehouse },
    one({ queued: 1 }),
    { errors: [403, 404, 422] },
  ),
  draft: read(
    'Draft rates (what a publish would freeze)',
    'The snapshot built from the draft tables right now, the `issues` that block a publish (no ACTIVE type, a type without a card or cost, courier without zones), and the live `publishedVersion`.',
    one({
      rates: {
        version: 0,
        settings: {},
        vehicleTypes: [],
        cards: [],
        courier: [],
        bulk: [],
        costs: [],
      },
      issues: [],
      publishedVersion: 3,
    }),
  ),
  publishes: read('Publish requests', 'Newest first; filter by status.', page(publish)),
  publish: read(
    'Publish request detail',
    'With the frozen `rates` snapshot.',
    one({ ...publish, rates: {} }),
    [403, 404],
  ),
  requestPublish: write(
    'Request a publish',
    'Freezes the draft as it is now into a PENDING request. One request at a time (409 `PUBLISH_PENDING`); 422 `DRAFT_INCOMPLETE` with `issues`. **Production: do not publish the first rates before D-80 phase 4 (free-delivery limits) is live.**',
    { reason: 'Diesel up ₹3; new small-truck card for Tanuku' },
    one(publish),
    { status: 201, errors: [403, 409, 422] },
  ),
  approve: write(
    'Approve a publish',
    'A second admin (never the requester: 403 `SEGREGATION_OF_DUTIES`) publishes the frozen snapshot as the next version; `logistics.delivery_rates_published.v1` goes out in the same transaction. A published version never changes. 409 `PUBLISH_DECIDED` when already decided.',
    { reason: 'Checked against the PDF examples in the simulator' },
    one({ ...publish, status: 'PUBLISHED', version: 4, decidedBy: IDS.driver, decidedAt: at }),
    { key: APPROVE },
  ),
  reject: write(
    'Reject a publish',
    'A second admin (never the requester). 409 `PUBLISH_DECIDED`.',
    { reason: 'Cold van base looks wrong' },
    one({
      ...publish,
      status: 'REJECTED',
      decidedBy: IDS.driver,
      decidedAt: at,
      decisionReason: 'Cold van base looks wrong',
    }),
    { key: APPROVE },
  ),
  cancel: write(
    'Withdraw your publish request',
    'Requester only (403 otherwise). 409 `PUBLISH_DECIDED`.',
    undefined,
    one({ ...publish, status: 'CANCELLED', decidedAt: at }),
  ),
  simulate: read(
    'Simulate a delivery fee',
    "Quote one order shape on the DRAFT (default) or the live PUBLISHED rates: from a lane (`pinCode`) or a straight `km`; grams per temperature group; `bulkBuyer` = feed mill. Returns the buyer quote (parts, minimum) and FarmX's shipment cost. POST (no change is made).",
    one({
      version: null,
      lane,
      quote: { status: 'OK', vehicleCode: 'SMALL_TRUCK', km: 25.4, fullFeePaise: 14_900 },
      farmxCost: { normalPaise: 14_875, coldPaise: null },
    }),
    [403, 404, 422],
  ),
} satisfies Record<string, RouteDocs>;
