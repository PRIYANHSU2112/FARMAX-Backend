import { countsSchema } from '@farmx/common/stats';
import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import {
  AUTH_DOCTOR,
  AUTH_FARMER,
  AUTH_STAFF,
  adminTag,
  doctorTag,
  farmerTag,
} from '../../docs/shared.js';

export const REVIEWS_AREA = 'Reviews';
const tag = farmerTag(REVIEWS_AREA);

/** One public review (Vet details preview, "See all"). */
export const ReviewSchema = Joi.object({
  reviewId: Joi.string().required(),
  name: Joi.string().required().description('"Ramesh K." (never the phone)'),
  avatarUrl: Joi.valid(null).required().description('Future'),
  rating: Joi.number().integer().min(1).max(5).required(),
  tags: Joi.array().items(Joi.string()).required(),
  text: Joi.string().allow(null).required(),
  createdAt: Joi.string().required(),
}).meta({ className: 'VetReview' });

export const reviewsDocs = {
  create: {
    tag,
    summary: 'Rate a consultation (Reviews)',
    description:
      'Once per COMPLETED consultation (409 `NOT_COMPLETED` / `ALREADY_REVIEWED`). Tags are REVIEW_TAG option codes (`GET /vet/options`). Updates the vet rating at once.',
    auth: AUTH_FARMER,
    errors: [404, 409, 422],
    success: { status: 201, description: 'Review' },
  },
  ofVet: {
    tag,
    summary: 'Reviews of a vet ("See all")',
    description: 'Public, not hidden; newest first.',
    auth: AUTH_FARMER,
    errors: [404],
    success: { status: 200, description: 'Page', paginated: true },
  },
  mine: {
    tag: doctorTag(REVIEWS_AREA),
    summary: 'My reviews',
    description: 'Every review that counts for my rating (private ones too).',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    success: { status: 200, description: 'Page', paginated: true },
  },
  adminList: {
    tag: adminTag(REVIEWS_AREA),
    summary: 'Reviews (moderation)',
    description: 'By vet and hidden flag.',
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    success: { status: 200, description: 'Page', paginated: true },
  },
  adminStats: {
    tag: adminTag(REVIEWS_AREA),
    summary: 'Review numbers for a date range',
    description:
      'Reviews written between two India days (both inclusive, at most 92 days apart). Hidden reviews are counted, but left out of the average and of the counts per rating. Same scope as the list.',
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    errors: [422],
    success: {
      status: 200,
      description: 'Counts',
      data: Joi.object({
        from: Joi.string(),
        to: Joi.string(),
        total: Joi.number().integer(),
        hidden: Joi.number().integer(),
        averageRating: Joi.string().allow(null).example('4.63'),
        byRating: countsSchema('Visible reviews per rating, 1–5'),
      }),
    },
  },
  hide: {
    tag: adminTag(REVIEWS_AREA),
    summary: 'Hide a review',
    description:
      'Out of every list and of the rating totals (once; 409 `ALREADY_HIDDEN`). Reason + audit.',
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    errors: [404, 409],
    success: { status: 200, description: 'Hidden' },
  },
  unhide: {
    tag: adminTag(REVIEWS_AREA),
    summary: 'Unhide a review',
    description: 'Back in the lists and the rating (once; 409 `NOT_HIDDEN`). Audited.',
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    errors: [404, 409],
    success: { status: 200, description: 'Visible' },
  },
} satisfies Record<string, RouteDocs>;
