import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { ADVERTISER_HEADER, AUTH_VENDOR, VENDOR_ADS_TAG, ok } from '../../docs/shared.js';

const base = {
  tag: VENDOR_ADS_TAG,
  auth: AUTH_VENDOR,
  headers: ADVERTISER_HEADER,
  permission: 'vendor_ads.view',
};

export const AUDIENCE_DOCS = {
  territories: {
    ...base,
    summary: 'Step 2: territories and their mandals',
    description:
      'Active territories with the mandals FarmX serves (`mandalKey` = `TTT:Mandal`, used in audiences).',
    success: {
      status: 200,
      description: 'Territories',
      data: Joi.array().items(Joi.object()),
      example: ok([
        {
          code: 'WGD',
          name: 'West Godavari',
          districtName: 'Eluru',
          mandals: [{ mandalKey: 'WGD:Pedavegi', name: 'Pedavegi' }],
        },
      ]),
    },
    errors: [503],
  },
  estimate: {
    ...base,
    summary: 'Step 2: audience estimate',
    description:
      'Live farms whose owner allows personalised offers. Places (territories, mandals, pins) add up; age bands and production types narrow. Any number under the privacy floor (25) is `null` ("fewer than 25"); such an audience is not bookable and `suggestions` list one-step widenings that reach the floor. `startingFare` = the lowest regular fare for this reach. With `productId`, `b2c` says if B2C buyers may see it (Rx or a pack not sold to B2C → not allowed).',
    requestExample: { territoryCodes: ['WGD'], productionTypes: ['BROILER'], includeB2c: false },
    success: {
      status: 200,
      description: 'Estimate',
      data: Joi.object({
        farms: Joi.number().integer().allow(null),
        minimum: Joi.number().integer(),
        fewerThanMinimum: Joi.boolean(),
        bookable: Joi.boolean(),
        optedOut: Joi.number().integer().allow(null),
        mandals: Joi.array().items(
          Joi.object({
            mandalKey: Joi.string(),
            name: Joi.string(),
            farms: Joi.number().allow(null),
          }),
        ),
        startingFare: Joi.object({ placementCode: Joi.string(), fare: Joi.string() }).allow(null),
        suggestions: Joi.array().items(Joi.object({ action: Joi.string(), farms: Joi.number() })),
        b2c: Joi.object({ allowed: Joi.boolean(), reason: Joi.string().allow(null) }),
      }).meta({ className: 'AdAudienceEstimate' }),
      example: ok({
        farms: 300,
        minimum: 25,
        fewerThanMinimum: false,
        bookable: true,
        optedOut: 41,
        mandals: [
          { mandalKey: 'WGD:Pedavegi', name: 'Pedavegi', farms: 180 },
          { mandalKey: 'WGD:Denduluru', name: 'Denduluru', farms: null },
        ],
        startingFare: { placementCode: 'P4_FEED_CARD', fare: '1167.00' },
        suggestions: [],
        b2c: { allowed: true, reason: null },
      }),
    },
    errors: [422, 503],
  },
  recent: {
    ...base,
    summary: 'Step 2: my recent audiences',
    description: 'The last five different audiences booked (to reuse).',
    success: {
      status: 200,
      description: 'Audiences',
      data: Joi.array().items(Joi.object()),
      example: ok([
        {
          bookingId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9b01',
          territoryCodes: ['WGD'],
          mandalKeys: [],
          pinCodes: [],
          ageBands: [],
          productionTypes: ['BROILER'],
          includeB2c: false,
          farms: 300,
          usedAt: '2026-12-07T06:00:00.000Z',
        },
      ]),
    },
  },
} satisfies Record<string, RouteDocs>;
