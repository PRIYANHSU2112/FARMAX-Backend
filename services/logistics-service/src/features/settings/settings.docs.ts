import type { RouteDocs } from '@farmx/common/server';

import { AUTH_GLOBAL, IDS, tagOf } from '../../docs/shared.js';

export const SETTINGS_AREA = 'Settings';

const setting = {
  key: 'eligibility',
  value: {
    driver: ['DRIVING_LICENCE', 'AADHAAR'],
    coldDriver: ['COLD_CHAIN_TRAINING'],
    vehicle: ['VEHICLE_INSURANCE', 'VEHICLE_PERMIT', 'PUC', 'VEHICLE_FITNESS'],
  },
  default: {
    driver: ['DRIVING_LICENCE', 'AADHAAR'],
    coldDriver: ['COLD_CHAIN_TRAINING'],
    vehicle: ['VEHICLE_INSURANCE', 'VEHICLE_PERMIT', 'PUC', 'VEHICLE_FITNESS'],
  },
  version: 0,
  updatedByUserId: null,
  updatedAt: null,
};

export const settingsDocs: { list: RouteDocs; update: RouteDocs } = {
  list: {
    tag: tagOf('admin', SETTINGS_AREA),
    summary: 'Driver-app settings',
    description:
      'Every setting with its current value, default and version (0 = never changed). Keys:\n' +
      '- `documents` `{ dueSoonDays: [30, 7, 1] }` "due soon" notices before a document expires;\n' +
      '- `eligibility` `{ driver, coldDriver, vehicle }` documents that must be VERIFIED and in date for trips (cold = refrigerated / CC_* loads);\n' +
      '- `consent` `{ locationVersion }` the location-tracking consent version the app must accept.',
    auth: AUTH_GLOBAL,
    permission: 'logistics.settings_manage',
    success: { status: 200, description: 'Settings', example: { success: true, data: [setting] } },
  },
  update: {
    tag: tagOf('admin', SETTINGS_AREA),
    summary: 'Change a driver-app setting',
    description:
      "Replaces the whole value (checked against the key's own rules → 422 `value.<path>`). Optimistic lock: send the `version` you read (0 = default). Audited with the reason. Changing `eligibility` re-checks every driver and vehicle in the background.",
    auth: AUTH_GLOBAL,
    permission: 'logistics.settings_manage',
    requestExample: {
      value: { dueSoonDays: [30, 7, 1] },
      expectedVersion: 0,
      reason: 'Default notice days confirmed by LOG',
    },
    success: {
      status: 200,
      description: 'The updated setting',
      example: {
        success: true,
        data: {
          ...setting,
          version: 1,
          updatedByUserId: IDS.staff,
          updatedAt: '2026-12-02T10:30:00.000Z',
        },
      },
    },
    errors: [409, 422],
    errorExamples: {
      409: {
        message: 'This was changed by someone else; reload and try again',
        details: { reason: 'VERSION_CONFLICT', currentVersion: 2 },
      },
    },
  },
};
