import { NotFoundError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { type RunInTransaction, isUniqueViolation } from '@farmx/database';
import { type Redis, vetKeys } from '@farmx/infra/redis';

import type { PoolVersion } from '../../adapters/pool.js';
import { type Staff, staffActor } from '../../middleware/guards.js';
import { conflict, invalid, versionConflict } from '../../middleware/http.js';
import type { AuditService } from '../audit/index.js';
import type { OptionsRepository } from './options.repository.js';
import {
  OPTION_KINDS,
  type OptionInput,
  type OptionKind,
  type OptionMeta,
  type OptionSnapshot,
  type OptionUpdate,
} from './options.types.js';

type OptionRow = NonNullable<Awaited<ReturnType<OptionsRepository['byId']>>>;

const MEMO_MS = 5_000;
const CACHE_TTL_SECONDS = 60;

const view = (o: OptionRow) => ({
  id: o.id,
  kind: o.kind,
  code: o.code,
  label: o.label,
  sortOrder: o.sortOrder,
  active: o.active,
  meta: o.meta as OptionMeta,
  version: o.version,
  updatedAt: o.updatedAt.toISOString(),
});

/**
 * Chip / tag lists (languages, specialities, disease tags, review tags). Profiles, filters and
 * reviews store CODES; codes are immutable, labels can change. No Telugu is seeded (rule): admins
 * add further languages here.
 */
export class OptionsService {
  private memo: { at: number; value: OptionSnapshot } | undefined;

  constructor(
    private readonly deps: {
      optionsRepository: OptionsRepository;
      runInTransaction: RunInTransaction;
      auditService: AuditService;
      redis: Redis;
      poolVersion: PoolVersion;
      logger: Logger;
    },
  ) {}

  /** Every option grouped by kind (5 s memo → Redis 60 s → Postgres). */
  async snapshot(): Promise<OptionSnapshot> {
    if (this.memo !== undefined && Date.now() - this.memo.at < MEMO_MS) return this.memo.value;
    const { redis, logger, optionsRepository } = this.deps;
    let value: OptionSnapshot | undefined;
    try {
      const raw = await redis.get(vetKeys.options());
      if (raw !== null) value = JSON.parse(raw) as OptionSnapshot;
    } catch (err) {
      logger.warn({ err }, 'options cache unavailable; reading Postgres');
    }
    if (value === undefined) {
      const rows = await optionsRepository.list();
      value = Object.fromEntries(OPTION_KINDS.map((k) => [k, []])) as unknown as OptionSnapshot;
      for (const o of rows)
        value[o.kind].push({
          code: o.code,
          label: o.label,
          active: o.active,
          sortOrder: o.sortOrder,
          meta: o.meta as OptionMeta,
        });
      try {
        await redis.set(vetKeys.options(), JSON.stringify(value), 'EX', CACHE_TTL_SECONDS);
      } catch (err) {
        logger.warn({ err }, 'options cache write failed');
      }
    }
    this.memo = { at: Date.now(), value };
    return value;
  }

  /** 422 unless every code is an ACTIVE option of `kind`. */
  async requireCodes(kind: OptionKind, codes: readonly string[], path: string): Promise<void> {
    if (codes.length === 0) return;
    const active = new Set(
      (await this.snapshot())[kind].filter((o) => o.active).map((o) => o.code),
    );
    const unknown = [...new Set(codes)].filter((c) => !active.has(c));
    if (unknown.length > 0)
      throw invalid(path, `unknown or inactive ${kind} code(s): ${unknown.join(', ')}`);
  }

  async list(kind?: OptionKind) {
    return (await this.deps.optionsRepository.list(kind)).map(view);
  }

  async create(staff: Staff, input: OptionInput) {
    try {
      const created = await this.deps.runInTransaction(async (tx) => {
        const row = await this.deps.optionsRepository.create(tx, {
          kind: input.kind,
          code: input.code,
          label: input.label,
          sortOrder: input.sortOrder ?? 0,
          meta: (input.meta ?? {}) as object,
          updatedBy: staff.userId,
        });
        await this.deps.auditService.record(tx, staffActor(staff), {
          action: 'vet_option.created',
          targetType: 'vet_option',
          targetId: row.id,
          after: view(row),
        });
        return view(row);
      });
      await this.afterWrite();
      return created;
    } catch (err) {
      if (isUniqueViolation(err))
        throw conflict('OPTION_CODE_TAKEN', `${input.kind} ${input.code} already exists`);
      throw err;
    }
  }

  async update(staff: Staff, id: string, ifMatch: number, input: OptionUpdate) {
    const { runInTransaction, optionsRepository, auditService } = this.deps;
    const updated = await runInTransaction(async (tx) => {
      const before = await optionsRepository.byId(id, tx);
      if (before === null) throw new NotFoundError('Option');
      const ok = await optionsRepository.update(tx, id, ifMatch, {
        ...(input.label === undefined ? {} : { label: input.label }),
        ...(input.sortOrder === undefined ? {} : { sortOrder: input.sortOrder }),
        ...(input.active === undefined ? {} : { active: input.active }),
        ...(input.meta === undefined ? {} : { meta: input.meta as object }),
        updatedBy: staff.userId,
      });
      if (!ok) throw versionConflict(before.version);
      const after = await optionsRepository.byId(id, tx);
      if (after === null) throw new NotFoundError('Option');
      await auditService.record(tx, staffActor(staff), {
        action: 'vet_option.updated',
        targetType: 'vet_option',
        targetId: id,
        before: view(before),
        after: view(after),
      });
      return view(after);
    });
    await this.afterWrite();
    return updated;
  }

  private async afterWrite(): Promise<void> {
    this.memo = undefined;
    try {
      await this.deps.redis.del(vetKeys.options());
    } catch (err) {
      this.deps.logger.warn({ err }, 'options cache delete failed (TTL bounds it to 60 s)');
    }
    await this.deps.poolVersion.bump();
  }
}
