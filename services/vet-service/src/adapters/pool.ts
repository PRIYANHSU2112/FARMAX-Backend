import type { Logger } from '@farmx/common/logger';
import { type Redis, vetKeys } from '@farmx/infra/redis';

/** A heartbeat older than this means the vet is offline. */
export const PRESENCE_TTL_MS = 90_000;

/**
 * Version of the farmer-facing vet pool (profiles, rules, time off, holidays, option labels and
 * thresholds). Every writer bumps it AFTER its transaction commits; the pool cache key carries
 * the version, so a cached snapshot is never older than the last committed change (if an INCR
 * fails, the 60 s TTL bounds the staleness). Redis down → readers load from Postgres.
 */
export class PoolVersion {
  constructor(private readonly deps: { redis: Redis; logger: Logger }) {}

  async current(): Promise<string | null> {
    try {
      return (await this.deps.redis.get(vetKeys.poolGen())) ?? '0';
    } catch (err) {
      this.deps.logger.warn({ err }, 'pool version unavailable; reading Postgres');
      return null;
    }
  }

  async bump(): Promise<void> {
    try {
      await this.deps.redis.incr(vetKeys.poolGen());
    } catch (err) {
      this.deps.logger.warn({ err }, 'pool version bump failed (the 60 s TTL bounds staleness)');
    }
  }
}

/**
 * Vet presence ("12 vets online"): a ZSET vetId → last heartbeat. Redis down → presence unknown
 * (null), never "everyone offline".
 */
export class Presence {
  constructor(private readonly deps: { redis: Redis; logger: Logger }) {}

  async heartbeat(vetId: string, nowMs: number = Date.now()): Promise<void> {
    await this.deps.redis.zadd(vetKeys.presence(), nowMs, vetId);
  }

  async offline(vetId: string): Promise<void> {
    try {
      await this.deps.redis.zrem(vetKeys.presence(), vetId);
    } catch (err) {
      this.deps.logger.warn({ err }, 'presence remove failed (expires in 90 s)');
    }
  }

  async onlineIds(nowMs: number = Date.now()): Promise<Set<string> | null> {
    try {
      const key = vetKeys.presence();
      await this.deps.redis.zremrangebyscore(key, 0, nowMs - PRESENCE_TTL_MS);
      return new Set(await this.deps.redis.zrangebyscore(key, nowMs - PRESENCE_TTL_MS, '+inf'));
    } catch (err) {
      this.deps.logger.warn({ err }, 'presence unavailable');
      return null;
    }
  }
}
