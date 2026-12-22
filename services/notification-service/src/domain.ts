/**
 * Notification enums as plain string unions (mirror of the Prisma enums in
 * prisma/schema/notification; only repositories import the database client). The arrays drive
 * Joi validation and Swagger.
 */

export const APPS = ['CUSTOMER', 'ADMIN', 'WAREHOUSE', 'LOGISTICS', 'VENDOR', 'VET'] as const;
export type NotificationApp = (typeof APPS)[number];

export const CATEGORIES = [
  'ORDER',
  'PAYMENT',
  'REFUND',
  'INVENTORY',
  'ACCOUNT',
  'SECURITY',
  'PROMO',
  'SYSTEM',
  'CONTENT',
  // D-78 C55: warehouse staff categories.
  'STOCK',
  'TRANSFER',
  'RECEIVING',
  'DISPATCH',
  'ADJUSTMENT',
] as const;
export type NotificationCategory = (typeof CATEGORIES)[number];

export const PRIORITIES = ['LOW', 'NORMAL', 'HIGH', 'CRITICAL'] as const;
/** D-74 warehouse inbox tabs. */
export const KINDS = ['INFO', 'ALERT', 'ANNOUNCEMENT'] as const;
export type NotificationKind = (typeof KINDS)[number];
export type NotificationPriority = (typeof PRIORITIES)[number];

export const CHANNELS = ['IN_APP', 'PUSH', 'EMAIL', 'SMS'] as const;
export type NotificationChannel = (typeof CHANNELS)[number];

export type NotificationAudience = 'USER' | 'USERS' | 'PERMISSION' | 'APP' | 'FARM_CONTENT';

export type NotificationStatus = 'SCHEDULED' | 'PROCESSING' | 'SENT' | 'CANCELLED' | 'EXPIRED';

export const DELIVERY_STATUSES = [
  'PENDING',
  'SENDING',
  'SENT',
  'RETRYING',
  'FAILED',
  'SKIPPED',
] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];
