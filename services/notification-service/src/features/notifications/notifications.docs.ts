import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_USER, IDS, ok } from '../../docs/shared.js';
import { CATEGORIES, KINDS, PRIORITIES } from '../../domain.js';

export const INBOX_TAG = 'Notifications';

const inboxItem = Joi.object({
  id: Joi.string()
    .guid()
    .description('Notification id (same for every recipient; also in push payloads)'),
  category: Joi.string().valid(...CATEGORIES),
  priority: Joi.string().valid(...PRIORITIES),
  title: Joi.string().example('Order ORD-26-0091842 confirmed'),
  body: Joi.string().example('Your order ORD-26-0091842 is confirmed and is being prepared.'),
  data: Joi.object()
    .unknown(true)
    .description(
      'Deep link for the app: `entityType` + `entityId` (+ ids such as `orderNo`). Never personal data.',
    )
    .example({ entityType: 'order', entityId: IDS.order, orderNo: 'ORD-26-0091842' }),
  read: Joi.boolean(),
  readAt: Joi.date().iso().allow(null),
  createdAt: Joi.date().iso(),
  kind: Joi.string()
    .valid(...KINDS)
    .description('Warehouse inbox tab'),
  tags: Joi.array().items(Joi.string()).example(['COLD_CHAIN']),
  actionLabel: Joi.string().allow(null).example('Resolve QA'),
  deepLink: Joi.string().allow(null).description('`data.deepLink` when the sender gave one'),
  requiresAck: Joi.boolean(),
  acknowledgedAt: Joi.date().iso().allow(null),
  warehouse: Joi.object({ id: Joi.string().guid(), code: Joi.string().allow(null) }).allow(null),
}).meta({ className: 'InboxItem' });

const item = {
  id: IDS.notification,
  category: 'ORDER',
  priority: 'NORMAL',
  title: 'Order ORD-26-0091842 confirmed',
  body: 'Your order ORD-26-0091842 is confirmed and is being prepared.',
  data: { entityType: 'order', entityId: IDS.order, orderNo: 'ORD-26-0091842' },
  read: false,
  readAt: null,
  createdAt: '2026-11-24T10:15:00.000Z',
  kind: 'INFO',
  tags: [],
  actionLabel: null,
  deepLink: null,
  requiresAck: false,
  acknowledgedAt: null,
  warehouse: null,
};

const unread = Joi.object({
  unreadCount: Joi.number().integer().min(0).description('All unread'),
  notifications: Joi.number().integer().min(0).description('Unread, not announcements'),
  announcements: Joi.number().integer().min(0),
}).meta({
  className: 'UnreadCount',
});

const NOT_FOUND = { message: 'Notification not found' };
const WRONG_APP = { message: 'This app is not available for your account' };

export const INBOX_DOCS = {
  list: {
    tag: INBOX_TAG,
    summary: 'My notifications (newest first)',
    description:
      'Cursor paging: pass `meta.nextCursor` as `cursor` for the next page (stable while new notifications arrive). Expired notifications are hidden. Each app has its own inbox; an admin message for the warehouse panel never appears in the customer app. Warehouse panel filters: `warehouseId`, `kind` (Notifications / Announcements tabs), `priority`, `tag`, `archived` (read only), `sort=critical_first` (priority, then newest; use it without a cursor from another sort).',
    operationId: 'listMyNotifications',
    auth: AUTH_USER,
    success: {
      status: 200,
      description: 'One page of the inbox',
      data: inboxItem,
      paginated: true,
      example: ok([item], { nextCursor: IDS.notification, limit: 20 }),
    },
    errors: [422],
    errorExamples: { 403: WRONG_APP },
  },
  unreadCount: {
    tag: INBOX_TAG,
    summary: 'Unread count (badge)',
    description:
      'Cheap (index-only). `notifications` / `announcements` are the warehouse tab badges; `warehouseId` limits them to one warehouse. Live updates arrive on the SSE stream as `unread_count`.',
    operationId: 'getMyUnreadCount',
    auth: AUTH_USER,
    success: {
      status: 200,
      description: 'Unread count',
      data: unread,
      example: ok({ unreadCount: 15, notifications: 12, announcements: 3 }),
    },
    errors: [422],
    errorExamples: { 403: WRONG_APP },
  },
  get: {
    tag: INBOX_TAG,
    summary: 'One of my notifications',
    operationId: 'getMyNotification',
    auth: AUTH_USER,
    success: { status: 200, description: 'Inbox entry', data: inboxItem, example: ok(item) },
    errors: [404, 422],
    errorExamples: { 404: NOT_FOUND },
  },
  read: {
    tag: INBOX_TAG,
    summary: 'Mark as read',
    description: 'Idempotent. Returns the new unread count; other open devices get it live.',
    operationId: 'markMyNotificationRead',
    auth: AUTH_USER,
    rateLimit: '120 per user per minute',
    success: {
      status: 200,
      description: 'Read',
      data: Joi.object({
        id: Joi.string().guid(),
        read: Joi.boolean(),
        unreadCount: Joi.number().integer(),
      }),
      example: ok({ id: IDS.notification, read: true, unreadCount: 2 }),
    },
    errors: [404, 422],
    errorExamples: { 404: NOT_FOUND },
  },
  acknowledge: {
    tag: INBOX_TAG,
    summary: 'Acknowledge',
    description: 'Idempotent: the first call sets `acknowledgedAt` (audited) and marks it read.',
    operationId: 'acknowledgeMyNotification',
    auth: AUTH_USER,
    rateLimit: '120 per user per minute',
    success: {
      status: 200,
      description: 'Acknowledged',
      data: Joi.object({
        id: Joi.string().guid(),
        acknowledgedAt: Joi.date().iso(),
        read: Joi.boolean(),
        unreadCount: Joi.number().integer(),
      }),
      example: ok({
        id: IDS.notification,
        acknowledgedAt: '2026-12-09T10:15:00.000Z',
        read: true,
        unreadCount: 2,
      }),
    },
    errors: [404, 422],
    errorExamples: { 404: NOT_FOUND },
  },
  readAll: {
    tag: INBOX_TAG,
    summary: 'Mark all as read',
    operationId: 'markAllMyNotificationsRead',
    auth: AUTH_USER,
    rateLimit: '30 per user per minute',
    requestExample: { app: 'CUSTOMER', before: '2026-11-24T10:15:00.000Z' },
    success: {
      status: 200,
      description: 'How many changed',
      data: Joi.object({ updated: Joi.number().integer(), unreadCount: Joi.number().integer() }),
      example: ok({ updated: 3, unreadCount: 0 }),
    },
    errors: [422],
    errorExamples: { 403: WRONG_APP },
  },
  stream: {
    tag: INBOX_TAG,
    summary: 'Live updates (Server-Sent Events)',
    description: [
      "`text/event-stream`. Open with `fetch` (or an SSE client that sends headers) and the `Authorization` header; browsers' native `EventSource` cannot send it.",
      '',
      'Events:',
      '- `unread_count` `{ unreadCount }`: first frame, and after reads on any device.',
      '- `notification` (an InboxItem): a new notification for this app.',
      '- `reauth` `{}`: the access token is about to expire; the stream closes. Refresh the token and reconnect.',
      '',
      'A comment frame (`: ping`) every 25 s keeps proxies open. Best effort: after a reconnect, re-read `unread-count` / the inbox (the inbox is the source of truth). At most 5 open streams per user (6th → 429).',
    ].join('\n'),
    operationId: 'streamMyNotifications',
    auth: AUTH_USER,
    rateLimit: '5 concurrent streams per user',
    success: { status: 200, description: 'Event stream (never a JSON body)' },
    errors: [422],
    errorExamples: { 403: WRONG_APP },
  },
} satisfies Record<string, RouteDocs>;
