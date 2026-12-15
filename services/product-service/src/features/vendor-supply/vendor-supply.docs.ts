import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_ADMIN } from '../../docs/shared.js';

export const ADMIN_LISTING_TAG = 'Admin · Listing suspensions';

const suspension = Joi.object({
  id: Joi.string().guid(),
  variantId: Joi.string().guid(),
  reason: Joi.string().valid('LICENCE_UNCOVERED', 'STAFF'),
  sourceRef: Joi.string().description('LICENCE_UNCOVERED: category id · STAFF: reference'),
  note: Joi.string().allow(null),
  openedBy: Joi.string().guid().allow(null),
  openedAt: Joi.date().iso(),
  closedBy: Joi.string().guid().allow(null),
  closedAt: Joi.date().iso().allow(null),
}).meta({ className: 'ListingSuspension' });

const example = {
  id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9a01',
  variantId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9b01',
  reason: 'LICENCE_UNCOVERED',
  sourceRef: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9c01',
  note: 'No licensed supplier and no stock',
  openedBy: null,
  openedAt: '2026-12-15T00:05:00.000Z',
  closedBy: null,
  closedAt: null,
};

export const LISTING_DOCS = {
  list: {
    tag: ADMIN_LISTING_TAG,
    operationId: 'adminListListingSuspensions',
    summary: 'Listing suspensions (licence and staff)',
    description:
      'D-79. LICENCE_UNCOVERED rows open when no active supplier of the variant holds a valid licence for its category AND the variant has no sellable stock; they close by themselves when a licence covers it again or stock arrives. STAFF rows are opened and lifted by staff.',
    auth: AUTH_ADMIN,
    permission: 'catalogue.view',
    success: { status: 200, description: 'Newest first', data: Joi.array().items(suspension), paginated: true, example: { success: true, data: [example], meta: { nextCursor: null, limit: 50 } } },
  },
  suspend: {
    tag: ADMIN_LISTING_TAG,
    operationId: 'adminSuspendListing',
    summary: 'Suspend a listing (staff)',
    description: 'Opens a STAFF suspension: the variant shows as unavailable until a staff member lifts it. The licence rule never lifts it.',
    auth: AUTH_ADMIN,
    permission: 'catalogue.publish',
    requestExample: { variantId: example.variantId, ref: 'QA-2026-0412', note: 'Label claim under review' },
    success: { status: 201, description: 'The suspension', data: suspension, example: { success: true, data: { ...example, reason: 'STAFF', sourceRef: 'QA-2026-0412' } } },
    errors: [404, 409, 422],
  },
  lift: {
    tag: ADMIN_LISTING_TAG,
    operationId: 'adminLiftListingSuspension',
    summary: 'Lift a staff suspension',
    description: 'Closes a STAFF suspension (409 NOT_STAFF_SUSPENSION for licence rows). Idempotent.',
    auth: AUTH_ADMIN,
    permission: 'catalogue.publish',
    requestExample: { note: 'Label claim cleared' },
    success: { status: 200, description: 'The suspension', data: suspension, example: { success: true, data: { ...example, reason: 'STAFF', closedAt: '2026-12-16T05:00:00.000Z' } } },
    errors: [404, 409, 422],
  },
} satisfies Record<string, RouteDocs>;
