import { ASSETS_AREA, assetsAdminModule, assetsModule } from '../features/assets/index.js';
import type { DocsOptions, ServiceModule } from '@farmx/common/server';

import type { WarehouseConfig } from '../config/index.js';
import { auditModule } from '../features/audit/index.js';
import { ADMIN_CALENDAR_TAG, calendarModule } from '../features/calendar/index.js';
import { ADMIN_DOCKS_TAG, docksModule } from '../features/docks/index.js';
import { ADMIN_ORDERS_TAG, ordersModule } from '../features/orders/index.js';
import { ADMIN_STATS_TAG, statsModule } from '../features/stats/index.js';
import { ADMIN_STORAGE_TAG, storageModule } from '../features/storage/index.js';
import { ADMIN_RULES_TAG, storageRulesModule } from '../features/storage-rules/index.js';
import {
  ADMIN_TEAM_TAG,
  TEAM_WORK_AREA,
  teamModule,
  teamWorkAdminModule,
  teamWorkModule,
} from '../features/team/index.js';
import {
  ACCOUNTING_AREA,
  accountingAdminModule,
  accountingInternalModule,
  accountingModule,
} from '../features/accounting/index.js';
import { WMS_PORTAL_TAG, portalModule, portalPanelModule } from '../features/portal/index.js';
import { ADMIN_SERVICE_AREAS_TAG, serviceAreasModule } from '../features/service-areas/index.js';
import {
  ADMIN_WAREHOUSES_TAG,
  warehousesInternalModule,
  warehousesModule,
} from '../features/warehouses/index.js';
import {
  CUTOVER_AREA,
  LIFECYCLE_AREA,
  OPS_AREA,
  STOCK_AREA,
  VENDORS_AREA,
  stockAdminModule,
  stockMetricsModule,
  stockInternalModule,
  stockModule,
} from '../features/stock/index.js';
import {
  RESTOCK_AREA,
  restockAdminModule,
  restockInternalModule,
  restockModule,
} from '../features/restock/index.js';
import {
  QUARANTINE_AREA,
  quarantineAdminModule,
  quarantineModule,
} from '../features/quarantine/index.js';
import {
  COLDCHAIN_AREA,
  IOT_TAG,
  coldchainAdminModule,
  coldchainModule,
  iotColdchainModule,
} from '../features/coldchain/index.js';
import { RETURNS_AREA, returnsAdminModule, returnsModule } from '../features/returns/index.js';
import {
  TRANSFERS_AREA,
  transfersAdminModule,
  transfersModule,
} from '../features/transfers/index.js';
import {
  CONSIGNMENT_AREA,
  consignmentAdminModule,
  consignmentInternalModule,
  consignmentModule,
} from '../features/consignment/index.js';
import {
  VALUATION_AREA,
  valuationAdminModule,
  valuationModule,
} from '../features/valuation/index.js';
import {
  EXCEPTIONS_AREA,
  FLOOR_AREA,
  FULFILMENT_AREA,
  CUSTOMER_TAG,
  DELIVERY_AREA,
  DRIVER_TAG,
  SPLIT_AREA,
  AMEND_AREA,
  METRICS_TAG,
  TRACK_TAG,
  customerShipmentsModule,
  driverLinkModule,
  fulfilmentAdminModule,
  fulfilmentMetricsModule,
  fulfilmentInternalModule,
  fulfilmentModule,
  trackModule,
} from '../features/fulfilment/index.js';
import {
  COMPLIANCE_AREA,
  complianceAdminModule,
  complianceModule,
} from '../features/compliance/index.js';
import {
  BULK_AREA,
  DISPATCH_AREA,
  FLEET_AREA,
  WIZARD_AREA,
  dispatchAdminModule,
  dispatchInternalModule,
  dispatchModule,
} from '../features/dispatch/index.js';
import { ROUTING_AREA, routingAdminModule, routingModule } from '../features/routing/index.js';
import { ATP_AREA, atpAdminModule, atpModule } from '../features/atp/index.js';
import {
  PAYMENTS_AREA,
  paymentsViewAdminModule,
  paymentsViewModule,
} from '../features/payments-view/index.js';
import {
  ADMIN_GATE_TAG,
  GATE_AREA,
  GATE_ENTRY_AREA,
  GATE_SECURITY_AREA,
  GATE_WEIGH_AREA,
  GATE_YARD_AREA,
  gateAdminModule,
  gateInternalModule,
  gateModule,
  gateSetupModule,
} from '../features/gate/index.js';
import { APPROVALS_AREA, approvalsModule } from '../features/approvals/index.js';
import {
  CLAIMS_AREA,
  RECEIVING_AREA,
  receivingAdminModule,
  receivingModule,
} from '../features/receiving/index.js';
import { LABELS_AREA, labelsAdminModule, labelsModule } from '../features/labels/index.js';
import {
  ADMIN_STRATEGY_TAG,
  MOVES_AREA,
  PUTAWAY_AREA,
  STORAGE_FLOOR_AREA,
  floorAdminModule,
  floorModule,
  floorSetupModule,
} from '../features/floor/index.js';
import { COUNTS_AREA, countsAdminModule, countsModule } from '../features/counts/index.js';
import {
  ALERTS_AREA,
  DASHBOARD_AREA,
  dashboardAdminModule,
  dashboardModule,
} from '../features/dashboard/index.js';
import {
  VENDOR_DAMAGE_AREA,
  VENDOR_STOCK_TAG,
  vendorDamageAdminModule,
  vendorDamageModule,
  vendorStockInternalModule,
  vendorStockModule,
} from '../features/vendorstock/index.js';
import { wmsTag } from '../docs/shared.js';

/**
 * warehouse-service (D-56): the warehouse portal backend. The gateway maps
 *   /v1/admin/warehouses/*  → /admin/warehouses/*   warehouse master, service areas, lookups
 *   /v1/admin/wms/*         → /admin/wms/*          portal shell (me, search) + D-57 admin panel (stock, fulfilment)
 *   /v1/wms/*               → /wms/*                D-57 warehouse panel (same handlers, scoped to the caller's warehouses)
 */
export const features: readonly ServiceModule[] = [
  auditModule,
  warehousesModule,
  warehousesInternalModule,
  serviceAreasModule,
  storageModule,
  docksModule,
  calendarModule,
  storageRulesModule,
  teamModule,
  ordersModule,
  statsModule,
  portalModule,
  portalPanelModule,
  stockModule,
  stockAdminModule,
  stockInternalModule,
  restockModule,
  restockAdminModule,
  restockInternalModule,
  transfersModule,
  transfersAdminModule,
  consignmentModule,
  consignmentAdminModule,
  consignmentInternalModule,
  valuationModule,
  valuationAdminModule,
  quarantineModule,
  quarantineAdminModule,
  coldchainModule,
  coldchainAdminModule,
  iotColdchainModule,
  returnsModule,
  returnsAdminModule,
  fulfilmentModule,
  fulfilmentAdminModule,
  fulfilmentMetricsModule,
  stockMetricsModule,
  complianceModule,
  complianceAdminModule,
  dispatchModule,
  dispatchAdminModule,
  dispatchInternalModule,
  assetsModule,
  assetsAdminModule,
  driverLinkModule,
  customerShipmentsModule,
  trackModule,
  fulfilmentInternalModule,
  routingModule,
  routingAdminModule,
  atpModule,
  atpAdminModule,
  paymentsViewModule,
  paymentsViewAdminModule,
  gateModule,
  gateAdminModule,
  gateSetupModule,
  gateInternalModule,
  approvalsModule,
  receivingModule,
  receivingAdminModule,
  labelsModule,
  labelsAdminModule,
  floorModule,
  floorAdminModule,
  floorSetupModule,
  countsModule,
  countsAdminModule,
  teamWorkModule,
  teamWorkAdminModule,
  accountingModule,
  accountingAdminModule,
  accountingInternalModule,
  dashboardModule,
  dashboardAdminModule,
  vendorStockModule,
  vendorDamageModule,
  vendorDamageAdminModule,
  vendorStockInternalModule,
];

/** Spec only (`/api-docs.json`); the gateway merges it into the single FarmX Swagger UI. */
export const createDocsOptions = (config: WarehouseConfig): DocsOptions => ({
  title: 'FarmX Warehouse Service API',
  version: config.SERVICE_VERSION,
  description:
    'Warehouse portal (D-56): the warehouse master (central warehouse + C&F depots), setup wizard and status lifecycle, service areas, storage (zones / racks / bins), team (invite-only), dock & yard, storage rules, calendar, stock / order numbers and the portal shell. Permissions may be GLOBAL or scoped to one warehouse.',
  tags: [
    { name: 'Health', description: 'Public liveness and readiness probes.' },
    {
      name: ADMIN_WAREHOUSES_TAG,
      description: 'All warehouses, add / edit, activation and status (W2.01–W2.03).',
    },
    {
      name: ADMIN_SERVICE_AREAS_TAG,
      description: 'Districts and PIN codes each warehouse serves, by priority (W2.04).',
    },
    { name: ADMIN_STORAGE_TAG, description: 'Zones, racks and bins with capacity (W2.05).' },
    {
      name: ADMIN_STRATEGY_TAG,
      description: 'D-74 W8 put-away strategy of a warehouse (02.98–02.102).',
    },
    {
      name: ADMIN_TEAM_TAG,
      description: 'Invite-only warehouse staff, work areas, documents (W2.06).',
    },
    {
      name: ADMIN_DOCKS_TAG,
      description: 'Dock doors and bookings, staging areas, yard slots (W2.07).',
    },
    {
      name: ADMIN_RULES_TAG,
      description:
        'Storage compatibility rules (W2.08), enforced by the D-74 bin validator (put-away, replenishment, bin transfer, stock moves).',
    },
    { name: ADMIN_CALENDAR_TAG, description: 'Working hours, shifts, holidays, cut-offs (W2.09).' },
    {
      name: ADMIN_GATE_TAG,
      description:
        'D-62 gate setup of a warehouse: weighbridge scales (calibration) and gate settings (tolerance, packaging allowance, required documents, slots, pass validity, retention).',
    },
    {
      name: METRICS_TAG,
      description:
        'D-76 admin metrics (farmX-matrix.pdf): fulfilment (K6, OTIF, fill rate, perfect order, cycle time), delivery cost and node health. Aggregates only.',
    },
    {
      name: ADMIN_STATS_TAG,
      description:
        'Stock, capacity (kg) and status board of one warehouse (W2.03 overview / stock tab).',
    },
    {
      name: ADMIN_ORDERS_TAG,
      description: 'Orders a warehouse must fulfil (W2.03 Active Orders tab).',
    },
    { name: WMS_PORTAL_TAG, description: 'Portal shell: who am I, warehouse switcher, search.' },
    {
      name: VENDOR_STOCK_TAG,
      description:
        'D-79 P7 vendor portal (gateway /v1/vendor/*): own consignments (donut, list, detail, receipt), inventory (summary, table, bin map with other vendors blank, bin, discrepancy, export), expiry tiers, six-month unsold, expired stock, damage incidents + return / destroy election.',
    },
    ...(['panel', 'admin'] as const).flatMap((aud) => [
      {
        name: wmsTag(aud, VENDOR_DAMAGE_AREA),
        description:
          'D-79 P7: vendor damage incidents (DMG-) from receiving variances / quality holds → vendor election (return / destroy) → disposition queue → execute against the finished return or write-off; SOR storage charges per node.',
      },
      {
        name: wmsTag(aud, RECEIVING_AREA),
        description:
          'D-74 W6: gate handover → challan → count (standard / blind) → CN per PO (custody) → inspection (QC-) → GRN per CN (accounting stock).',
      },
      {
        name: wmsTag(aud, CLAIMS_AREA),
        description:
          'D-74 W6: receiving variances (VAR-), debit notes (DN-) and rejected-stock disposals (DSP-); approvals are admin only, tiered by the matrix.',
      },
      {
        name: wmsTag(aud, LABELS_AREA),
        description:
          'D-74 W7: label queue per CN → hierarchy → label jobs (LBL-) → print jobs (PRJ-, PDF / ZPL) → scan verify → complete; vendor barcode maps; relabel.',
      },
      {
        name: wmsTag(aud, PUTAWAY_AREA),
        description:
          'D-74 W8: put-away tasks (PA-) from the GRN / label completion: scan items (unit claims) → suggested bin (compatibility + strategy) → allocate / override approval (OVR-) → verify bin → confirm; my tasks / my stats.',
      },
      {
        name: wmsTag(aud, MOVES_AREA),
        description:
          'D-74 W8: replenishment (RP-, min-max; auto-raised for PICK_FACE bins) and bin-to-bin transfers (BT-) of released stock.',
      },
      {
        name: wmsTag(aud, DASHBOARD_AREA),
        description:
          'D-74 W1: KPI row (physical vs accounting, value, orders, pending tasks), category movement, trend, velocity / ABC, actions, top movers, ops cards, today, SLA + breaches + targets. Read models only, 60 s cache + ETag.',
      },
      {
        name: wmsTag(aud, ALERTS_AREA),
        description:
          'D-74 W1 01.09: alerts raised / auto-resolved by the 5-minute sweep (stock, expiry, delays, exceptions, gate blocks, counts); acknowledge, tab counts, CSV.',
      },
      {
        name: wmsTag(aud, ACCOUNTING_AREA),
        description:
          'D-78 D5: supplier invoice per posted GRN (N46 capture, matched to GRN units and PO rates), ledger + detail (N44, N45), finance verify / approve & post / reject (N47–N49).',
      },
      {
        name: wmsTag(aud, TEAM_WORK_AREA),
        description:
          'D-78: team summary (N01), one task list across pick & pack, put-away, replenishment, bin transfer, counts and free-form tasks (N02), and free-form team tasks (D12: create, detail, update, cancel).',
      },
      {
        name: wmsTag(aud, COUNTS_AREA),
        description:
          'D-74 W13: cycle counts (CC-): create by bin / rack / zone / SKU / ABC → freeze (bins + positions locked, snapshot) → count (blind hides system qty) → variance → recount (RC-, another counter) → stock adjustment (matrix tier, admin) → COMPLETED; schedules.',
      },
      {
        name: wmsTag(aud, STORAGE_FLOOR_AREA),
        description:
          'D-74 W8: storage grid, bin details / history / capacity (computed from stock), capacity edit and bin exceptions.',
      },
    ]),
    {
      name: wmsTag('admin', APPROVALS_AREA),
      description:
        'D-74 approval matrix: admin-only approvals tiered by size (stock adjustments, receiving variances, debit notes, restock / PO, write-offs).',
    },
    {
      name: DRIVER_TAG,
      description:
        'Public 3PL driver trip link (§2a.8): trip stops, pings, deliver with the customer OTP, failed delivery.',
    },
    {
      name: CUSTOMER_TAG,
      description:
        'Customer app: own shipments, ETA / tracking, delivery OTP while out for delivery.',
    },
    {
      name: IOT_TAG,
      description:
        'D-77 W10.08 cold-room gateways post sensor readings with their device key (X-Device-Key); replays are skipped.',
    },
    {
      name: TRACK_TAG,
      description:
        'D-75 W11.13 public tracking link (SMS): status, ETA, re-delivery window, district; position only while out for delivery. The token is a bearer secret.',
    },
    ...(['panel', 'admin'] as const).flatMap((aud) => [
      {
        name: wmsTag(aud, STOCK_AREA),
        description: `${aud === 'admin' ? 'Admin panel (GLOBAL)' : 'Warehouse panel (scoped)'}: batch-level stock (W4), receipts (CN), unit QR, COA, quality, moves, adjustments, thresholds (D-57a).`,
      },
      {
        name: wmsTag(aud, FULFILMENT_AREA),
        description:
          'Order fulfilment (D-57b): dashboard (W3.01), new orders + order details (W3.02 / W3.03), warehouse allocation + reallocation saga (W3.04), hold (W3.15), shelf-life rules, settings, reserved stock (W4.05).',
      },
      {
        name: wmsTag(aud, FLOOR_AREA),
        description:
          'Warehouse floor: FEFO allocation (W3.05), pick-pack tasks + checklist + pick batches (W3.06), pick → pack → QC → stage and processing lists (W3.07).',
      },
      {
        name: wmsTag(aud, EXCEPTIONS_AREA),
        description:
          'Order exceptions (W3.11): KPIs, priority list, resolve actions, mass re-route / hold, SOP card, export.',
      },
      {
        name: wmsTag(aud, COMPLIANCE_AREA),
        description:
          'Compliance gate (W3.16): regulated orders wait for verified documents (vet Rx, licence, permit, declaration); reviewer decisions, waiver with step-up TOTP, escalation and auto-reject.',
      },
      {
        name: wmsTag(aud, DELIVERY_AREA),
        description:
          'Out for delivery (OTP in the customer app only), deliver with OTP + POD, override, failed / return, fulfil, prepaid settlement "Settle now" (W3.09 / W3.10), POD archive / CSV exports, 3PL driver links.',
      },
      {
        name: wmsTag(aud, AMEND_AREA),
        description:
          'Order hold & edit (W3.15): amendment quote + save (delivery via order-service, quantity decreases = cancel + refund; increases need a balance payment, not on prepaid yet), shipment manifest. Hold APIs are under Fulfilment.',
      },
      {
        name: wmsTag(aud, SPLIT_AREA),
        description:
          'Split, partial & backorder (W3.14): shortage context, strategy proposals, preview with SOP checks + customer notice, execute (reallocation per leg), re-route, partial fulfilment, backorder queue, dispatch slots, corridors map.',
      },
      {
        name: wmsTag(aud, PAYMENTS_AREA),
        description:
          'Payment view (W3.18, prepaid only): KPI cards, payment ledger with tabs + export, customer panel, reconciliation SLA from payment-service. Credit / COD widgets answer modules.credit = false.',
      },
      {
        name: wmsTag(aud, ATP_AREA),
        description: `${aud === 'admin' ? 'Admin panel (GLOBAL): reads + settings' : 'Warehouse panel (scoped)'}: available-to-promise (W3.13): KPIs, categories, ATP table + export, formula / health bands / buffer floor / cart-hold lease, Sync Now, node distribution + transfer pipeline, storefront sync.`,
      },
      {
        name: wmsTag(aud, ROUTING_AREA),
        description: `${aud === 'admin' ? 'Admin panel (GLOBAL): rule / fallback / throttle writes + reads' : 'Warehouse panel: reads + simulation'}: order routing rules engine (W3.12): rules by priority, condition builder, simulation + test matrix, fallback policy, history, audit, node load and throttles.`,
      },
      {
        name: wmsTag(aud, DISPATCH_AREA),
        description:
          'Route master, carriers, vehicles, drivers, trips (many shipments ↔ many trips), loading, manual weighbridge, gate-out (issue), tracking pings, dispatched orders (W3.08).',
      },
      {
        name: wmsTag(aud, ASSETS_AREA),
        description:
          'Cold-chain assets (D-67): shippers, temperature loggers (calibration), coolant; packing assigns them, the pickup custody issues them, returns and cleaning count reuses.',
      },
      {
        name: wmsTag(aud, BULK_AREA),
        description:
          'Bulk & direct-to-farm (W3.19): consignments ≥ bulkMinKg, trucks, heavy bays, corridors, manifest export.',
      },
      {
        name: wmsTag(aud, WIZARD_AREA),
        description:
          'D-75 dispatch (07 + W11): board + KPIs, readiness, fit check, checklist, staff scan-out + driver signature, gate link, re-delivery legs, courier consignments (AWB, handover).',
      },
      {
        name: wmsTag(aud, FLEET_AREA),
        description:
          'D-75 fleet (W18): fleet dashboard + board, load plan, stop order + ETA, trip closure, running cost (paise, void only), vehicle maintenance (SRV-, due reminder + alert).',
      },
      {
        name: wmsTag(aud, RESTOCK_AREA),
        description:
          'Monthly restock requests (procurement / warehouse transfer) with maker-checker approval (admin panel), transfer dispatch (FEFO) and receipt (W4.07 / W4.08).',
      },
      {
        name: wmsTag(aud, TRANSFERS_AREA),
        description:
          'D-77 W12 / W21.08: transfer KPIs, scan-out / scan-in, challan or stock-transfer invoice + e-way number, cancel, completion, variance claims (TCL-, approval moves stock), lane rules and the replenishment engine.',
      },
      {
        name: wmsTag(aud, CONSIGNMENT_AREA),
        description:
          'D-77 W19.01–.03 / .06: ownership rule versions per vendor × SKU (model, title trigger, SOR return window; maker → GLOBAL vendors.approve checker), title events (TRANSFER / REVERSAL / LOSS → vendor-service), timeline, attestations and SOR returns due (daily job: alert 30 days before, hold + return to vendor at the window).',
      },
      {
        name: wmsTag(aud, VALUATION_AREA),
        description:
          'D-77 W21.09: monthly valuation of FarmX-owned stock — periodic WAC and FIFO side by side from PO prices plus landed charges; review and lock by finance (settlements.approve). The one cost used by write-offs, transfer documents and K5.',
      },
      {
        name: wmsTag(aud, QUARANTINE_AREA),
        description:
          'D-77 W14: quality holds (QH-), investigations (QI-, shared with cold chain), non-overlapping near-expiry buckets, write-offs (WO-: QA then Finance, who pays per line) and returns to vendor (RTV- with a debit note). Release from quarantine is Super Admin only.',
      },
      {
        name: wmsTag(aud, COLDCHAIN_AREA),
        description:
          'D-77 W10: cold rooms (live temperature, charts, MKT reports), sensors and gateways with device keys, excursions (EXC-: warning → critical → stock hold, investigation shared with W14), alarm and stability policies (maker ≠ activator), qualifications and calibrations, cold packing spec, coolant conditioning.',
      },
      {
        name: wmsTag(aud, RETURNS_AREA),
        description:
          'D-77 W17: customer returns (approved in order-service) and RTOs (failed deliveries returned): reverse pickup, receiving into RETURNED with an RT receipt (batch checked against the shipment), grading, disposition (restock or a W14 quality hold). Every change is reported to order-service.',
      },
      {
        name: wmsTag(aud, LIFECYCLE_AREA),
        description:
          'One shared stock status and its allowed transitions (W4.11); changes are proposed and approved by another person.',
      },
      {
        name: wmsTag(aud, VENDORS_AREA),
        description:
          'Vendor master (supplier of each SKU, ownership model SOR / FarmX / JIT, unit QR). Writes: admin panel.',
      },
      {
        name: wmsTag(aud, OPS_AREA),
        description:
          'Maintenance banner; admin: background jobs (heartbeats, dead letters), reconcile reports.',
      },
      {
        name: wmsTag(aud, GATE_AREA),
        description:
          'D-62 W5.01–W5.04: gate dashboard (KPI cards, donut, activity, table + tab badges; ETag / 304), lookups, open POs (approved procurement requests), inbound shipment wizard (preview, create, edit, cancel) and its documents.',
      },
      {
        name: wmsTag(aud, GATE_ENTRY_AREA),
        description:
          'D-62 W5.05–W5.08: gate entry (plate match, bay, optional gross), document verification, approve → inward pass, block / unblock, turn-away, receiving handover, unloading (CN link or manual + reason), timeline, signed-QR passes (scan, reissue, PDF).',
      },
      {
        name: wmsTag(aud, GATE_WEIGH_AREA),
        description:
          'D-62 W5.09 / W5.10: manual weighbridge (gross, tare, exit check), reconciliation against the expected load with tolerance, holds (accept / reweigh / debit note), manual overrides with maker-checker review, outward pass and exit, weighment slip.',
      },
      {
        name: wmsTag(aud, GATE_YARD_AREA),
        description:
          'D-62 W5.11 / W5.12: dock appointments (slot grid, booked list, bays, book / reschedule / confirm / cancel) and vendor ASNs (match to PO with the PO locked, partial convert into one shipment per truck).',
      },
      {
        name: wmsTag(aud, GATE_SECURITY_AREA),
        description:
          'D-62 W5.13: visitor and contractor register, outward material passes (maker-checker), security checks and holds.',
      },
      ...(aud === 'admin'
        ? [
            {
              name: wmsTag(aud, CUTOVER_AREA),
              description:
                'Inventory → warehouse stock cutover: freeze (≤ 2 h), run (import / replay + verify), abort, rollback (≤ 72 h).',
            },
          ]
        : []),
    ]),
  ],
});
