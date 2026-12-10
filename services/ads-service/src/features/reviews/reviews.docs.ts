import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import {
  ADMIN_ADS_REVIEW_TAG,
  AUTH_ADMIN,
  IDEMPOTENCY_HEADER,
  MONEY_IDEMPOTENCY_HEADER,
  ok,
} from '../../docs/shared.js';
import { bookingExample, bookingSchema } from '../bookings/index.js';

const counts = Joi.object({ waiting: Joi.number().integer(), overdue: Joi.number().integer() });
const queueItem = bookingSchema
  .keys({
    advertiserName: Joi.string().allow(null),
    overdue: Joi.boolean().description('Past its working-time SLA'),
  })
  .meta({ className: 'AdReviewQueueItem' });

const detailExample = {
  ...bookingExample,
  status: 'PENDING_VALIDATION',
  slotDays: [],
  timeline: [],
  payments: [],
  refunds: [],
  documents: [],
};

const decision = (
  summary: string,
  description: string,
  permission: string,
  requestExample: object,
  money = false,
): RouteDocs => ({
  tag: ADMIN_ADS_REVIEW_TAG,
  summary,
  description: `${description} Body \`expectedVersion\` = the booking \`version\` you reviewed (409 VERSION_CONFLICT when it moved). 409 NOT_AT_THIS_GATE when the booking is elsewhere; 403 SAME_PERSON when you decided an earlier gate of it.`,
  auth: AUTH_ADMIN,
  permission,
  headers: money ? MONEY_IDEMPOTENCY_HEADER : IDEMPOTENCY_HEADER,
  rateLimit: '60 writes per user per minute',
  requestExample,
  success: {
    status: 200,
    description: 'The booking after the decision (admin detail)',
    data: Joi.object().unknown(true),
    example: ok(detailExample),
  },
  errors: [403, 404, 409, 422],
});

export const REVIEW_DOCS = {
  queue: {
    tag: ADMIN_ADS_REVIEW_TAG,
    summary: 'Ad review queue of one gate',
    description:
      'AUTHORIZATION (Ad Ops: KYC, licences, capacity), VALIDATION (content, a different person), CLINICAL (Rx / disease claims, a third person). Oldest SLA first; bookings you decided at an earlier gate are left out. `meta.counts` = waiting / overdue per gate.',
    auth: AUTH_ADMIN,
    permission: 'ads.view',
    success: {
      status: 200,
      description: 'Bookings waiting',
      data: Joi.array().items(queueItem),
      paginated: true,
      meta: Joi.object({
        nextCursor: Joi.string().allow(null),
        limit: Joi.number(),
        counts: Joi.object({ AUTHORIZATION: counts, VALIDATION: counts, CLINICAL: counts }),
      }),
      example: ok([{ ...bookingExample, advertiserName: 'Godavari Biologicals', overdue: false }], {
        nextCursor: null,
        limit: 20,
        counts: {
          AUTHORIZATION: { waiting: 3, overdue: 0 },
          VALIDATION: { waiting: 2, overdue: 1 },
          CLINICAL: { waiting: 1, overdue: 0 },
        },
      }),
    },
  },
  view: {
    tag: ADMIN_ADS_REVIEW_TAG,
    summary: 'Review one booking',
    description:
      'Booking detail, the current gate, advertiser KYC / licences, gate 1 checks (`blocking` ones stop authorisation), the creative with its precheck results, the claim check (claim words with label-safe wording, disease terms; `labelClaim` null until catalogue labels exist), and `actions`: each decision with `allowed` and the reason when not (NOT_AT_THIS_GATE, NO_PERMISSION, SAME_PERSON, GATE_CHECKS_FAILED).',
    auth: AUTH_ADMIN,
    permission: 'ads.view',
    success: {
      status: 200,
      description: 'Review',
      data: Joi.object().unknown(true),
      example: ok({ booking: detailExample, gate: 'VALIDATION', checks: [], actions: [] }),
    },
    errors: [404],
  },
  authorize: decision(
    'Authorise (gate 1)',
    'KYC verified, advertiser active, licence not expired before the last day, seats sold. Moves to content validation with a 1-working-day SLA.',
    'ads.authorize',
    { expectedVersion: 4, note: 'KYC and drug licence checked' },
  ),
  reject: decision(
    'Reject (any gate)',
    'Codes (AU-01 … or CV-01 …) and a note required; needs the permission of the gate the booking is at. Seats freed, a credit note for what is left on the invoice, cash back to the card / UPI that paid (wallet cash for wallet payments), bonus back to the bonus bucket.',
    'ads.authorize / ads.validate / ads.clinical_review',
    { expectedVersion: 5, codes: ['AU-02'], note: 'Drug licence expired in November' },
    true,
  ),
  approveContent: decision(
    'Approve content (gate 2)',
    'Not the authoriser. Scheduled — or on to the Clinical Lead when the creative is Rx / names a disease.',
    'ads.validate',
    { expectedVersion: 5 },
  ),
  return: decision(
    'Return to the vendor (gate 2)',
    'CV codes and a note required; `suggestedText` offers label-safe wording. The vendor fixes the creative and resubmits.',
    'ads.validate',
    {
      expectedVersion: 5,
      codes: ['CV-07'],
      note: '"Stops IBD outbreaks" is beyond the approved label',
      suggestedText: 'Aids protection against IBD (Gumboro)',
    },
  ),
  sendToClinical: decision(
    'Send to the Clinical Lead (gate 2)',
    'A note required. For claims the prechecks did not flag.',
    'ads.validate',
    { expectedVersion: 5, note: 'Mentions mortality reduction' },
  ),
  clinicalApprove: decision(
    'Clinical approval',
    'Not the authoriser and not the content validator. Scheduled.',
    'ads.clinical_review',
    { expectedVersion: 6, note: 'Within the approved label' },
  ),
  clinicalReturn: decision(
    'Clinical return',
    'CV codes and a note required.',
    'ads.clinical_review',
    { expectedVersion: 6, codes: ['CV-07'], note: 'Dose claim beyond the label' },
  ),
} satisfies Record<string, RouteDocs>;
