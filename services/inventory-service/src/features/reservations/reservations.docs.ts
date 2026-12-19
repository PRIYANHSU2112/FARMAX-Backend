import { metricValueSchema } from '@farmx/common/metrics';
import { countsSchema } from '@farmx/common/stats';
import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_ADMIN, IDS, ok } from '../../docs/shared.js';
import { RESERVATION_STATUSES } from './reservations.validation.js';

export const ADMIN_RESERVATIONS_TAG = 'Admin Reservations';
export const ADMIN_INVENTORY_METRICS_TAG = 'Admin Inventory Metrics';

const reservationSchema = Joi.object({
  id: Joi.string().guid(),
  orderRef: Joi.string().description('order-service order id'),
  status: Joi.string()
    .valid(...RESERVATION_STATUSES)
    .description(
      'ACTIVE (payment window) → COMMITTED (paid; no expiry) → ISSUED (dispatched); RELEASED, EXPIRED, REJECTED (late payment, stock gone)',
    ),
  pinCode: Joi.string(),
  expiresAt: Joi.date().iso().description('Only meaningful while ACTIVE'),
  paymentRef: Joi.string().allow(null),
  committedAt: Joi.date().iso().allow(null),
  recoveredFromExpiry: Joi.boolean(),
  expiredAt: Joi.date().iso().allow(null),
  rejectedAt: Joi.date().iso().allow(null),
  issuedAt: Joi.date().iso().allow(null),
  releasedAt: Joi.date().iso().allow(null),
  releaseReason: Joi.string().allow(null),
  releasedByUserId: Joi.string().guid().allow(null),
  version: Joi.number().integer(),
  createdAt: Joi.date().iso(),
  lines: Joi.array().items(
    Joi.object({
      warehouseId: Joi.string().guid(),
      variantId: Joi.string().guid(),
      qty: Joi.number().integer(),
      releasedQty: Joi.number().integer(),
      issuedQty: Joi.number().integer(),
      heldQty: Joi.number().integer().description('Units held now (0 unless ACTIVE / COMMITTED)'),
    }),
  ),
  plannedShipments: Joi.array()
    .items(
      Joi.object({
        warehouseId: Joi.string().guid(),
        temperatureGroup: Joi.string().valid('NORMAL', 'COLD'),
        roadKm: Joi.number().allow(null),
        deliveryDays: Joi.number().integer().allow(null),
        costPaise: Joi.number()
          .integer()
          .allow(null)
          .description("FarmX's delivery cost (staff only); null = no rates or lane"),
        lines: Joi.array().items(
          Joi.object({ variantId: Joi.string().guid(), qty: Joi.number().integer() }),
        ),
      }),
    )
    .description('D-80: one shipment per warehouse and temperature group, as planned at checkout'),
}).meta({ className: 'StockReservation' });

const example = {
  id: IDS.reservation,
  orderRef: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9f01',
  status: 'COMMITTED',
  pinCode: '534211',
  expiresAt: '2026-11-21T09:30:00.000Z',
  paymentRef: 'pay_0193a5f2',
  committedAt: '2026-11-21T09:04:12.000Z',
  recoveredFromExpiry: false,
  expiredAt: null,
  rejectedAt: null,
  issuedAt: null,
  releasedAt: null,
  releaseReason: null,
  releasedByUserId: null,
  version: 1,
  createdAt: '2026-11-21T09:00:00.000Z',
  lines: [
    {
      warehouseId: IDS.warehouse,
      variantId: IDS.variant,
      qty: 5,
      releasedQty: 0,
      issuedQty: 0,
      heldQty: 5,
    },
    {
      warehouseId: IDS.depot,
      variantId: IDS.variant,
      qty: 7,
      releasedQty: 0,
      issuedQty: 0,
      heldQty: 7,
    },
  ],
  plannedShipments: [
    {
      warehouseId: IDS.warehouse,
      temperatureGroup: 'NORMAL',
      roadKm: 25,
      deliveryDays: 2,
      costPaise: 15000,
      lines: [{ variantId: IDS.variant, qty: 5 }],
    },
    {
      warehouseId: IDS.depot,
      temperatureGroup: 'NORMAL',
      roadKm: 120,
      deliveryDays: 3,
      costPaise: 29900,
      lines: [{ variantId: IDS.variant, qty: 7 }],
    },
  ],
};

export const RESERVATION_DOCS = {
  matching: {
    tag: ADMIN_INVENTORY_METRICS_TAG,
    summary: 'Match rate (#12): cart lines one node fills without a split',
    description:
      'Reservations created between two India days (both inclusive, at most 92 apart), any status, each against the period of the same length just before. A reservation is one checkout; its primary node holds most of its lines (ties → the lower node id). `matchRate` = lines (variants) whose whole qty is reserved at the primary node ÷ reserved lines. Lines that could not be reserved at all are stock-outs, not here. Reads the lines as they are now, so a later reallocation counts. Cached 1 h.',
    auth: AUTH_ADMIN,
    permission: 'inventory.view',
    success: {
      status: 200,
      description: 'Metrics',
      data: Joi.object({
        from: Joi.string().example('2026-11-11'),
        to: Joi.string().example('2026-12-10'),
        previous: Joi.object({ from: Joi.string(), to: Joi.string() }),
        metrics: Joi.array().items(metricValueSchema),
        byNode: Joi.array().items(
          Joi.object({
            warehouseId: Joi.string().guid().example(IDS.warehouse),
            lines: Joi.number().integer(),
            matched: Joi.number().integer(),
            pct: Joi.number().allow(null).example(92.5),
          }),
        ),
        asOf: Joi.string().isoDate(),
      }).meta({ className: 'InventoryMatchingMetrics' }),
    },
    errors: [422],
  },
  stats: {
    tag: ADMIN_RESERVATIONS_TAG,
    summary: 'Reservation counts for a date range',
    description:
      'Reservations created between two India days (both inclusive, at most 92 days apart).',
    auth: AUTH_ADMIN,
    permission: 'inventory.view',
    success: {
      status: 200,
      description: 'Counts',
      data: Joi.object({
        from: Joi.string(),
        to: Joi.string(),
        total: Joi.number().integer(),
        byStatus: countsSchema('Reservations per status'),
      }),
    },
    errors: [422],
  },
  list: {
    tag: ADMIN_RESERVATIONS_TAG,
    summary: 'List reservations',
    description: 'Newest first. Filters: `status`, `orderRef`.',
    auth: AUTH_ADMIN,
    permission: 'inventory.view',
    success: {
      status: 200,
      description: 'A page of reservations',
      data: reservationSchema,
      paginated: true,
      example: { success: true, data: [example], meta: { nextCursor: null, limit: 20 } },
    },
    errors: [422],
  },
  get: {
    tag: ADMIN_RESERVATIONS_TAG,
    summary: 'Get a reservation',
    description: 'One variant may be split across warehouses (several lines, e.g. 5 + 7).',
    auth: AUTH_ADMIN,
    permission: 'inventory.view',
    success: {
      status: 200,
      description: 'Reservation',
      data: reservationSchema,
      example: ok(example),
    },
    errors: [404, 422],
  },
  release: {
    tag: ADMIN_RESERVATIONS_TAG,
    summary: 'Force-release a reservation',
    description:
      'For stuck orders and data repair: gives all held units back (ACTIVE / COMMITTED) or closes an EXPIRED one, and emits `inventory.reservation_released.v1`. Normally stock is released by order events (reject / cancel / fail). `reason` required; audited.',
    auth: AUTH_ADMIN,
    permission: 'inventory.adjust',
    rateLimit: '60 writes per user per minute',
    requestExample: { reason: 'Order cancelled by phone; event lost during an outage' },
    success: {
      status: 200,
      description: 'Released',
      data: reservationSchema,
      example: ok({ ...example, status: 'RELEASED', releasedAt: '2026-11-21T11:00:00.000Z' }),
    },
    errors: [404, 409, 422],
  },
} satisfies Record<string, RouteDocs>;
