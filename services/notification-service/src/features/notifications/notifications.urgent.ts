import type { Cradle } from '@fastify/awilix';

import { URGENT_QUEUE } from '../../adapters/queues.js';
import type { NotificationApp } from '../../domain.js';

/** D-81 urgent push (call ring / cancel, new instant request): never stored in the inbox. */
export interface UrgentPushInput {
  userIds: string[];
  app: NotificationApp;
  /** `vet.call.ring` | `vet.call.cancel` | `vet.queue.request` … (the app routes on it). */
  type: string;
  data: Record<string, string>;
  ttlSeconds: number;
  collapseKey: string;
  /** No `:` (BullMQ job ids). The same key within the TTL never sends twice. */
  idempotencyKey: string;
}

export interface UrgentPushJob extends Omit<UrgentPushInput, 'ttlSeconds' | 'idempotencyKey'> {
  expiresAt: string;
}

type Deps = Pick<Cradle, 'devicesService' | 'providers' | 'queues' | 'logger'>;

/**
 * The urgent lane: its own BullMQ queue (normal notices can never delay a ring), data-only
 * high-priority FCM plus iOS VoIP, a TTL so a late ring is dropped, collapse per call.
 */
export class UrgentPushService {
  constructor(private readonly deps: Deps) {}

  async enqueue(input: UrgentPushInput): Promise<{ queued: true; expiresAt: string }> {
    const expiresAt = new Date(Date.now() + input.ttlSeconds * 1000).toISOString();
    const job: UrgentPushJob = {
      userIds: input.userIds,
      app: input.app,
      type: input.type,
      data: input.data,
      collapseKey: input.collapseKey,
      expiresAt,
    };
    await this.deps.queues.queue(URGENT_QUEUE).add('urgent', job, {
      jobId: input.idempotencyKey,
      attempts: 3,
      backoff: { type: 'fixed', delay: 1000 },
      removeOnComplete: { age: 600, count: 5000 },
      removeOnFail: { age: 3600 },
    });
    return { queued: true, expiresAt };
  }

  /** Worker side. Throws only when nothing was sent and a retry may help. */
  async send(job: UrgentPushJob): Promise<{ sent: number }> {
    const ttlSeconds = Math.floor((Date.parse(job.expiresAt) - Date.now()) / 1000);
    if (ttlSeconds <= 0) return { sent: 0 };
    const tokens = await this.deps.devicesService.urgentTargets(job.userIds, job.app);
    const message = {
      title: '',
      body: '',
      data: { ...job.data, type: job.type, expiresAt: job.expiresAt },
      urgent: { ttlSeconds, collapseKey: job.collapseKey },
    };
    const { push, voip } = this.deps.providers;
    const fcm = tokens.filter((t) => t.kind === 'FCM');
    const apns = tokens.filter((t) => t.kind === 'APNS_VOIP');
    const results = await Promise.all([
      fcm.length > 0 && push !== null ? push.send({ ...message, tokens: fcm }) : null,
      apns.length > 0 && voip !== null ? voip.send({ ...message, tokens: apns }) : null,
    ]);
    const done = results.filter((r) => r !== null);
    await this.deps.devicesService.revokeDead(done.flatMap((r) => r.invalidTokenIds));
    const sent = done.reduce((n, r) => n + r.sent, 0);
    if (sent === 0 && done.some((r) => r.retryable))
      throw new Error(`urgent push not sent: ${done.find((r) => r.error)?.error?.code ?? 'RETRY'}`);
    return { sent };
  }
}
