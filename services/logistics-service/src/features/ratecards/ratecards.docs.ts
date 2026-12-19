import type { RouteDocs } from '@farmx/common/server';

import { AUTH_GLOBAL, IDS, tagOf } from '../../docs/shared.js';

export const RATE_CARDS_AREA = 'Rate cards';
const TAG = tagOf('admin', RATE_CARDS_AREA);
const KEY = '`logistics.fare_rate_manage` (GLOBAL)';

const card = {
  rateCardId: IDS.checklist,
  name: 'Tanuku reefer partners 2027',
  warehouseId: IDS.warehouse,
  refrigerated: true,
  driverType: 'PARTNER',
  basePerTripPaise: 25_000,
  perKmPaise: 1_400,
  perStopPaise: 3_000,
  perFailedStopPaise: 1_500,
  perTransferDropPaise: 5_000,
  assetLossPaise: 150_000,
  waitingFreeMin: 20,
  waitingPerHourPaise: 12_000,
  effectiveFrom: '2027-01-01',
  effectiveUntil: null,
  status: 'ACTIVE',
  version: 0,
  createdBy: IDS.staff,
  createdAt: '2026-12-03T10:00:00.000Z',
};

export const rateCardsDocs: Record<'list' | 'detail' | 'create' | 'update', RouteDocs> = {
  list: {
    tag: TAG,
    summary: 'List rate cards',
    description: `Driver rate cards, newest first; \`on\` = cards in force on that date. ${KEY}.`,
    auth: AUTH_GLOBAL,
    rateLimit: 'none',
    success: { status: 200, description: 'Page', example: { success: true, data: [card] } },
    errors: [403],
  },
  detail: {
    tag: TAG,
    summary: 'Rate card detail',
    description: KEY,
    auth: AUTH_GLOBAL,
    rateLimit: 'none',
    success: { status: 200, description: 'Card', example: { success: true, data: card } },
    errors: [403, 404],
  },
  create: {
    tag: TAG,
    summary: 'Add a rate card',
    description:
      'Integer paise. Scope = warehouse (null = global) × refrigerated vehicles only × driver type (null = all). Each trip is priced with the most specific card in force on its departure date (warehouse > refrigerated > driver type); none → the statement goes ON_HOLD `NO_RATE_CARD`. Two ACTIVE cards of one scope may not overlap in time (409 `RATE_CARD_OVERLAP`). Deadhead km is never paid: paid km = trip GPS km. Waiting (D-80): minutes at a stop (arrived → delivered / failed) over `waitingFreeMin` (default 20) are paid at `waitingPerHourPaise` (default 0 = not paid). Audited.',
    auth: AUTH_GLOBAL,
    rateLimit: '60 writes per user per minute',
    requestExample: {
      name: card.name,
      warehouseId: IDS.warehouse,
      refrigerated: true,
      driverType: 'PARTNER',
      basePerTripPaise: 25_000,
      perKmPaise: 1_400,
      perStopPaise: 3_000,
      perFailedStopPaise: 1_500,
      perTransferDropPaise: 5_000,
      assetLossPaise: 150_000,
      waitingFreeMin: 20,
      waitingPerHourPaise: 12_000,
      effectiveFrom: '2027-01-01',
    },
    success: { status: 201, description: 'Created', example: { success: true, data: card } },
    errors: [403, 409, 422],
  },
  update: {
    tag: TAG,
    summary: 'Rename, end or retire a rate card',
    description:
      'Rates never change in place (settled statements must match their card): end it with `effectiveUntil` or retire it, then add a new card. Guarded by `expectedVersion`. Audited.',
    auth: AUTH_GLOBAL,
    rateLimit: '60 writes per user per minute',
    requestExample: { effectiveUntil: '2027-04-01', expectedVersion: 0 },
    success: { status: 200, description: 'Updated', example: { success: true, data: card } },
    errors: [403, 404, 409, 422],
  },
};
