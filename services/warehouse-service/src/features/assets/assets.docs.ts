import Joi from 'joi';

import { wmsDoc } from '../../docs/shared.js';

export const ASSETS_AREA = 'Cold-chain assets';

const any = Joi.object().unknown(true);
const list = Joi.array().items(any);
const KEY = 'logistics.assets_manage';

export const assetsDocs = (aud: 'panel' | 'admin') => {
  const D = (s: string, o: Parameters<typeof wmsDoc>[4] = {}) =>
    wmsDoc(aud, ASSETS_AREA, s, KEY, o);
  return {
    list: D('Assets', {
      data: list,
      paginated: true,
      description:
        'Insulated shippers, temperature loggers and coolant packs of the warehouses in scope (D-67). Status: AVAILABLE → PACKED (packing) → ISSUED (pickup custody confirmed) → RETURNED (driver return scan) → IN_CLEANING (reuse + 1) → AVAILABLE; QUARANTINE / LOST / RETIRED. `q` = part of the tag.',
    }),
    detail: D('Asset detail', {
      data: any,
      description: 'With the last 50 movements (append-only) and the calibration certificates.',
    }),
    create: D('Register assets', {
      status: 201,
      data: list,
      errors: [404, 409, 422],
      description:
        'Up to 100 tags of one kind at a warehouse (tags are unique everywhere → 409 `TAG_TAKEN`). Loggers need a calibration before packing.',
      requestExample: {
        warehouseId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d8b03',
        kind: 'SHIPPER',
        tags: ['SHP-00121', 'SHP-00122'],
        reuseLimit: 200,
      },
    }),
    move: D('Send empty assets to another warehouse', {
      data: any,
      errors: [404, 409, 422],
      description:
        'D-67 Phase 7: empty shippers / loggers (AVAILABLE, IN_CLEANING or QUARANTINE) go back to the mother warehouse or to another depot: the register moves them at once (movement MOVE, audited with the note). Assets on a received transfer move automatically. In-transit tracking of empties is Future.',
      requestExample: {
        assetIds: ['0193a5f2-7c1e-7b2a-9f00-1a2b3c4d8b10'],
        toWarehouseId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9c03',
        note: 'Empties back to the mother warehouse on TRP-2612-0050',
      },
    }),
    transition: D('Move assets', {
      data: list,
      errors: [404, 409, 422],
      description:
        'Staff moves for many assets: `IN_CLEANING` (from RETURNED, counts a reuse), `AVAILABLE` (from IN_CLEANING / QUARANTINE), `QUARANTINE`, `LOST` (from ISSUED / RETURNED), `RETIRED`. Packing, custody and returns move them automatically. 409 `INVALID_STATE` names the asset.',
      requestExample: {
        assetIds: ['0193a5f2-7c1e-7b2a-9f00-1a2b3c4d8b10'],
        to: 'IN_CLEANING',
        reason: 'Washed after trip TRP-2612-0042',
      },
    }),
    calibrate: D('Add a logger calibration', {
      status: 201,
      data: any,
      errors: [404, 422],
      description:
        'Certificate dates (+ optional PDF receipt, `purpose=wms_document`). `calibratedUntil` = the latest valid-until; an out-of-calibration logger cannot be packed (422 `LOGGER_CALIBRATION_EXPIRED`).',
      requestExample: {
        calibratedAt: '2026-11-30',
        validUntil: '2027-11-29',
        certificateNo: 'CAL-55821',
        receipt: null,
      },
    }),
  };
};
