import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { ok } from '../../docs/shared.js';
import { FARMER_ADS_TAG } from '../serving/index.js';

export const TRACKING_DOCS = {
  events: {
    tag: FARMER_ADS_TAG,
    summary: 'Report ad views, taps and add-to-carts (farmer app)',
    description:
      'Up to 50 events per call, queued offline and sent later (up to 7 days; send them before checkout). IMPRESSION = the ad was at least 50 % visible for 1 s; CLICK = a tap; ADD_TO_CART = the advertised pack added from the ad’s destination. Each carries the `serveToken` of the served ad (only the user it was served to may send it) and a phone-made `eventId` (resends are ignored). Views above 3 per farm per ad per day are not counted. Rejected: BAD_TOKEN (forged or > 8 days), NOT_YOURS, TOO_OLD, IN_FUTURE.',
    auth: 'Bearer access token of a `CUSTOMER` user.',
    requestExample: {
      events: [
        {
          eventId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4de001',
          serveToken: 'eyJiIjoi….ads-serve-2026.k3Vt…',
          type: 'IMPRESSION',
          at: '2026-12-21T09:14:03.000Z',
        },
      ],
    },
    success: {
      status: 200,
      description: 'What was counted',
      data: Joi.object({
        accepted: Joi.number().integer(),
        duplicates: Joi.number().integer(),
        rejected: Joi.array().items(Joi.object({ eventId: Joi.string(), reason: Joi.string() })),
      }),
      example: ok({ accepted: 1, duplicates: 0, rejected: [] }),
    },
    errors: [403, 422, 429],
  },
} satisfies Record<string, RouteDocs>;
