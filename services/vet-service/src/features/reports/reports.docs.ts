import type { RouteDocs } from '@farmx/common/server';

import { AUTH_DOCTOR, AUTH_STAFF, adminTag, doctorTag } from '../../docs/shared.js';

export const REPORTS_AREA = 'Reports';
const tag = adminTag(REPORTS_AREA);

export const reportsDocs = {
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
