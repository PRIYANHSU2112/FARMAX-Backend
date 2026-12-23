import { defineModule } from '@farmx/common/server';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { createFulfilmentEventHandlers } from './fulfilment.events.js';
import { FulfilmentDelivery } from './fulfilment.delivery.js';
import { customerShipmentRoutes, driverRoutes } from './fulfilment.delivery.routes.js';
import { FulfilmentExceptionFlow } from './fulfilment.exception-flow.js';
import { FulfilmentExceptions } from './fulfilment.exceptions.js';
import { FulfilmentFefo } from './fulfilment.fefo.js';
import { ShipmentFlow } from './fulfilment.flow.js';
import { FulfilmentFloor } from './fulfilment.floor.js';
import { FulfilmentJobs } from './fulfilment.jobs.js';
import { FulfilmentMetrics } from './fulfilment.metrics.js';
import { FulfilmentMetricsRepository } from './fulfilment.metrics.repository.js';
import { fulfilmentMetricsRoutes } from './fulfilment.metrics.routes.js';
import { FulfilmentOrders } from './fulfilment.orders.js';
import { FulfilmentQueries } from './fulfilment.queries.js';
import { FulfilmentReadRepository } from './fulfilment.read.repository.js';
import { FulfilmentRepository } from './fulfilment.repository.js';
import { fulfilmentRoutes } from './fulfilment.routes.js';
import { FulfilmentSettings } from './fulfilment.settings.js';
import { BackordersRepository } from './fulfilment.backorders.repository.js';
import { FulfilmentSplit } from './fulfilment.split.js';
import { FulfilmentAmendments } from './fulfilment.amendments.js';
import { FulfilmentSync } from './fulfilment.sync.js';
import { FulfilmentControl } from './fulfilment.control.js';
import { FulfilmentControlRepository } from './fulfilment.control.repository.js';
import { FulfilmentInvoices } from './fulfilment.invoices.js';
import { FulfilmentMonthEnd } from './fulfilment.month-end.js';
import { FulfilmentPicking } from './fulfilment.picking.js';
import { FulfilmentPickingRepository } from './fulfilment.picking.repository.js';
import { FulfilmentWaves } from './fulfilment.waves.js';
import { FulfilmentPacking } from './fulfilment.packing.js';
import { FulfilmentPackingRepository } from './fulfilment.packing.repository.js';
import { FulfilmentPackingSetup } from './fulfilment.packing.setup.js';
import { FulfilmentHandover } from './fulfilment.handover.js';
import { FulfilmentHandoverRepository } from './fulfilment.handover.repository.js';
import { handoverInternalRoutes, trackRoutes } from './fulfilment.handover.routes.js';

declare module '@fastify/awilix' {
  interface Cradle {
    fulfilmentRepository: FulfilmentRepository;
    fulfilmentReadRepository: FulfilmentReadRepository;
    shipmentFlow: ShipmentFlow;
    fulfilmentSettings: FulfilmentSettings;
    fulfilmentSync: FulfilmentSync;
    fulfilmentOrders: FulfilmentOrders;
    fulfilmentFefo: FulfilmentFefo;
    fulfilmentFloor: FulfilmentFloor;
    fulfilmentExceptions: FulfilmentExceptions;
    fulfilmentExceptionFlow: FulfilmentExceptionFlow;
    fulfilmentQueries: FulfilmentQueries;
    fulfilmentJobs: FulfilmentJobs;
    fulfilmentMetricsRepository: FulfilmentMetricsRepository;
    fulfilmentMetrics: FulfilmentMetrics;
    fulfilmentDelivery: FulfilmentDelivery;
    fulfilmentSplit: FulfilmentSplit;
    fulfilmentAmendments: FulfilmentAmendments;
    backordersRepository: BackordersRepository;
    fulfilmentEventHandlers: EventHandlerMap;
    fulfilmentControlRepository: FulfilmentControlRepository;
    fulfilmentControl: FulfilmentControl;
    fulfilmentInvoices: FulfilmentInvoices;
    fulfilmentMonthEnd: FulfilmentMonthEnd;
    fulfilmentPickingRepository: FulfilmentPickingRepository;
    fulfilmentPicking: FulfilmentPicking;
    fulfilmentWaves: FulfilmentWaves;
    fulfilmentPackingRepository: FulfilmentPackingRepository;
    fulfilmentPacking: FulfilmentPacking;
    fulfilmentPackingSetup: FulfilmentPackingSetup;
    fulfilmentHandoverRepository: FulfilmentHandoverRepository;
    fulfilmentHandover: FulfilmentHandover;
  }
}

/** D-57b order fulfilment (W3): warehouse panel `/wms/fulfilment/*`. */
export const fulfilmentModule = defineModule({
  name: 'fulfilment',
  prefix: '/wms',
  register: (container) => {
    container.register({
      fulfilmentRepository: asClass(FulfilmentRepository).singleton(),
      fulfilmentReadRepository: asClass(FulfilmentReadRepository).singleton(),
      shipmentFlow: asClass(ShipmentFlow).singleton(),
      fulfilmentSettings: asClass(FulfilmentSettings).singleton(),
      fulfilmentSync: asClass(FulfilmentSync).singleton(),
      fulfilmentOrders: asClass(FulfilmentOrders).singleton(),
      fulfilmentFefo: asClass(FulfilmentFefo).singleton(),
      fulfilmentFloor: asClass(FulfilmentFloor).singleton(),
      fulfilmentExceptions: asClass(FulfilmentExceptions).singleton(),
      fulfilmentExceptionFlow: asClass(FulfilmentExceptionFlow).singleton(),
      fulfilmentQueries: asClass(FulfilmentQueries).singleton(),
      fulfilmentJobs: asClass(FulfilmentJobs).singleton(),
      fulfilmentMetricsRepository: asClass(FulfilmentMetricsRepository).singleton(),
      fulfilmentMetrics: asClass(FulfilmentMetrics).singleton(),
      fulfilmentSplit: asClass(FulfilmentSplit).singleton(),
      fulfilmentAmendments: asClass(FulfilmentAmendments).singleton(),
      backordersRepository: asClass(BackordersRepository).singleton(),
      fulfilmentDelivery: asClass(FulfilmentDelivery).singleton(),
      fulfilmentControlRepository: asClass(FulfilmentControlRepository).singleton(),
      fulfilmentControl: asClass(FulfilmentControl).singleton(),
      fulfilmentInvoices: asClass(FulfilmentInvoices).singleton(),
      fulfilmentMonthEnd: asClass(FulfilmentMonthEnd).singleton(),
      fulfilmentPickingRepository: asClass(FulfilmentPickingRepository).singleton(),
      fulfilmentPicking: asClass(FulfilmentPicking).singleton(),
      fulfilmentWaves: asClass(FulfilmentWaves).singleton(),
      fulfilmentPackingRepository: asClass(FulfilmentPackingRepository).singleton(),
      fulfilmentPacking: asClass(FulfilmentPacking).singleton(),
      fulfilmentPackingSetup: asClass(FulfilmentPackingSetup).singleton(),
      fulfilmentHandoverRepository: asClass(FulfilmentHandoverRepository).singleton(),
      fulfilmentHandover: asClass(FulfilmentHandover).singleton(),
      fulfilmentEventHandlers: asFunction(createFulfilmentEventHandlers).singleton(),
    });
  },
  routes: fulfilmentRoutes('panel'),
});

/** Same handlers for the admin panel (`/admin/wms/*`, GLOBAL) + admin-only settings. */
export const fulfilmentAdminModule = defineModule({
  name: 'fulfilment-admin',
  prefix: '/admin/wms',
  routes: fulfilmentRoutes('admin'),
});

/** D-76 admin metrics (`/v1/admin/wms/metrics/*`): fulfilment, delivery cost, node health. */
export const fulfilmentMetricsModule = defineModule({
  name: 'fulfilment-metrics',
  prefix: '/admin/wms/metrics',
  routes: fulfilmentMetricsRoutes,
});

/** Public 3PL driver trip links (`/v1/driver/*`, §2a.8). */
export const driverLinkModule = defineModule({
  name: 'driver-link',
  prefix: '/driver',
  routes: driverRoutes,
});

/** D-75 W11.13 public tracking page (`/v1/public/track/:token`): the token is the credential. */
export const trackModule = defineModule({
  name: 'track',
  prefix: '/public/track',
  routes: trackRoutes,
});

/** D-75 `/internal/wms/shipments/:id/tracking-link` for notification-service (service token). */
export const fulfilmentInternalModule = defineModule({
  name: 'fulfilment-internal',
  prefix: '/internal/wms',
  routes: handoverInternalRoutes,
});

/** Customer app (`/v1/shipments`): own shipments + delivery OTP. */
export const customerShipmentsModule = defineModule({
  name: 'customer-shipments',
  prefix: '/shipments',
  routes: customerShipmentRoutes,
});
