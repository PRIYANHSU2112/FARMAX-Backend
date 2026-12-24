import type { DocsOptions, ServiceModule } from '@farmx/common/server';

import type { LogisticsConfig } from '../config/index.js';
import { DRIVER_TAG, tagOf } from '../docs/shared.js';
import { accountingInternalModule } from '../features/accounting/index.js';
import { AUDIT_AREA, auditModule } from '../features/audit/index.js';
import { CHECKLISTS_AREA, checklistsModule } from '../features/checklists/index.js';
import { BANK_AREA, bankAdminModule, driverBankModule } from '../features/bank/index.js';
import { METRICS_TAG, metricsModule } from '../features/metrics/index.js';
import { CLOSING_AREA, closingModule } from '../features/closing/index.js';
import {
  CUSTODY_AREA,
  DROP_AREA,
  custodyAdminModule,
  custodyModule,
  driverCustodyModule,
} from '../features/custody/index.js';
import { DELIVERIES_AREA, deliveriesModule } from '../features/deliveries/index.js';
import { DELIVERY_COSTS_AREA, deliveryCostsModule } from '../features/deliverycosts/index.js';
import { DELIVERY_RATES_AREA, deliveryRatesModule } from '../features/deliveryrates/index.js';
import {
  DOCUMENTS_AREA,
  documentsAdminModule,
  documentsModule,
  driverDocumentsModule,
} from '../features/documents/index.js';
import {
  DRIVERS_AREA,
  PROFILE_AREA,
  driverAppModule,
  driversAdminModule,
  driversModule,
} from '../features/drivers/index.js';
import {
  EXCEPTIONS_AREA,
  exceptionsAdminModule,
  exceptionsModule,
} from '../features/exceptions/index.js';
import { HOME_AREA, homeModule } from '../features/home/index.js';
import { PROJECTIONS_AREA, projectionsModule } from '../features/projections/index.js';
import { RATE_CARDS_AREA, rateCardsModule } from '../features/ratecards/index.js';
import { readingsModule } from '../features/readings/index.js';
import { SETTINGS_AREA, settingsModule } from '../features/settings/index.js';
import {
  SHIFTS_AREA,
  driverShiftsModule,
  shiftsAdminModule,
  shiftsModule,
} from '../features/shifts/index.js';
import {
  STATEMENTS_AREA,
  WALLET_AREA,
  statementsAdminModule,
  statementsModule,
  walletModule,
} from '../features/statements/index.js';
import { TRIPS_AREA, tripsModule } from '../features/trips/index.js';
import {
  VISITS_AREA,
  driverVisitsModule,
  visitsAdminModule,
  visitsModule,
} from '../features/visits/index.js';

/**
 * logistics-service (D-67, driver app). The gateway maps
 *   /v1/driver-app/*         → /driver-app/*         driver app (own data only)
 *   /v1/logistics/*          → /logistics/*          warehouse panel (scoped to the caller's warehouses)
 *   /v1/admin/logistics/*    → /admin/logistics/*    admin panel (GLOBAL grants), same handlers
 * `/internal/logistics/*` is for other services only (service token, never in the gateway).
 */
export const features: readonly ServiceModule[] = [
  auditModule,
  settingsModule,
  checklistsModule,
  driverAppModule,
  driversModule,
  driversAdminModule,
  driverDocumentsModule,
  documentsModule,
  documentsAdminModule,
  tripsModule,
  driverShiftsModule,
  shiftsModule,
  shiftsAdminModule,
  deliveriesModule,
  homeModule,
  readingsModule,
  exceptionsModule,
  exceptionsAdminModule,
  driverCustodyModule,
  custodyModule,
  custodyAdminModule,
  driverVisitsModule,
  visitsModule,
  visitsAdminModule,
  closingModule,
  rateCardsModule,
  driverBankModule,
  bankAdminModule,
  walletModule,
  statementsModule,
  statementsAdminModule,
  projectionsModule,
  metricsModule,
  deliveryRatesModule,
  deliveryCostsModule,
  accountingInternalModule,
];

const DRIVER_AREAS: [string, string][] = [
  [HOME_AREA, 'Home screen and help contacts.'],
  [PROFILE_AREA, 'My profile, photo, location consent.'],
  [DOCUMENTS_AREA, 'My Documents (driver + default vehicle), upload.'],
  [SHIFTS_AREA, 'Start Shift sheet, start, running shift, GPS pings.'],
  [TRIPS_AREA, 'My trips, accept / decline, Back at depot, route and navigation.'],
  [DELIVERIES_AREA, 'My deliveries and the Scan tab.'],
  [CUSTODY_AREA, 'Pickup stepper: scan, condition, logger readings, issues, submit.'],
  [
    DROP_AREA,
    'Transfer trucks: the same steps at each destination node (destination supervisor confirms).',
  ],
  [
    VISITS_AREA,
    'At the farm: stop detail, code, seals, photos, lines, cold check, confirm, cannot deliver.',
  ],
  [CLOSING_AREA, 'End Shift sheet, shipper / logger returns, end the shift.'],
  [WALLET_AREA, 'Balances, earnings chart, daily statements with the payout breakdown.'],
  [
    BANK_AREA,
    'Payout bank account / UPI (penny drop, change with cooling + approval), IFSC lookup.',
  ],
];

const PANEL_AREAS: [string, string][] = [
  [DOCUMENTS_AREA, 'Driver and vehicle documents: review queue (four-eyes), staff upload.'],
  [DRIVERS_AREA, 'Driver and vehicle compliance: app login, consent, eligibility for trips.'],
  [SHIFTS_AREA, 'Driver shifts: checklist answers, odometer photos, last position.'],
  [CUSTODY_AREA, 'Supervisor queue: confirm or send back pickups, resolve reported issues.'],
  [VISITS_AREA, 'Stops needing LOG, delivery evidence, override-deliver, live board.'],
  [
    EXCEPTIONS_AREA,
    'Control-tower exceptions: custody issues, temperature excursions, readiness, long shifts.',
  ],
  [STATEMENTS_AREA, 'Daily driver earning statements (admin: approve, hold, adjust, TDS report).'],
];

/** Spec only (`/api-docs.json`); the gateway merges it into the single FarmX Swagger UI. */
export const createDocsOptions = (config: LogisticsConfig): DocsOptions => ({
  title: 'FarmX Logistics Service API',
  version: config.SERVICE_VERSION,
  description:
    'Driver app and logistics management (D-67): driver profiles and consent, compliance documents with four-eyes review and expiry, eligibility that gates warehouse trips, shifts with the vehicle checklist, trips (accept / decline, route, Back at depot), GPS pings, deliveries, scan and home. Custody, cold chain, delivery handover, end of shift, rate cards, daily statements with TDS, RazorpayX payouts, wallet and bank details.',
  tags: [
    { name: 'Health', description: 'Public liveness and readiness probes.' },
    {
      name: METRICS_TAG,
      description:
        'D-76 admin metrics (farmX-matrix.pdf): cold chain and driver pay. Aggregates only.',
    },
    ...DRIVER_AREAS.map(([area, description]) => ({
      name: DRIVER_TAG(area),
      description: `Driver app: ${description}`,
    })),
    ...(['panel', 'admin'] as const).flatMap((aud) =>
      PANEL_AREAS.map(([area, description]) => ({
        name: tagOf(aud, area),
        description: `${aud === 'admin' ? 'Admin panel (GLOBAL)' : 'Warehouse panel (scoped)'}: ${description}`,
      })),
    ),
    {
      name: tagOf('admin', CHECKLISTS_AREA),
      description: 'Admin panel: start-of-shift checklist templates.',
    },
    {
      name: tagOf('admin', SETTINGS_AREA),
      description: 'Admin panel: driver-app business settings.',
    },
    {
      name: tagOf('admin', PROJECTIONS_AREA),
      description: 'Admin panel: rebuild the fleet / trip copies from warehouse-service.',
    },
    {
      name: tagOf('admin', RATE_CARDS_AREA),
      description: 'Admin panel: driver rate cards (per trip, km, stop, node drop, lost asset).',
    },
    {
      name: tagOf('admin', DELIVERY_COSTS_AREA),
      description:
        'D-80 delivery fee against the real trip cost (by month, warehouse, vehicle, PIN, member tier) and the monthly rate suggestions.',
    },
    {
      name: tagOf('admin', DELIVERY_RATES_AREA),
      description:
        'D-80 buyer delivery fee rates: vehicle types, running costs, rate cards, courier, bulk, settings, diesel, PIN locations, lanes, maker-checker publish and the simulator (`delivery_rates.*`, GLOBAL).',
    },
    {
      name: tagOf('admin', BANK_AREA),
      description: 'Admin panel: driver bank accounts and change approvals.',
    },
    { name: tagOf('admin', AUDIT_AREA), description: 'Admin panel: append-only logistics audit.' },
  ],
});
