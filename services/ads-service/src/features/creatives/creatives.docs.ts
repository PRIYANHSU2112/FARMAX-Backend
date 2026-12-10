import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import {
  ADMIN_ADS_REVIEW_TAG,
  ADVERTISER_HEADER,
  AUTH_ADMIN,
  AUTH_VENDOR,
  IDEMPOTENCY_HEADER,
  VENDOR_ADS_TAG,
  ok,
  page,
} from '../../docs/shared.js';

const check = Joi.object({
  check: Joi.string().valid(
    'RESOLUTION',
    'FILE_SIZE_LENGTH',
    'TEXT_DENSITY',
    'BANNED_WORDS',
    'PRICE_CONSISTENCY',
    'RX_FLAG',
    'LINKED_OFFER_EXPIRY',
    'PROHIBITED_CLAIMS',
  ),
  passed: Joi.boolean(),
  code: Joi.string().allow(null).description('Return code the failure maps to (CV-01 …)'),
  fix: Joi.string().allow(null).description('What to change'),
  detail: Joi.string().allow(null),
  matches: Joi.array().items(
    Joi.object({ term: Joi.string(), suggestion: Joi.string().allow(null) }),
  ),
}).meta({ className: 'AdPrecheck' });

const rendition = Joi.object({
  url: Joi.string(),
  key: Joi.string(),
  width: Joi.number().integer(),
  height: Joi.number().integer(),
  bytes: Joi.number().integer(),
  sha256: Joi.string(),
  durationSeconds: Joi.number(),
  poster: Joi.object({
    url: Joi.string(),
    width: Joi.number(),
    height: Joi.number(),
    bytes: Joi.number(),
  }),
}).meta({ className: 'AdRendition' });

export const creativeSchema = Joi.object({
  id: Joi.string().guid(),
  advertiserId: Joi.string().guid(),
  name: Joi.string(),
  source: Joi.string().valid('STUDIO', 'UPLOAD'),
  templateCode: Joi.string().allow(null),
  format: Joi.string().valid('IMAGE', 'VIDEO'),
  productId: Joi.string().guid().allow(null),
  variantId: Joi.string().guid().allow(null),
  layers: Joi.object({
    headline: Joi.string(),
    subline: Joi.string().allow(null, ''),
    cta: Joi.string(),
    textBoxes: Joi.array().items(Joi.object()),
  }),
  renditions: Joi.object()
    .pattern(Joi.string(), rendition)
    .description('One upload per placement code'),
  precheck: Joi.array().items(check),
  precheckAt: Joi.date().iso().allow(null),
  status: Joi.string().valid('DRAFT', 'READY').description('READY = all eight prechecks pass'),
  needsClinical: Joi.boolean().description('Rx product or disease term: Clinical Lead step'),
  version: Joi.number().integer(),
  createdAt: Joi.date().iso(),
  updatedAt: Joi.date().iso(),
}).meta({ className: 'AdCreative' });

export const creativeExample = {
  id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4dc001',
  advertiserId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d5e01',
  name: 'IBD int.-plus · October hero',
  source: 'STUDIO',
  templateCode: 'COLD_CHAIN_VACCINE',
  format: 'IMAGE',
  productId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d7a01',
  variantId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d7b01',
  layers: {
    headline: 'Aids protection against IBD (Gumboro)',
    subline: 'Intermediate-plus strain · keep at 2–8 °C',
    cta: 'VIEW_PRODUCT',
    textBoxes: [{ x: 0.05, y: 0.1, w: 0.4, h: 0.18 }],
  },
  renditions: {
    P1_HOME_HERO: {
      url: 'https://cdn.farmx.in/farmx/0193a5f2-ad01-t.webp',
      key: 'farmx/0193a5f2-ad01-t.webp',
      width: 2400,
      height: 1200,
      bytes: 312_400,
      sha256: '9f2c…',
    },
  },
  precheck: [
    { check: 'RESOLUTION', passed: true, code: null, fix: null, detail: 'P1_HOME_HERO 2400×1200' },
    {
      check: 'RX_FLAG',
      passed: true,
      code: null,
      fix: null,
      detail: 'Clinical Lead review is added (disease claim: ibd, gumboro)',
    },
  ],
  precheckAt: '2026-12-08T05:30:00.000Z',
  status: 'READY',
  needsClinical: true,
  version: 3,
  createdAt: '2026-12-08T05:00:00.000Z',
  updatedAt: '2026-12-08T05:30:00.000Z',
};

const vendorDoc = (d: Omit<RouteDocs, 'tag' | 'auth'> & { write?: boolean }): RouteDocs => {
  const { write, ...rest } = d;
  return {
    tag: VENDOR_ADS_TAG,
    auth: AUTH_VENDOR,
    headers: write === true ? { ...ADVERTISER_HEADER, ...IDEMPOTENCY_HEADER } : ADVERTISER_HEADER,
    ...rest,
  };
};

const one = (description: string) => ({
  status: 200 as const,
  description,
  data: creativeSchema,
  example: ok(creativeExample),
});

const term = Joi.object({
  id: Joi.string().guid(),
  kind: Joi.string().valid('BANNED_WORD', 'PROHIBITED_CLAIM', 'DISEASE_TERM'),
  term: Joi.string(),
  suggestion: Joi.string().allow(null),
  note: Joi.string().allow(null),
  createdBy: Joi.string().guid().allow(null),
  createdAt: Joi.date().iso(),
}).meta({ className: 'AdReviewTerm' });
const termExample = {
  id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4dd001',
  kind: 'PROHIBITED_CLAIM',
  term: 'stops',
  suggestion: 'aids protection against',
  note: null,
  createdBy: null,
  createdAt: '2026-12-08T00:00:00.000Z',
};

export const CREATIVE_DOCS = {
  templates: vendorDoc({
    summary: 'Studio templates, placement sizes, limits and return codes',
    description:
      'Templates (text box layout + buttons), the pixel size each placement needs (P3 uses the catalogue product card: no upload), file limits (image < 500 KB, motion ≤ 2 MB and ≤ 10 s, text ≤ 20 % of the canvas) and the CV return codes.',
    permission: 'vendor_ads.view',
    success: { status: 200, description: 'Studio setup', data: Joi.object(), example: ok({}) },
  }),
  brandKit: vendorDoc({
    summary: 'Brand kit',
    description: 'Logo, colours and fonts loaded into every template; null until saved.',
    permission: 'vendor_ads.view',
    success: {
      status: 200,
      description: 'Brand kit',
      data: Joi.object({
        logoUrl: Joi.string().allow(null),
        colors: Joi.array().items(Joi.string()),
        fonts: Joi.array().items(Joi.string()),
      }).allow(null),
      example: ok({ logoUrl: null, colors: ['#1B5E20'], fonts: ['Urbanist'] }),
    },
  }),
  setBrandKit: vendorDoc({
    summary: 'Save the brand kit',
    description:
      'Logo = the `receipt` of an ad_creative image upload (`POST /v1/upload?purpose=ad_creative`); `removeLogo` clears it.',
    permission: 'vendor_ads.manage',
    write: true,
    requestExample: { colors: ['#1B5E20', '#FBC02D'], fonts: ['Urbanist', 'Inter'] },
    success: { status: 200, description: 'Saved', data: Joi.object(), example: ok({}) },
    errors: [409, 422],
  }),
  list: vendorDoc({
    summary: 'My creatives',
    permission: 'vendor_ads.view',
    success: {
      status: 200,
      description: 'Creatives, newest first',
      data: Joi.array().items(creativeSchema),
      paginated: true,
      example: page([creativeExample]),
    },
  }),
  get: vendorDoc({
    summary: 'One creative',
    permission: 'vendor_ads.view',
    success: one('Creative'),
    errors: [404],
  }),
  create: vendorDoc({
    summary: 'New creative',
    description:
      'Text layers (no typed price: the app draws the live name / pack / price chip and the fixed Sponsored tag). The product must be a PUBLISHED product of your brands. Prechecks run at once; upload the placement sizes next.',
    permission: 'vendor_ads.manage',
    write: true,
    requestExample: {
      name: creativeExample.name,
      source: 'STUDIO',
      templateCode: 'COLD_CHAIN_VACCINE',
      format: 'IMAGE',
      productId: creativeExample.productId,
      variantId: creativeExample.variantId,
      layers: creativeExample.layers,
    },
    success: { ...one('Created'), status: 201 },
    errors: [409, 422],
  }),
  update: vendorDoc({
    summary: 'Edit a creative',
    description:
      'Prechecks run again. 409 CREATIVE_IN_USE while a booking with it is in review or running (make a new creative), VERSION_CONFLICT on a stale `expectedVersion`.',
    permission: 'vendor_ads.manage',
    write: true,
    requestExample: { expectedVersion: 3, layers: creativeExample.layers },
    success: one('Updated'),
    errors: [404, 409, 422],
  }),
  renditions: vendorDoc({
    summary: 'Attach placement uploads',
    description:
      'Per placement: the `receipt` of `POST /v1/upload?purpose=ad_creative` (signed, 1 h, by you). VIDEO creatives add the poster image (offline fallback). `remove` drops sizes. Prechecks run again.',
    permission: 'vendor_ads.manage',
    write: true,
    requestExample: {
      expectedVersion: 3,
      items: [{ placementCode: 'P1_HOME_HERO', receipt: 'eyJwdXJwb3NlIjoi….sig' }],
    },
    success: one('Updated'),
    errors: [404, 409, 422],
  }),
  precheck: vendorDoc({
    summary: 'Run the eight prechecks again',
    description:
      'With today’s review words. Stored, except on a creative frozen by review (answered only).',
    permission: 'vendor_ads.manage',
    write: true,
    success: one('Checked'),
    errors: [404],
  }),
  listTerms: {
    tag: ADMIN_ADS_REVIEW_TAG,
    summary: 'Banned & claim words',
    description:
      'Words the prechecks look for: BANNED_WORD (fails), PROHIBITED_CLAIM (fails, with label-safe wording), DISEASE_TERM (adds the Clinical Lead step).',
    auth: AUTH_ADMIN,
    permission: 'ads.view',
    success: {
      status: 200,
      description: 'Review words',
      data: Joi.array().items(term),
      paginated: true,
      example: page([termExample]),
    },
  },
  createTerm: {
    tag: ADMIN_ADS_REVIEW_TAG,
    summary: 'Add a review word',
    description: 'Lower-cased; checks use it within a minute. 409 when it exists.',
    auth: AUTH_ADMIN,
    permission: 'ads.configure',
    headers: IDEMPOTENCY_HEADER,
    requestExample: {
      kind: 'PROHIBITED_CLAIM',
      term: 'stops',
      suggestion: 'aids protection against',
    },
    success: { status: 201, description: 'Added', data: term, example: ok(termExample) },
    errors: [409, 422],
  },
  deleteTerm: {
    tag: ADMIN_ADS_REVIEW_TAG,
    summary: 'Remove a review word',
    description: 'Audited with the reason.',
    auth: AUTH_ADMIN,
    permission: 'ads.configure',
    headers: IDEMPOTENCY_HEADER,
    requestExample: { reason: 'Allowed on approved labels' },
    success: {
      status: 200,
      description: 'Removed',
      data: Joi.object(),
      example: ok({ deleted: true }),
    },
    errors: [404, 422],
  },
} satisfies Record<string, RouteDocs>;
