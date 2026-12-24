import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_STAFF, IDS, ok } from '../../docs/shared.js';

export const WMS_PORTAL_TAG = 'Warehouse Portal';

export const PORTAL_DOCS = {
  me: {
    tag: WMS_PORTAL_TAG,
    summary: 'Who am I (after login)',
    description:
      'Profile, the warehouses the user may open with their permissions at each (warehouse switcher, sidebar), the default warehouse and which modules have a backend. An empty `warehouses` list = show "No warehouse access yet". Any signed-in staff user.',
    auth: 'Bearer access token of an `INTERNAL` (staff) user with full scope (MFA done).',
    success: {
      status: 200,
      description: 'Portal context',
      data: Joi.object({
        user: Joi.object({
          id: Joi.string().guid(),
          fullName: Joi.string().allow(null),
          email: Joi.string().allow(null),
          initials: Joi.string().allow(null),
          roles: Joi.array().items(Joi.string()),
          employeeCode: Joi.string().allow(null).description('D-78 C53 (auth-service)'),
          jobTitle: Joi.string().allow(null).description('At the default warehouse'),
          shift: Joi.object({
            id: Joi.string().guid(),
            name: Joi.string(),
            startsAt: Joi.string(),
            endsAt: Joi.string(),
            onNow: Joi.boolean(),
          }).allow(null),
        }),
        canSeeAll: Joi.boolean().description('GLOBAL viewer: show "All warehouses"'),
        warehouses: Joi.array().items(
          Joi.object({
            id: Joi.string().guid(),
            code: Joi.string(),
            name: Joi.string(),
            type: Joi.string(),
            status: Joi.string(),
            city: Joi.string(),
            stateName: Joi.string().allow(null),
            permissions: Joi.array().items(Joi.string()),
          }),
        ),
        defaultWarehouseId: Joi.string()
          .guid()
          .allow(null)
          .description('The saved default (GET /v1/auth/me/preferences) while it is still visible, else the first live warehouse'),
        preferences: Joi.object({
          defaultWarehouseId: Joi.string().guid().allow(null),
          language: Joi.string(),
          timezone: Joi.string(),
          dateFormat: Joi.string(),
          version: Joi.number().integer(),
        })
          .allow(null)
          .description('D-78 C53: null when auth-service did not answer; save through PUT /v1/auth/me/preferences'),
        modules: Joi.object().pattern(Joi.string(), Joi.boolean()),
      }).meta({ className: 'WmsMe' }),
      example: ok({
        user: {
          id: IDS.manager,
          fullName: 'Aisha Khan',
          email: 'aisha@farmx.in',
          initials: 'AK',
          roles: ['warehouse_manager'],
        },
        canSeeAll: false,
        warehouses: [
          {
            id: IDS.warehouse,
            code: 'MW-ELR-01',
            name: 'Mother WH - Eluru',
            type: 'MOTHER',
            status: 'ACTIVE',
            city: 'Eluru',
            stateName: 'Andhra Pradesh',
            permissions: ['warehouse.configure', 'warehouse.view'],
          },
        ],
        defaultWarehouseId: IDS.warehouse,
        modules: { multiWarehouse: true, serviceAreas: true, storage: false },
      }),
    },
  },
  search: {
    tag: WMS_PORTAL_TAG,
    summary: 'Header search',
    description:
      'Warehouses by code, name or city; a 6-digit query also lists who serves that PIN. From 2 characters: bins by code and stock hits (SKU / product name, batch no, unit QR, receipt CN / RT, restock RST, transfer TR, GRN, PO; up to 5 each, needs inventory.view). From 3: gate (inbound INB, vehicle, gate pass, ASN vendor ref; gate.view), receiving RCV, orders / shipments (shipment no or order no; fulfilment.view), dispatch vehicles (reg no, 4+). An invoice number (e.g. FX/2627/0000123) is looked up in order-service with a 150 ms budget and skipped if it is slow. Only warehouses the caller may see.',
    auth: AUTH_STAFF,
    permission: 'warehouse.view',
    success: {
      status: 200,
      description: 'Results',
      data: Joi.array().items(
        Joi.object({
          type: Joi.string().valid(
            'warehouse',
            'pin',
            'bin',
            'sku',
            'batch',
            'unit',
            'receipt',
            'restock',
            'transfer',
            'gate_shipment',
            'gate_entry',
            'gate_pass',
            'grn',
            'po',
            'asn',
            'receiving',
            'order',
            'vehicle',
            'invoice',
          ),
          id: Joi.string(),
          title: Joi.string(),
          subtitle: Joi.string(),
          warehouseId: Joi.string().guid().allow(null),
        }).meta({ className: 'WmsSearchResult' }),
      ),
    },
    errors: [422],
  },
  scan: {
    tag: WMS_PORTAL_TAG,
    summary: 'Scan resolver',
    description:
      'Header scan button / handheld: resolves a unit or label QR, vendor barcode or GTIN, else an exact bin code or document number (CN, GRN, PO, RCV, RST, TR, INB, GE, gate pass, shipment, order, invoice) to `{kind, id, route}`. `route` is the panel API path (under /v1/wms) to open. 404 when nothing the caller may see matches.',
    auth: AUTH_STAFF,
    permission: 'warehouse.view',
    rateLimit: '600 per user per minute',
    success: {
      status: 200,
      description: 'What the code is',
      data: Joi.object({
        kind: Joi.string().example('receipt'),
        id: Joi.string(),
        route: Joi.string().example('/stock/receipts/0193a8f2-0000-7000-8000-000000000001'),
        warehouseId: Joi.string().guid().allow(null),
      }).meta({ className: 'WmsScanResult' }),
      example: {
        success: true,
        data: {
          kind: 'receipt',
          id: '0193a8f2-0000-7000-8000-000000000001',
          route: '/stock/receipts/0193a8f2-0000-7000-8000-000000000001',
          warehouseId: '0193a8f2-0000-7000-8000-000000000002',
        },
      },
    },
    errors: [404, 422, 429],
  },
} satisfies Record<string, RouteDocs>;

// ── D-78 N03 / N24 / N25 / N29 ──
const any = Joi.object().unknown(true);
const PAGE_META = Joi.object({ page: Joi.number().integer(), total: Joi.number().integer(), totalIsEstimate: Joi.boolean() });
const base = (summary: string, description: string) => ({
  tag: WMS_PORTAL_TAG,
  summary,
  description,
  auth: AUTH_STAFF,
  permission: 'warehouse.view',
});
export const SETUP_DOCS = {
  inbox: {
    ...base(
      'My approval requests',
      'D-78 N03. The caller\'s own requests across stock adjustments, receiving variances, debit notes, GRN approvals, refill requests, write-offs, transfer claims, label reprints, put-away overrides, weighbridge overrides and lost-goods cases, newest first. status PENDING | APPROVED | REJECTED (sent back counts as rejected) | CANCELLED. approverRole: ADMIN (approval matrix), QA_THEN_FINANCE, SUPERVISOR. Numbered pages up to 500 rows deep; total is exact.',
    ),
    success: { status: 200, description: 'Requests', paginated: true, data: Joi.array().items(any), meta: PAGE_META },
    errors: [422],
  } satisfies RouteDocs,
  integrations: {
    ...base(
      'Integration status',
      'D-78 N24. ERP, payment gateway, e-way API, e-invoice, cold-chain sensors, label printers, SMS, WhatsApp. state CONNECTED | DEGRADED | NOT_CONFIGURED | NOT_AVAILABLE (owned by another FarmX service, not visible here). Sensors: DEGRADED = no reading in the last hour.',
    ),
    success: { status: 200, description: 'Integrations', data: Joi.array().items(any) },
  } satisfies RouteDocs,
  audit: {
    ...base(
      'Warehouse audit log',
      'D-78 N25. Time, actor, event, entity, reference (the target id). from / to IST days (default 30, at most 92), entityType, actorId; page + total. Callers with every warehouse see all rows; others see rows by the current team of their warehouses (up to 20). actor.role is not resolved (null).',
    ),
    success: { status: 200, description: 'Audit rows', paginated: true, data: Joi.array().items(any), meta: PAGE_META },
    errors: [422],
  } satisfies RouteDocs,
  numbering: {
    ...base('Number series', 'D-78 N29. Read-only: key, label, prefix, example of the next number this month, resetsEvery (MONTH; pick waves DAY; delivery challans, stock-transfer invoices and vendor-return challans YEAR = financial year).'),
    success: { status: 200, description: 'Series', data: Joi.array().items(any) },
  } satisfies RouteDocs,
};
