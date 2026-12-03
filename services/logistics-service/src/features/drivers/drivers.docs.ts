import type { RouteDocs } from '@farmx/common/server';

import {
  AUTH_DRIVER,
  AUTH_STAFF,
  DRIVER_TAG,
  IDEMPOTENCY_HEADER,
  IDS,
  tagOf,
} from '../../docs/shared.js';
import type { Audience } from '../../middleware/guards.js';

export const DRIVERS_AREA = 'Drivers & vehicles';
export const PROFILE_AREA = 'Profile';

const eligibility = {
  eligible: false,
  coldEligible: false,
  reasons: ['DRIVING_LICENCE_MISSING', 'COLD_CHAIN_TRAINING_MISSING'],
  validUntil: null,
};
const warehouse = {
  id: IDS.warehouse,
  code: 'TNK',
  name: 'Tanuku Depot',
  city: 'Tanuku',
  district: 'West Godavari',
  stateCode: 'AP',
};
const me = {
  driverId: IDS.driver,
  name: 'Ravi Kumar',
  phone: '+919876543210',
  photoUrl: 'https://cdn.example/private/driver/0193….jpg?X-Amz-Signature=…',
  driverType: 'PARTNER',
  warehouse,
  vehicle: { vehicleId: IDS.vehicle, regNo: 'AP39TX4521', vehicleClass: 'LCV', refrigerated: true },
  consent: {
    location: {
      requiredVersion: 1,
      acceptedVersion: 1,
      acceptedAt: '2026-12-02T06:00:00.000Z',
      required: false,
    },
  },
  pan: 'XXXXX7741Q',
  aadhaarLast4: '4521',
  eligibility,
};
const vehicle = {
  vehicleId: IDS.vehicle,
  regNo: 'AP39TX4521',
  vehicleClass: 'LCV',
  refrigerated: true,
  warehouseId: IDS.warehouse,
  fleetStatus: 'ACTIVE',
  eligibility: {
    eligible: true,
    coldEligible: true,
    reasons: [],
    validUntil: '2027-03-31',
  },
};
const REASONS =
  'Eligibility `reasons`: `<DOC>_MISSING` / `<DOC>_EXPIRED` (a required document is not VERIFIED or is past its valid-until), `NOT_REFRIGERATED` (vehicle, cold loads), `ACCOUNT_DELETED`. `eligible` gates every trip of an app driver; `coldEligible` also gates cold (CC_*) loads. Required documents come from the `eligibility` setting. `validUntil` = the first required document to expire.';

export const driverAppDocs: { me: RouteDocs; patchMe: RouteDocs; consent: RouteDocs } = {
  me: {
    tag: DRIVER_TAG(PROFILE_AREA),
    summary: 'My profile',
    description: `Profile / Start Shift header: name and phone (fleet master), photo (5-minute signed URL), driver type, home warehouse, default vehicle, location consent state, masked PAN, Aadhaar last 4 and eligibility. ${REASONS}`,
    auth: AUTH_DRIVER,
    rateLimit: '120 reads per user per minute',
    success: { status: 200, description: 'Profile', example: { success: true, data: me } },
  },
  patchMe: {
    tag: DRIVER_TAG(PROFILE_AREA),
    summary: 'Change my profile photo',
    description:
      'Upload the image first: `POST /v1/upload?purpose=driver_document` (JPEG / PNG / WebP ≤ 10 MB), then send its `receipt`. The previous photo is deleted.',
    auth: AUTH_DRIVER,
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: { photoReceipt: 'eyJwdXJwb3NlIjoiZHJpdmVyX2RvY3VtZW50Ii4uLn0.c2lnbmF0dXJl' },
    success: { status: 200, description: 'Profile', example: { success: true, data: me } },
    errors: [422],
  },
  consent: {
    tag: DRIVER_TAG(PROFILE_AREA),
    summary: 'Accept location tracking',
    description:
      'The "Allow location" popup: accept the CURRENT consent version (`consent.location.requiredVersion` from `GET /me`). Needed before a shift starts (Phase 2). Audited.',
    auth: AUTH_DRIVER,
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: { type: 'LOCATION_TRACKING', version: 1 },
    success: {
      status: 200,
      description: 'Accepted',
      example: {
        success: true,
        data: { type: 'LOCATION_TRACKING', version: 1, acceptedAt: '2026-12-02T06:00:00.000Z' },
      },
    },
    errors: [422],
    errorExamples: {
      422: {
        message: 'A newer consent text exists; show it again and accept the current version',
        details: { reason: 'CONSENT_VERSION_OUTDATED', currentVersion: 2 },
      },
    },
  },
};

export const driversDocs = (
  aud: Audience,
): { list: RouteDocs; detail: RouteDocs; vehicles: RouteDocs; vehicle: RouteDocs } => ({
  list: {
    tag: tagOf(aud, DRIVERS_AREA),
    summary: 'Driver compliance list',
    description: `Drivers whose home warehouse is in your scope (pool drivers: GLOBAL only), with app login, consent and eligibility. Filter \`app=true\` for driver-app users. Names and phones come from the fleet master. ${REASONS}`,
    auth: AUTH_STAFF(aud),
    permission: 'drivers.view',
    success: {
      status: 200,
      description: 'Drivers',
      paginated: true,
      example: {
        success: true,
        data: [
          {
            driverId: IDS.driver,
            name: 'Ravi Kumar',
            phone: '+919876543210',
            driverType: 'PARTNER',
            warehouseId: IDS.warehouse,
            app: true,
            fleetStatus: 'ACTIVE',
            deleted: false,
            consentAccepted: true,
            eligibility,
          },
        ],
        meta: { nextCursor: null, limit: 20 },
      },
    },
    errors: [422],
  },
  detail: {
    tag: tagOf(aud, DRIVERS_AREA),
    summary: 'Driver compliance detail',
    description: `One driver: identity, photo, default vehicle, consent, masked PAN, Aadhaar last 4, eligibility. ${REASONS}`,
    auth: AUTH_STAFF(aud),
    permission: 'drivers.view',
    success: {
      status: 200,
      description: 'Driver',
      example: {
        success: true,
        data: {
          ...me,
          licenceNo: 'AP3920190004521',
          carrierId: null,
          app: true,
          fleetStatus: 'ACTIVE',
          deletedAt: null,
          vehicle,
          consent: { locationVersion: 1, acceptedAt: '2026-12-02T06:00:00.000Z' },
          version: 3,
        },
      },
    },
    errors: [404],
  },
  vehicles: {
    tag: tagOf(aud, DRIVERS_AREA),
    summary: 'Vehicle compliance list',
    description: `Vehicles whose home warehouse is in your scope (pool vehicles: GLOBAL only) with eligibility. ${REASONS}`,
    auth: AUTH_STAFF(aud),
    permission: 'drivers.view',
    success: {
      status: 200,
      description: 'Vehicles',
      paginated: true,
      example: { success: true, data: [vehicle], meta: { nextCursor: null, limit: 20 } },
    },
    errors: [422],
  },
  vehicle: {
    tag: tagOf(aud, DRIVERS_AREA),
    summary: 'Vehicle compliance detail',
    auth: AUTH_STAFF(aud),
    permission: 'drivers.view',
    success: {
      status: 200,
      description: 'Vehicle',
      example: { success: true, data: { ...vehicle, carrierId: null, version: 2 } },
    },
    errors: [404],
  },
});
