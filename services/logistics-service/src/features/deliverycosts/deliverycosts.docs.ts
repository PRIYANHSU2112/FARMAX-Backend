import type { RouteDocs } from '@farmx/common/server';

import { AUTH_GLOBAL, IDS, tagOf } from '../../docs/shared.js';

export const DELIVERY_COSTS_AREA = 'Delivery margin';
const TAG = tagOf('admin', DELIVERY_COSTS_AREA);

const amounts = {
  orders: 412,
  deliveries: 455,
  trips: 31,
  fullFeePaise: 8_240_000,
  discountPaise: 2_470_000,
  collectedPaise: 5_770_000,
  tripCostPaise: 7_105_000,
  splitCostPaise: 640_000,
  marginPaise: -1_335_000,
  tripsWithoutCost: 1,
};
const suggestion = {
  suggestionId: IDS.checklist,
  month: '2026-11',
  warehouseId: IDS.warehouse,
  warehouseName: 'Tanuku central',
  vehicleTypeId: IDS.vehicle,
  vehicleName: 'Small truck (Tata Ace)',
  trips: 24,
  stops: 384,
  routeKm: 80,
  drops: 16,
  costPerDropPaise: 16_375,
  avgFeePaise: 15_100,
  currentRouteShareBp: 2_500,
  suggestedRouteShareBp: 2_000,
  currentBasePaise: 6_000,
  suggestedBasePaise: 9_100,
  suggestedMinDrops: 18,
  status: 'OPEN',
  decidedBy: null as string | null,
  decidedAt: null as string | null,
  decisionReason: null as string | null,
  createdAt: '2026-12-03T21:00:00.000Z',
};
const decided = (status: string, decisionReason: string) => ({
  success: true,
  data: {
    ...suggestion,
    warehouseName: null,
    vehicleName: null,
    status,
    decidedBy: IDS.staff,
    decidedAt: '2026-12-04T06:00:00.000Z',
    decisionReason,
  },
});

export const deliveryCostsDocs: Record<'margin' | 'suggestions' | 'apply' | 'dismiss', RouteDocs> =
  {
    margin: {
      tag: TAG,
      summary: 'Delivery fee against real trip cost',
      description:
        "Trips completed in the range (India days, at most 92 days apart), in paise before GST. `fullFee` = fee before discounts, `collected` = what buyers pay, `discount` = the difference. An order's fee is counted once, on its first delivery; `splitCost` = cost of the further deliveries of the same order (split shipments, second attempts), already inside `tripCost`. `margin` = collected − tripCost.\n\n**Trip cost** = route km (GPS, else twice the farthest stop) × the vehicle type's cost per km + driver, helper and tolls of the day, shared by the vehicle's trips that day. A settled driver statement replaces the driver part, or everything for a partner's own vehicle; tolls entered on the trip replace the tolls part; a courier parcel costs its courier rate. `tripsWithoutCost` = trips left out of `tripCost` (the vehicle has no delivery vehicle type, the type has no running cost, or no distance is known).\n\nFilled every night at 02:30 and cached for an hour; `costedUntil` = the newest trip in it. At most 500 groups, worst margin first (`month`: oldest first). `delivery_margin.view` (GLOBAL).",
      auth: AUTH_GLOBAL,
      rateLimit: 'none',
      success: {
        status: 200,
        description: 'OK',
        example: {
          success: true,
          data: {
            from: '2026-11-01',
            to: '2026-11-30',
            groupBy: 'month',
            costedUntil: '2026-11-30T14:12:00.000Z',
            totals: amounts,
            groups: [{ key: '2026-11', label: null, ...amounts }],
          },
        },
      },
      errors: [403, 422],
    },
    suggestions: {
      tag: TAG,
      summary: 'List monthly rate suggestions',
      description:
        "From the 3rd of each month, one suggestion per warehouse × vehicle type with at least 5 trips last month: route km and drops per vehicle day, route share = route km ÷ Σ each buyer's distance, and the base price at which the average fee covers the average cost of a drop. `suggestedMinDrops` = drops that cover the vehicle's day cost at the average fee (set it on the vehicle type yourself). `delivery_rates.view` (GLOBAL).",
      auth: AUTH_GLOBAL,
      rateLimit: 'none',
      success: {
        status: 200,
        description: 'Page',
        example: { success: true, data: [suggestion], meta: { nextCursor: null, limit: 50 } },
      },
      errors: [403],
    },
    apply: {
      tag: TAG,
      summary: 'Put a suggestion into the draft rates',
      description:
        "Writes route km, drops, route share and base price into the warehouse's own draft cost row and NORMAL rate card (copied from the all-warehouse row when it has none). Buyers see nothing until a publish request is approved by a second admin. `basePaise` = your own price. 409 `ALREADY_DECIDED`, 409 `VERSION_CONFLICT` when the draft changed meanwhile, 422 `NO_DRAFT_RATE`. `delivery_rates.manage` (GLOBAL). Audited.",
      auth: AUTH_GLOBAL,
      rateLimit: '60 writes per user per minute',
      requestExample: { reason: 'Matches what we saw on the route' },
      success: {
        status: 200,
        description: 'Applied',
        example: decided('APPLIED', 'Matches what we saw on the route'),
      },
      errors: [403, 404, 409, 422],
    },
    dismiss: {
      tag: TAG,
      summary: 'Dismiss a suggestion',
      description:
        'Nothing changes in the rates. 409 `ALREADY_DECIDED`. `delivery_rates.manage` (GLOBAL). Audited.',
      auth: AUTH_GLOBAL,
      rateLimit: '60 writes per user per minute',
      requestExample: { reason: 'Festival month, routes were not normal' },
      success: {
        status: 200,
        description: 'Dismissed',
        example: decided('DISMISSED', 'Festival month, routes were not normal'),
      },
      errors: [403, 404, 409, 422],
    },
  };
