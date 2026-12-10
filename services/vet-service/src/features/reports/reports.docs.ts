import { metricValueSchema } from '@farmx/common/metrics';
import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_DOCTOR, AUTH_STAFF, adminTag, doctorTag } from '../../docs/shared.js';

export const REPORTS_AREA = 'Reports';
const tag = adminTag(REPORTS_AREA);

export const reportsDocs = {
  metrics: {
    tag,
    summary: 'Clinical metrics (#62 consult → prescription, prescription → cart)',
    description:
      'D-76. Between two India days (both inclusive, at most 92 apart). `consultToRx` = consultations booked in the range and COMPLETED that ended in a prescription (not draft or cancelled) ÷ those consultations. `rxToCart` = prescriptions issued in the range with any line bought or in checkout ÷ prescriptions issued. Aggregates only; needs prescriptions.view held globally.',
    auth: AUTH_STAFF,
    permission: 'prescriptions.view',
    errors: [422],
    success: {
      status: 200,
      description: 'Metrics',
      data: Joi.object({
        from: Joi.string().example('2026-11-11'),
        to: Joi.string().example('2026-12-10'),
        metrics: Joi.array().items(metricValueSchema),
        asOf: Joi.string().isoDate(),
      }).meta({ className: 'VetClinicalMetrics' }),
    },
  },
  vetPerformance: {
    tag,
    summary: 'Vet performance',
    description:
      'Per vet for IST days from..to (≤ 366): completed, no-shows (vet / farmer), cancellations, fees of completed consults, prescriptions issued, reviews + period rating, overall rating. Reply time is Future.',
    auth: AUTH_STAFF,
    permission: 'vets.view',
    errors: [422],
    success: { status: 200, description: 'Report' },
  },
  myStats: {
    tag: doctorTag(REPORTS_AREA),
    summary: 'My stats',
    description:
      'Own consults, no-shows, fees, prescriptions, reviews and ratings for IST days from..to (default: the last 30 days, at most 366). Reply time is Future.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [422],
    success: { status: 200, description: 'Stats' },
  },
  feeStatement: {
    tag,
    summary: 'Vet fee statement',
    description:
      'Completed consults × fixed fee of one vet (never linked to products). Read-only; payouts are Future.',
    auth: AUTH_STAFF,
    permission: 'vets.view',
    errors: [404, 422],
    success: { status: 200, description: 'Statement' },
  },
  antimicrobialUse: {
    tag,
    summary: 'Antimicrobial use',
    description:
      'Antimicrobial prescriptions issued in the period by molecule: Rx count, farms, prescribed quantity per unit (FR-RX-15).',
    auth: AUTH_STAFF,
    permission: 'vets.view',
    errors: [422],
    success: { status: 200, description: 'Report' },
  },
} satisfies Record<string, RouteDocs>;
