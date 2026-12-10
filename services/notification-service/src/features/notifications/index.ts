// Public API of the notifications feature.
export {
  notificationsAdminModule,
  notificationsInternalModule,
  notificationsModule,
} from './notifications.module.js';
export { ADMIN_NOTIFICATIONS_TAG } from './notifications.admin.docs.js';
export type { NotificationsService } from './notifications.service.js';
export { INBOX_TAG } from './notifications.docs.js';
export type { Accepted, NotificationDraft } from './notifications.types.js';
