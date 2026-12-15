import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_ADMIN, IDEMPOTENCY_HEADER, ok, page } from '../../docs/shared.js';
import { ADMIN_ADS_SETUP_TAG } from '../placements/index.js';

const advertiserSchema = Joi.object({
  id: Joi.string().guid().description('Also the VENDOR scope id of its vendor users’ roles'),
  name: Joi.string(),
  legalName: Joi.string(),
  gstin: Joi.string().allow(null),
  stateCode: Joi.string().example('37'),
  billingAddress: Joi.object(),
  licences: Joi.array().items(Joi.object()),
  licenceValidUntil: Joi.string().allow(null).description('Earliest licence expiry'),
  kycVerifiedAt: Joi.date().iso().allow(null),
  kycVerifiedBy: Joi.string().guid().allow(null),
  brandIds: Joi.array().items(Joi.string().guid()),
  launchPartnerUntil: Joi.string().allow(null),
  status: Joi.string().valid('ACTIVE', 'SUSPENDED', 'CLOSED'),
  statusReason: Joi.string().allow(null),
  closedAt: Joi.date().iso().allow(null),
  createdBy: Joi.string().guid(),
  vendorId: Joi.string().guid().allow(null).description('D-79: the vendor (warehouse vendor id); null = not linked yet'),
  licenceValidity: Joi.object().pattern(Joi.string(), Joi.string().allow(null)).allow(null).description('D-79: licence coverage per category (null value = uncovered)'),
  lockedFields: Joi.array().items(Joi.string()).description('D-79: fields managed in the vendor profile (read-only here)'),
  version: Joi.number().integer(),
  createdAt: Joi.date().iso(),
  updatedAt: Joi.date().iso(),
}).meta({ className: 'AdAdvertiser' });

const example = {
  id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d7a01',
  name: 'Godavari Biologicals',
  legalName: 'Godavari Biologicals Private Limited',
  gstin: '37AABCG1234F1Z5',
  stateCode: '37',
  billingAddress: {
    line1: 'Plot 7, APIIC Industrial Park',
    city: 'Rajahmundry',
    district: 'East Godavari',
    pinCode: '533103',
    state: 'Andhra Pradesh',
  },
  licences: [{ type: 'DRUG_LICENCE', number: 'AP/EG/2024/0193', expiresOn: '2027-03-31' }],
  licenceValidUntil: '2027-03-31',
  kycVerifiedAt: '2026-12-07T05:30:00.000Z',
  kycVerifiedBy: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d5e31',
  brandIds: ['0193a5f2-7c1e-7b2a-9f00-1a2b3c4d8b01'],
  launchPartnerUntil: '2027-01-31',
  status: 'ACTIVE',
  statusReason: null,
  closedAt: null,
  createdBy: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d5e31',
  vendorId: null,
  licenceValidity: null,
  lockedFields: [],
  version: 0,
  createdAt: '2026-12-07T05:30:00.000Z',
  updatedAt: '2026-12-07T05:30:00.000Z',
};

const request = {
  name: example.name,
  legalName: example.legalName,
  gstin: example.gstin,
  stateCode: 'AP',
  billingAddress: example.billingAddress,
  licences: example.licences,
  brandIds: example.brandIds,
  launchPartnerUntil: example.launchPartnerUntil,
  kycVerified: true,
};

export const ADVERTISER_DOCS = {
  list: {
    tag: ADMIN_ADS_SETUP_TAG,
    summary: 'List advertisers',
    description: 'Newest first. `q` = part of the trade or legal name.',
    auth: AUTH_ADMIN,
    permission: 'ads.view',
    success: {
      status: 200,
      description: 'Advertisers',
      data: Joi.array().items(advertiserSchema),
      paginated: true,
      example: page([example]),
    },
  },
  get: {
    tag: ADMIN_ADS_SETUP_TAG,
    summary: 'Get one advertiser',
    auth: AUTH_ADMIN,
    permission: 'ads.view',
    success: {
      status: 200,
      description: 'Advertiser',
      data: advertiserSchema,
      example: ok(example),
    },
    errors: [404],
  },
  create: {
    tag: ADMIN_ADS_SETUP_TAG,
    summary: 'Create an advertiser profile',
    description:
      'The profile a vendor books ads under. Then, in Staff & Roles, give the vendor user a VENDOR-audience role holding `vendor_ads.view` / `vendor_ads.manage`, scoped VENDOR to this id. `stateCode` accepts "37" or "AP"; a GSTIN must start with that state. 422 on a bad state or GSTIN. Audited.',
    auth: AUTH_ADMIN,
    permission: 'ads.configure',
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: request,
    success: { status: 201, description: 'Created', data: advertiserSchema, example: ok(example) },
    errors: [422],
  },
  update: {
    tag: ADMIN_ADS_SETUP_TAG,
    summary: 'Edit, verify KYC, suspend or reactivate an advertiser',
    description:
      'Partial update with `expectedVersion` and a `reason`. `kycVerified: true` stamps the caller and now. SUSPENDED = no new bookings (running ones keep serving unless paused). Closing comes with the ad wallet. 409 `CLOSED`, `VERSION_CONFLICT`. Audited.',
    auth: AUTH_ADMIN,
    permission: 'ads.configure',
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: {
      expectedVersion: 0,
      status: 'SUSPENDED',
      statusReason: 'Drug licence renewal pending',
      reason: 'Licence expired on 31 Mar',
    },
    success: {
      status: 200,
      description: 'Updated',
      data: advertiserSchema,
      example: ok({
        ...example,
        status: 'SUSPENDED',
        statusReason: 'Drug licence renewal pending',
        version: 1,
      }),
    },
    errors: [404, 409, 422],
    errorExamples: {
      409: [
        { summary: 'Closed', message: 'This advertiser is closed', details: { reason: 'CLOSED' } },
        {
          summary: 'Changed by someone else',
          message: 'Changed by someone else; reload and try again',
          details: { reason: 'VERSION_CONFLICT', currentVersion: 1 },
        },
      ],
    },
  },
} satisfies Record<string, RouteDocs>;
