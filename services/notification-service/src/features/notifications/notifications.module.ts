import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { NotificationsAdminRepository } from './notifications.admin.repository.js';
import { adminRoutes } from './notifications.admin.routes.js';
import { NotificationsAdminService } from './notifications.admin.service.js';
import { DeliveriesRepository } from './notifications.deliveries.repository.js';
import { DeliveryService } from './notifications.delivery.service.js';
import { InboxService } from './notifications.inbox.service.js';
import { internalRoutes } from './notifications.internal.routes.js';
import { NotificationsRepository } from './notifications.repository.js';
import { inboxRoutes } from './notifications.routes.js';
import { NotificationsService } from './notifications.service.js';
import { UrgentPushService } from './notifications.urgent.js';

declare module '@fastify/awilix' {
  interface Cradle {
    notificationsRepository: NotificationsRepository;
    notificationsService: NotificationsService;
    inboxService: InboxService;
    deliveriesRepository: DeliveriesRepository;
    deliveryService: DeliveryService;
    notificationsAdminRepository: NotificationsAdminRepository;
    notificationsAdminService: NotificationsAdminService;
    urgentPushService: UrgentPushService;
  }
}

/** Notification creation + fan-out, and the user inbox at `/notifications`. */
export const notificationsModule = defineModule({
  name: 'notifications',
  prefix: '/notifications',
  register: (container) => {
    container.register({
      notificationsRepository: asClass(NotificationsRepository).singleton(),
      notificationsService: asClass(NotificationsService).singleton(),
      inboxService: asClass(InboxService).singleton(),
      deliveriesRepository: asClass(DeliveriesRepository).singleton(),
      deliveryService: asClass(DeliveryService).singleton(),
      notificationsAdminRepository: asClass(NotificationsAdminRepository).singleton(),
      notificationsAdminService: asClass(NotificationsAdminService).singleton(),
      urgentPushService: asClass(UrgentPushService).singleton(),
    });
  },
  routes: inboxRoutes,
});

/** D-75: service-to-service reads at `/internal/notifications` (never routed by the gateway). */
/** D-75 reads + D-81 urgent push, service token only. */
export const notificationsInternalModule = defineModule({
  name: 'notifications-internal',
  prefix: '/internal/notifications',
  routes: internalRoutes,
});

/** Staff: send / schedule / cancel, deliveries + retry, analytics at `/admin/notifications`. */
export const notificationsAdminModule = defineModule({
  name: 'notifications-admin',
  prefix: '/admin/notifications',
  routes: adminRoutes,
});
