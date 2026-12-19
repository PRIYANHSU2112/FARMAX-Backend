import Joi from 'joi';

import { wmsDoc } from '../../docs/shared.js';

export const PACKING_AREA = 'Packing';

const any = Joi.object().unknown(true);
const who = Joi.object({ userId: Joi.string(), name: Joi.string().allow(null) }).allow(null);
const pkg = Joi.object({
  id: Joi.string(),
  boxNo: Joi.number().integer().example(1),
  code: Joi.string().example('SHP-2612-0042-01'),
  packageType: Joi.string().example('PALLET'),
  material: Joi.object({
    id: Joi.string(),
    code: Joi.string().example('PAL-RATED'),
    name: Joi.string(),
  }).allow(null),
  lengthCm: Joi.number().allow(null).example(120),
  widthCm: Joi.number().allow(null).example(80),
  heightCm: Joi.number().allow(null).example(75),
  dimWeightKg: Joi.number().allow(null).example(144),
  grossKg: Joi.number().allow(null).example(205),
  netKg: Joi.number().allow(null).example(200),
  sealNo: Joi.string().allow(null).example('SL-1001'),
  shipperTag: Joi.string().allow(null),
  loggerSerial: Joi.string().allow(null),
  coolantCount: Joi.number().integer(),
  tempMinC: Joi.number().allow(null),
  tempMaxC: Joi.number().allow(null),
  status: Joi.string().valid('OPEN', 'VERIFIED', 'ISSUE'),
  checks: Joi.array()
    .items(Joi.object({ key: Joi.string(), passed: Joi.boolean() }))
    .allow(null),
  photoKeys: Joi.array().items(Joi.string()),
  issueNote: Joi.string().allow(null),
  note: Joi.string().allow(null),
  verifiedBy: who,
  verifiedAt: Joi.string().allow(null),
  consumedAt: Joi.string().allow(null),
  version: Joi.number().integer(),
});
const packing = Joi.object({
  shipment: any.description('FEFO header + packer + qcPassedAt'),
  station: Joi.object({
    id: Joi.string(),
    code: Joi.string().example('P-01'),
    name: Joi.string(),
    coldCapable: Joi.boolean(),
  }).allow(null),
  lines: Joi.array().items(
    Joi.object({
      allocationId: Joi.string(),
      lineNo: Joi.number().integer(),
      sku: Joi.string().allow(null),
      name: Joi.string().allow(null).example('Layer Feed 50 kg'),
      batchNo: Joi.string().allow(null),
      expiryDate: Joi.string().allow(null),
      picked: Joi.number().integer().example(6),
      scanned: Joi.number().integer().example(4),
      remaining: Joi.number().integer().example(2),
      status: Joi.string().example('PICKED'),
    }).unknown(true),
  ),
  packages: Joi.array().items(pkg),
  totals: Joi.object({
    picked: Joi.number(),
    scanned: Joi.number(),
    packages: Joi.number(),
    verified: Joi.number(),
    netKg: Joi.number(),
    grossKg: Joi.number(),
  }),
  checks: Joi.array().items(
    Joi.object({ key: Joi.string().example('SEAL_CONDITION'), label: Joi.string() }),
  ),
  readiness: Joi.object({
    allScanned: Joi.boolean(),
    allVerified: Joi.boolean(),
    canComplete: Joi.boolean(),
    blockers: Joi.array().items(Joi.string()),
  }),
  history: Joi.array().items(
    Joi.object({
      at: Joi.string(),
      action: Joi.string().example('PACKAGE_VERIFIED'),
      note: Joi.string().allow(null),
      by: who,
    }),
  ),
});
const station = Joi.object({
  id: Joi.string(),
  warehouseId: Joi.string(),
  code: Joi.string().example('P-01'),
  name: Joi.string().example('Station P-01'),
  coldCapable: Joi.boolean(),
  active: Joi.boolean(),
  note: Joi.string().allow(null),
  packing: Joi.number().integer().description('Shipments packing here now'),
  version: Joi.number().integer(),
});
const material = Joi.object({
  id: Joi.string(),
  code: Joi.string().example('PAL-RATED'),
  name: Joi.string().example('Rated pallet'),
  kind: Joi.string().valid('CONTAINER', 'CONSUMABLE'),
  packageType: Joi.string().allow(null).example('PALLET'),
  lengthCm: Joi.number().allow(null),
  widthCm: Joi.number().allow(null),
  heightCm: Joi.number().allow(null),
  maxKg: Joi.number().allow(null).example(250),
  tareKg: Joi.number().allow(null).example(5),
  coldCapable: Joi.boolean(),
  kit: Joi.array().items(
    Joi.object({
      materialId: Joi.string(),
      code: Joi.string().allow(null),
      name: Joi.string().allow(null),
      qty: Joi.number().integer(),
    }),
  ),
  uom: Joi.string().example('EA'),
  note: Joi.string().allow(null),
  active: Joi.boolean(),
  version: Joi.number().integer(),
});
const stockRow = Joi.object({
  materialId: Joi.string(),
  warehouseId: Joi.string(),
  code: Joi.string(),
  name: Joi.string().example('Pallet wrap'),
  kind: Joi.string(),
  uom: Joi.string(),
  onHand: Joi.number().integer().example(18),
  minStock: Joi.number().integer().example(20),
  reorderQty: Joi.number().integer(),
  status: Joi.string().valid('IN_STOCK', 'LOW', 'OUT', 'NEGATIVE'),
  suggestedQty: Joi.number().integer().example(22),
  openRequest: Joi.object({
    id: Joi.string(),
    requestNo: Joi.string(),
    status: Joi.string(),
    qty: Joi.number().integer(),
  }).allow(null),
});
const request = Joi.object({
  id: Joi.string(),
  requestNo: Joi.string().example('RQ-2612-0003'),
  warehouseId: Joi.string(),
  material: Joi.object({
    id: Joi.string(),
    code: Joi.string().allow(null),
    name: Joi.string().allow(null),
    uom: Joi.string().allow(null),
  }),
  qty: Joi.number().integer().example(20),
  receivedQty: Joi.number().integer().allow(null),
  status: Joi.string().valid('OPEN', 'APPROVED', 'REJECTED', 'RECEIVED', 'CANCELLED'),
  note: Joi.string().allow(null),
  requestedBy: who,
  decidedBy: who,
  decidedAt: Joi.string().allow(null),
  decisionNote: Joi.string().allow(null),
  receivedBy: who,
  receivedAt: Joi.string().allow(null),
  version: Joi.number().integer(),
  createdAt: Joi.string(),
});
const plan = Joi.object({
  material: Joi.object({
    id: Joi.string(),
    code: Joi.string(),
    name: Joi.string(),
    packageType: Joi.string().allow(null),
    note: Joi.string().allow(null),
  }),
  packageCount: Joi.number().integer().example(2),
  netKgPerPackage: Joi.number().example(200),
  estGrossKgPerPackage: Joi.number().allow(null).example(205),
  lengthCm: Joi.number().allow(null),
  widthCm: Joi.number().allow(null),
  heightCm: Joi.number().allow(null),
  dimWeightKgPerPackage: Joi.number().allow(null).example(144),
});
const page = Joi.object({ nextCursor: Joi.string().allow(null), limit: Joi.number().integer() });

const SCOPE =
  '`warehouseId` limits to one warehouse (404 outside scope); without it, every warehouse in scope.';
const VERSIONED = 'Send `expectedVersion` (409 VERSION_CONFLICT when it moved).';
const STATE = 'The shipment must be PACKING (409 INVALID_STATE).';

/** D-75 packing (06.06–06.40): pack scan, packages, verify, complete, cartonisation, consumables. */
export const packingDocs = (aud: 'panel' | 'admin') => {
  const d = (s: string, p: string, o: Parameters<typeof wmsDoc>[4] = {}) =>
    wmsDoc(aud, PACKING_AREA, s, p, o);
  return {
    view: d('06.07 pack order', 'fulfilment.view', {
      data: packing,
      description:
        'The pack screen: picked vs pack-scanned units per lot (batch, expiry), packages with their checks, station, totals, readiness (`blockers`) and the verification history (06.36).',
    }),
    scan: d('06.34 scan picked units', 'fulfilment.manage', {
      data: Joi.object({
        result: Joi.string().valid('OK'),
        variantId: Joi.string(),
        qty: Joi.number().integer().example(1),
        lineRemaining: Joi.number().integer().example(3),
        remaining: Joi.number().integer().example(5),
        allScanned: Joi.boolean(),
      }),
      errors: [404, 409, 422],
      description: `\`code\`: unit QR (that unit, picked for this order), carton / case label (its units), GS1 / GTIN / vendor barcode (\`qty\`, default 1; refused with UNIT_SCAN_REQUIRED on unit-QR batches). Never above the picked quantity (EXCESS); a unit counts once (DUPLICATE). 409 reasons: UNKNOWN_CODE, WRONG_SKU, WRONG_BATCH, EXCESS, NOT_PICKED, DUPLICATE, UNIT_SCAN_REQUIRED, INVALID_STATE, each with \`details.expected\` / \`details.scanned\`; every scan is logged (stage PACK). ${STATE} 300 scans / minute per user.`,
      requestExample: { code: 'LB2611A-0001-00042' },
    }),
    savePackages: d('06.07 / 06.08 save packages', 'fulfilment.manage', {
      data: packing,
      errors: [404, 409, 422],
      description: `Replaces the OPEN packages (VERIFIED / ISSUE ones stay; box numbers continue after them). \`materialId\` = an active CONTAINER (type, size and kit come from it). Cold boxes: \`shipperTag\` + \`loggerSerial\` must be registered assets of this warehouse, free, the logger calibrated (422 ASSET_* / LOGGER_CALIBRATION_EXPIRED, 409 ASSET_NOT_AVAILABLE); they are bound to the shipment now. 422 INCOMPATIBLE_TEMPERATURE_CLASSES / HAZ_SEGREGATION as in the old pack. At most 200 packages. ${STATE}`,
      requestExample: {
        stationId: '019a0000-0000-7000-8000-0000000000c1',
        packages: [{ materialId: '019a0000-0000-7000-8000-0000000000d1', count: 2, grossKg: 205 }],
      },
    }),
    verify: d('06.09 verify a package', 'fulfilment.manage', {
      data: packing,
      errors: [404, 409, 422],
      description: `Records gross weight, size, seal and the 4 checks (\`WEIGHT_DIMENSIONS\`, \`SEAL_CONDITION\`, \`CONTENTS_MATCH\`, \`PHOTO_REVIEWED\`) with photos (media keys, purpose \`wms_evidence\`). All passed → VERIFIED; any failed → ISSUE (\`issueNote\` required, 422 ISSUE_NOTE_REQUIRED); PHOTO_REVIEWED passed needs a photo (422 PHOTO_REQUIRED). Verify again after a fix. ${VERSIONED} ${STATE}`,
      requestExample: {
        expectedVersion: 0,
        grossKg: 205,
        lengthCm: 120,
        widthCm: 80,
        heightCm: 75,
        sealNo: 'SL-1001',
        checks: [
          { key: 'WEIGHT_DIMENSIONS', passed: true },
          { key: 'SEAL_CONDITION', passed: true },
          { key: 'CONTENTS_MATCH', passed: true },
          { key: 'PHOTO_REVIEWED', passed: true },
        ],
        photoKeys: ['wms_evidence/2026/12/packing-10024.jpg'],
      },
    }),
    complete: d('06.10 complete packing', 'fulfilment.manage', {
      data: packing,
      errors: [404, 409, 422],
      description: `Needs every picked unit scanned (409 PACK_SCAN_INCOMPLETE with the lines), at least one package (NO_PACKAGES) and every package VERIFIED (PACKAGES_NOT_VERIFIED). One transaction: stock PICKED → PACKED, the packages' materials (container + kit) leave stock (it may go below zero: PACK_MATERIAL alert), a QC PASS record (the 4 checks), PACKING → QC with \`qcPassedAt\`. Next: the existing \`stage\` route. The old \`pack\` + \`qc\` routes still work. ${STATE}`,
      requestExample: { note: 'All boxes sealed' },
    }),
    cartonisation: d('06.31 carton recommendation', 'fulfilment.view', {
      data: Joi.object({
        shipmentId: Joi.string(),
        shipmentNo: Joi.string(),
        coldRequired: Joi.boolean(),
        netKg: Joi.number().example(400),
        carrierDivisor: Joi.number().integer().example(5000),
        recommended: plan.allow(null),
        alternatives: Joi.array().items(plan),
        requirements: Joi.array().items(
          Joi.object({
            materialId: Joi.string(),
            code: Joi.string().allow(null),
            name: Joi.string(),
            required: Joi.number().integer(),
            available: Joi.number().integer(),
            minStock: Joi.number().integer(),
            after: Joi.number().integer(),
          }),
        ),
        warnings: Joi.array().items(Joi.string().example('Pallet wrap below minimum stock')),
      }),
      description:
        'Active containers that suit the shipment (cold → cold-capable only; otherwise plain ones): fewest packages for the net weight, then least spare load. Dimensional weight = L × W × H ÷ `fulfilment.carrierDivisor` (5000 cm³/kg). Requirements = containers + their kits against the stock now.',
    }),
    cartonApply: d('06.31 save the packing plan', 'fulfilment.manage', {
      data: packing,
      errors: [404, 409, 422],
      description:
        'Saves `packageCount` × the container (default: the recommendation) as the OPEN packages, net weight split evenly — same rules as PUT packages.',
      requestExample: { packageCount: 2, grossKg: 205 },
    }),
    deliveryNote: d('05.04 delivery note (PDF)', 'fulfilment.view', {
      errors: [404],
      description:
        'A4 PDF: one row per lot shipped (batch, expiry, qty), packages, seals, invoice number. Rendered outside any transaction.',
    }),
    stations: d('06.07 packing stations', 'fulfilment.view', {
      data: Joi.object({ items: Joi.array().items(station) }),
      description: `Stations by warehouse and code, with how many shipments pack there now. D-78: state (ACTIVE | IDLE) and currentPacker. ${SCOPE}`,
    }),
    stationCreate: d('06.07 add a packing station', 'warehouse.configure', {
      status: 201,
      data: station,
      errors: [409, 422],
      description: 'Code unique per warehouse (409).',
      requestExample: {
        warehouseId: '019a0000-0000-7000-8000-0000000000aa',
        code: 'P-01',
        name: 'Station P-01',
        coldCapable: false,
      },
    }),
    stationPatch: d('06.07 change a packing station', 'warehouse.configure', {
      data: station,
      errors: [404, 409, 422],
      description: VERSIONED,
      requestExample: { active: false, expectedVersion: 0 },
    }),
    materials: d('06.31 packing materials', 'fulfilment.view', {
      data: Joi.object({ items: Joi.array().items(material) }),
      description:
        'One master for every warehouse: containers (become packages; size, rated load, own weight, cold-capable, kit of consumables per package) and consumables.',
    }),
    materialCreate: d('06.31 add a packing material', 'warehouse.configure', {
      status: 201,
      data: material,
      errors: [409, 422],
      description:
        'Changing the master needs `warehouse.configure` held for all warehouses (403). A container needs `packageType`; a kit lists consumables only (422 KIT_INVALID). Code unique (409).',
      requestExample: {
        code: 'PAL-RATED',
        name: 'Rated pallet',
        kind: 'CONTAINER',
        packageType: 'PALLET',
        lengthCm: 120,
        widthCm: 80,
        heightCm: 75,
        maxKg: 250,
        tareKg: 5,
        kit: [{ materialId: '019a0000-0000-7000-8000-0000000000e1', qty: 1 }],
      },
    }),
    materialPatch: d('06.31 change a packing material', 'warehouse.configure', {
      data: material,
      errors: [404, 409, 422],
      description: `Code and kind never change; needs warehouse.configure for all warehouses (403). ${VERSIONED}`,
      requestExample: { maxKg: 300, expectedVersion: 0 },
    }),
    stock: d('06.32 packing material stock', 'fulfilment.view', {
      data: Joi.object({ warehouseId: Joi.string(), items: Joi.array().items(stockRow) }),
      description:
        'Every active material at one warehouse: on hand (below zero when packing used more than was booked in), minimum, status IN_STOCK / LOW / OUT / NEGATIVE, suggested restock quantity and the live request.',
    }),
    stockLimits: d('06.32 set minimum / reorder quantity', 'warehouse.configure', {
      data: Joi.object({
        materialId: Joi.string(),
        warehouseId: Joi.string(),
        onHand: Joi.number().integer(),
        minStock: Joi.number().integer(),
        reorderQty: Joi.number().integer(),
        status: Joi.string(),
      }),
      errors: [404, 422],
      description: 'Per warehouse. The PACK_MATERIAL alert fires at or below the minimum.',
      requestExample: {
        warehouseId: '019a0000-0000-7000-8000-0000000000aa',
        minStock: 20,
        reorderQty: 40,
      },
    }),
    requests: d('06.33 restock requests', 'fulfilment.view', {
      paginated: true,
      data: Joi.array().items(request),
      meta: page,
      description: `Newest first, keyset on (createdAt, id). ${SCOPE}`,
    }),
    requestCreate: d('06.33 request a restock', 'inventory.restock_request', {
      status: 201,
      data: request,
      errors: [409, 422],
      description:
        'One live (OPEN / APPROVED) request per material and warehouse (409 RESTOCK_OPEN with its number).',
      requestExample: {
        warehouseId: '019a0000-0000-7000-8000-0000000000aa',
        materialId: '019a0000-0000-7000-8000-0000000000e1',
        qty: 20,
      },
    }),
    requestApprove: d('06.33 approve a restock', 'fulfilment.supervise', {
      data: request,
      errors: [404, 409],
      description: `OPEN → APPROVED. The requester cannot approve (409 SAME_USER). ${VERSIONED}`,
      requestExample: { expectedVersion: 0 },
    }),
    requestReject: d('06.33 reject a restock', 'fulfilment.supervise', {
      data: request,
      errors: [404, 409, 422],
      description: `OPEN → REJECTED with a reason; not by the requester (409 SAME_USER). ${VERSIONED}`,
      requestExample: { expectedVersion: 0, reason: 'Enough wrap at the depot' },
    }),
    requestReceive: d('06.33 receive a restock', 'fulfilment.supervise', {
      data: request,
      errors: [404, 409],
      description: `APPROVED → RECEIVED: \`receivedQty\` (default the requested qty) goes into stock with a ledger row, in one transaction. ${VERSIONED}`,
      requestExample: { expectedVersion: 1, receivedQty: 20 },
    }),
    requestCancel: d('06.33 cancel a restock', 'inventory.restock_request', {
      data: request,
      errors: [404, 409],
      description: `OPEN / APPROVED → CANCELLED by the requester; anyone else needs \`fulfilment.supervise\`. ${VERSIONED}`,
      requestExample: { expectedVersion: 0 },
    }),
  };
};
