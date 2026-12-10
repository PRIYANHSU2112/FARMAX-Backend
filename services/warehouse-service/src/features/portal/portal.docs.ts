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
        defaultWarehouseId: Joi.string().guid().allow(null),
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
