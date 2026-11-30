import { createHash } from 'node:crypto';

import { NotFoundError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { type RunInTransaction, isUniqueViolation } from '@farmx/database';
import { type Redis, vetKeys } from '@farmx/infra/redis';

import type { PoolVersion } from '../../adapters/pool.js';
import { type Staff, staffActor } from '../../middleware/guards.js';
import { invalid, versionConflict } from '../../middleware/http.js';
import type { AuditService } from '../audit/index.js';
import {
  POOL_SETTINGS,
  SETTINGS,
  SETTING_KEYS,
  type SettingKey,
  type Settings,
  resolveSettings,
  validateSetting,
} from './settings.registry.js';
import type { SettingsRepository } from './settings.repository.js';

const MEMO_MS = 5_000;
const CACHE_TTL_SECONDS = 60;

/** Stable uuid-shaped audit target id of a setting key (audit target ids are uuids). */
const targetIdOf = (key: string): string => {
  const h = createHash('sha256').update(`vet-setting:${key}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

/**
 * Typed vet settings. Reads: 5 s in-process memo → Redis (60 s, deleted on every write) →
 * Postgres; Redis down → Postgres. Writes: If-Match on the row version (0 = still the default),
 * validated per key, audited; the cache is dropped after commit and pool-affecting keys bump the
 * pool version.
 */
export class SettingsService {
  private memo: { at: number; value: Settings } | undefined;

  constructor(
    private readonly deps: {
      settingsRepository: SettingsRepository;
      runInTransaction: RunInTransaction;
      auditService: AuditService;
      redis: Redis;
      poolVersion: PoolVersion;
      logger: Logger;
    },
  ) {}

  async snapshot(): Promise<Settings> {
    if (this.memo !== undefined && Date.now() - this.memo.at < MEMO_MS) return this.memo.value;
    const { redis, logger, settingsRepository } = this.deps;
    let value: Settings | undefined;
    try {
      const raw = await redis.get(vetKeys.settings());
      if (raw !== null) value = JSON.parse(raw) as Settings;
    } catch (err) {
      logger.warn({ err }, 'settings cache unavailable; reading Postgres');
    }
    if (value === undefined) {
      value = resolveSettings(await settingsRepository.all());
      try {
        await redis.set(vetKeys.settings(), JSON.stringify(value), 'EX', CACHE_TTL_SECONDS);
      } catch (err) {
        logger.warn({ err }, 'settings cache write failed');
      }
    }
    this.memo = { at: Date.now(), value };
    return value;
  }

  /** Admin list: every key with its effective value, default and version (0 = default). */
  async list() {
    const rows = new Map((await this.deps.settingsRepository.all()).map((r) => [r.key, r]));
    const effective = resolveSettings([...rows.values()]);
    return SETTING_KEYS.map((key) => {
      const row = rows.get(key);
      return {
        key,
        value: effective[key],
        default: SETTINGS[key].default,
        isDefault: row === undefined,
        version: row?.version ?? 0,
        description: SETTINGS[key].description,
        updatedBy: row?.updatedBy ?? null,
        updatedAt: row?.updatedAt.toISOString() ?? null,
      };
    });
  }

  async put(staff: Staff, key: string, ifMatch: number, value: unknown) {
    if (!(SETTING_KEYS as string[]).includes(key)) throw new NotFoundError('Setting');
    const k = key as SettingKey;
    const checked = validateSetting(k, value);
    if (!checked.ok) throw invalid('body.value', checked.message);
    const { runInTransaction, settingsRepository, auditService } = this.deps;
    try {
      await runInTransaction(async (tx) => {
        const existing = await settingsRepository.get(tx, k);
        if (existing === null) {
          if (ifMatch !== 0) throw versionConflict(0);
          await settingsRepository.create(tx, k, checked.value as never, staff.userId);
        } else if (
          !(await settingsRepository.update(tx, k, ifMatch, checked.value as never, staff.userId))
        )
          throw versionConflict(existing.version);
        await auditService.record(tx, staffActor(staff), {
          action: 'vet_setting.changed',
          targetType: 'vet_setting',
          targetId: targetIdOf(k),
          before: { key: k, value: existing?.value ?? SETTINGS[k].default },
          after: { key: k, value: checked.value },
        });
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw versionConflict(0);
      throw err;
    }
    await this.afterWrite(k);
    return (await this.list()).find((s) => s.key === k);
  }

  private async afterWrite(key: SettingKey): Promise<void> {
    this.memo = undefined;
    try {
      await this.deps.redis.del(vetKeys.settings());
    } catch (err) {
      this.deps.logger.warn({ err }, 'settings cache delete failed (TTL bounds it to 60 s)');
    }
    if (POOL_SETTINGS.has(key)) await this.deps.poolVersion.bump();
  }
}
