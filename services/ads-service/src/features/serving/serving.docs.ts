import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { ok } from '../../docs/shared.js';

export const FARMER_ADS_TAG = 'Farmer Ads';

const servedAd = Joi.object({
  bookingId: Joi.string(),
  placementCode: Joi.string(),
  serveToken: Joi.string().description('Send back with every event of this ad (valid 8 days)'),
  sponsoredLabel: Joi.string().valid('Sponsored'),
  format: Joi.string().valid('IMAGE', 'VIDEO'),
  media: Joi.object({
    url: Joi.string(),
    width: Joi.number(),
    height: Joi.number(),
    durationSeconds: Joi.number().allow(null),
    poster: Joi.object({ url: Joi.string(), width: Joi.number(), height: Joi.number() }).allow(
      null,
    ),
  }),
  chip: Joi.object({
    productId: Joi.string(),
    name: Joi.string(),
    brandName: Joi.string(),
    imageUrl: Joi.string().allow(null),
    variant: Joi.object({
      id: Joi.string(),
      name: Joi.string(),
      mrp: Joi.string(),
      sellingPrice: Joi.string().allow(null),
    }).allow(null),
  }).allow(null),
  destination: Joi.object({
    type: Joi.string().allow(null),
    productId: Joi.string().allow(null),
    variantId: Joi.string().allow(null),
    brandId: Joi.string().allow(null),
    categoryId: Joi.string().allow(null),
  }),
}).meta({ className: 'ServedAd' });

export const servedExample = {
  bookingId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4db001',
  placementCode: 'P1_HOME_HERO',
  serveToken: 'eyJiIjoi….ads-serve-2026.k3Vt…',
  sponsoredLabel: 'Sponsored',
  format: 'IMAGE',
  media: {
    url: 'https://cdn.farmx.in/ads/creatives/hero-1080x540.webp',
    width: 1080,
    height: 540,
    durationSeconds: null,
    poster: null,
  },
  chip: {
    productId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4dp001',
    name: 'NDV LaSota Vaccine',
    brandName: 'Venky’s',
    imageUrl: null,
    variant: {
      id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4dv001',
      name: '1000 doses',
      mrp: '450.00',
      sellingPrice: '420.00',
    },
  },
  destination: {
    type: 'PRODUCT_PAGE',
    productId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4dp001',
    variantId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4dv001',
    brandId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4dbr01',
    categoryId: null,
  },
};

export const SERVING_DOCS = {
  serve: {
    tag: FARMER_ADS_TAG,
    summary: 'Ads for a placement (farmer app)',
    description:
      'Ads matched to the caller’s live farms: mandal in the audience, owner age band, production type, B2C only when the booking takes B2C (never Rx packs), personalised-offers consent on, the pack in stock at the farm’s depot (primary, else backup), at most 3 views per farm per ad per day. Draw the image, the fixed **Sponsored** label and the live chip (name, pack, today’s price) yourself. Never show ads on consult, prescription, COA or checkout screens. Report views (≥ 50 % visible ≥ 1 s), taps and add-to-carts with `POST /v1/ads/events`. Empty list when nothing matches.',
    auth: 'Bearer access token of a `CUSTOMER` user.',
    success: {
      status: 200,
      description: 'Ads (random order, up to `limit`)',
      data: Joi.array().items(servedAd),
      example: ok([servedExample]),
    },
    errors: [403, 422, 429, 503],
  },
} satisfies Record<string, RouteDocs>;
