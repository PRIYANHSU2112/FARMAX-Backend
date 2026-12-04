import { ValidationError } from '@farmx/common/errors';
import type Joi from 'joi';
import type { Logger } from '@farmx/common/logger';
import { type RunInTransaction, type Tx, isUniqueViolation } from '@farmx/database';

import type { JobsRuntime } from '../../adapters/jobs.js';
import { type Caller, actorOf } from '../../middleware/guards.js';
import { versionConflict } from '../../middleware/http.js';
import type { AuditService } from '../audit/index.js';
import type { SettingsRepository } from './settings.repository.js';
import {
  SETTING_DEFAULTS,
  SETTING_KEYS,
  SETTING_SCHEMAS,
  type SettingKey,
  type SettingValues,
} from './settings.rules.js';

interface Deps {
  settingsRepository: SettingsRepository;
  auditService: AuditService;
  runInTransaction: RunInTransaction;
  jobsRuntime: JobsRuntime;
  logger: Logger;
}

/** Driver-app business settings (D-67 §4.4): the stored value, else the default. */
export class SettingsService {
  constructor(private readonly deps: Deps) {}

  async get<K extends SettingKey>(key: K, tx?: Tx): Promise<SettingValues[K]> {
    const row = await this.deps.settingsRepository.find(key, tx);
    // Keys added after a value was saved (e.g. earnings.payoutMode) fall back to their defaults.
    return row === null
      ? SETTING_DEFAULTS[key]
      : { ...SETTING_DEFAULTS[key], ...(row.value as Partial<SettingValues[K]>) };
  }

  async list() {
    const rows = new Map(
      (await this.deps.settingsRepository.all()).map((r) => [r.key, r] as const),
    );
    return SETTING_KEYS.map((key) => {
      const row = rows.get(key);
      return {
        key,
        value: row?.value ?? SETTING_DEFAULTS[key],
        default: SETTING_DEFAULTS[key],
        version: row?.version ?? 0,
        updatedByUserId: row?.updatedByUserId ?? null,
        updatedAt: row?.updatedAt.toISOString() ?? null,
      };
    });
  }

  /**
   * Replace one setting (optimistic lock: `expectedVersion` 0 = still the default; reason;
   * audit). Changing the eligibility rules queues a recompute of every driver and vehicle.
   */
  async update(
    caller: Caller,
    key: SettingKey,
    input: { value: unknown; expectedVersion: number; reason: string },
  ) {
    const { value, error } = SETTING_SCHEMAS[key].validate(input.value, {
      abortEarly: false,
      stripUnknown: true,
    }) as { value: object; error?: Joi.ValidationError };
    if (error !== undefined)
      throw new ValidationError(
        error.details.map((d) => ({ path: ['value', ...d.path].join('.'), message: d.message })),
      );
    const repo = this.deps.settingsRepository;
    try {
      await this.deps.runInTransaction(async (tx) => {
        const before = await repo.find(key, tx);
        if ((before?.version ?? 0) !== input.expectedVersion)
          throw versionConflict(before?.version ?? 0);
        if (before === null) await repo.create(tx, key, value, caller.userId);
        else if (!(await repo.update(tx, key, input.expectedVersion, value, caller.userId)))
          throw versionConflict(null);
        await this.deps.auditService.record(tx, actorOf(caller), {
          action: 'setting.updated',
          targetType: 'setting',
          targetId: key,
          before: before?.value ?? SETTING_DEFAULTS[key],
          after: value,
          reason: input.reason,
        });
      });
    } catch (error) {
      // Two first writes of the same key at once: the loser sees a version conflict.
      if (isUniqueViolation(error)) throw versionConflict(1);
      throw error;
    }
    if (key === 'eligibility')
      await this.deps.jobsRuntime.enqueue('eligibility-recompute').catch((err: unknown) => {
        this.deps.logger.warn({ err }, 'eligibility recompute not queued; run a resync');
      });
    return (await this.list()).find((s) => s.key === key);
  }
}
