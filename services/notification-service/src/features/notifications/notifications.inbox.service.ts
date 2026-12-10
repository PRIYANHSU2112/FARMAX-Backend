import { NotFoundError } from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';

import type { NotificationApp } from '../../domain.js';
import type { InboxItem, InboxQuery } from './notifications.types.js';

type Deps = Pick<
  Cradle,
  'notificationsRepository' | 'liveHub' | 'auditService' | 'runInTransaction'
>;

/** The caller's own inbox (every method is scoped by the token's user id + allowed app). */
export class InboxService {
  constructor(private readonly deps: Deps) {}

  list(userId: string, app: NotificationApp, query: InboxQuery) {
    return this.deps.notificationsRepository.listInbox(userId, app, query);
  }

  async get(userId: string, app: NotificationApp, id: string): Promise<InboxItem> {
    const item = await this.deps.notificationsRepository.findInboxItem(userId, app, id);
    if (item === null) throw new NotFoundError('Notification not found');
    return item;
  }

  unreadCount(userId: string, app: NotificationApp): Promise<number> {
    return this.deps.notificationsRepository.countUnread(userId, app);
  }

  /** D-74 badges: `unreadCount` (all) + notifications / announcements split. */
  async badges(userId: string, app: NotificationApp, warehouseId?: string) {
    const [all, split] = await Promise.all([
      warehouseId === undefined ? this.unreadCount(userId, app) : null,
      this.deps.notificationsRepository.countUnreadByKind(userId, app, warehouseId),
    ]);
    return { unreadCount: all ?? split.notifications + split.announcements, ...split };
  }

  /** D-74: acknowledge (idempotent, audited once; also marks it read). */
  async acknowledge(
    actor: { userId: string; ip: string | null; requestId: string | null },
    app: NotificationApp,
    id: string,
  ) {
    const before = await this.get(actor.userId, app, id);
    const at = await this.deps.notificationsRepository.acknowledge(
      actor.userId,
      app,
      id,
      new Date(),
    );
    if (at === null) throw new NotFoundError('Notification not found');
    if (before.acknowledgedAt === null)
      await this.deps.runInTransaction(async (tx) => {
        await this.deps.auditService.record(tx, actor, {
          action: 'notification.acknowledged',
          targetType: 'notification',
          targetId: id,
          after: { acknowledgedAt: at.toISOString() },
        });
      });
    const unreadCount = await this.unreadCount(actor.userId, app);
    if (!before.read) this.publishCount(actor.userId, app, unreadCount);
    return { id, acknowledgedAt: at, read: true, unreadCount };
  }

  /** Idempotent. Other open devices get the new badge count live. */
  async markRead(userId: string, app: NotificationApp, id: string) {
    const changed = await this.deps.notificationsRepository.markRead(userId, app, id, new Date());
    if (changed === null) throw new NotFoundError('Notification not found');
    const unreadCount = await this.unreadCount(userId, app);
    if (changed > 0) this.publishCount(userId, app, unreadCount);
    return { id, read: true, unreadCount };
  }

  async markAllRead(userId: string, app: NotificationApp, before: Date | undefined) {
    const now = new Date();
    const updated = await this.deps.notificationsRepository.markAllRead(
      userId,
      app,
      before ?? now,
      now,
    );
    const unreadCount = await this.unreadCount(userId, app);
    if (updated > 0) this.publishCount(userId, app, unreadCount);
    return { updated, unreadCount };
  }

  private publishCount(userId: string, app: NotificationApp, unreadCount: number): void {
    this.deps.liveHub.publish({
      userIds: [userId],
      app,
      event: 'unread_count',
      data: { unreadCount },
    });
  }
}
