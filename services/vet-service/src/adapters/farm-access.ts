import { NotFoundError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { type Redis, vetKeys } from '@farmx/infra/redis';

import { conflict } from '../middleware/http.js';
import type { FarmClient } from './farm-client.js';

/** The farm a farmer acts for (what the screens show in the farm selector). */
export interface FarmRef {
  farmId: string;
  farmCode: string | null;
  name: string;
  status: string;
  /** Farm production types (vet matching: speciality ↔ farm type). */
  productionTypes: string[];
  /** Territory (WG, EG …) and district of the farm (the "West Godavari" chip). */
  territoryCode: string | null;
  districtName: string | null;
}

const ALLOW_TTL_SECONDS = 60;
const DENY_TTL_SECONDS = 15;

/**
 * Farm security (D-63): EVERY farmer-facing operation proves the caller may act for the farm.
 * Today that is the farm OWNER (farm-service has no delegates / supervisors yet: Future).
 * - Not your farm, or no such farm → 404 (existence is never revealed).
 * - Writes need an ACTIVE farm → 409 FARM_NOT_ACTIVE.
 * - The decision is cached 60 s per (user, farm) (a denial 15 s). Redis down → farm-service is
 *   asked directly; farm-service down → 503. An error NEVER allows access.
 */
export class FarmAccess {
  constructor(private readonly deps: { farmClient: FarmClient; redis: Redis; logger: Logger }) {}

  async require(userId: string, farmId: string, mode: 'read' | 'write' = 'read'): Promise<FarmRef> {
    const ref = await this.decision(userId, farmId);
    if (ref === null) throw new NotFoundError('Farm');
    if (mode === 'write' && ref.status !== 'ACTIVE')
      throw conflict('FARM_NOT_ACTIVE', 'This farm is not active yet');
    return ref;
  }

  /** Revocation hook (`farm.facts_changed.v1` consumer): forget the decision at once (#11 / #45). */
  async forget(userId: string, farmId: string): Promise<void> {
    try {
      await this.deps.redis.del(vetKeys.farmAccess(userId, farmId));
    } catch (err) {
      this.deps.logger.warn({ err }, 'farm-access cache delete failed (the TTL bounds it to 60 s)');
    }
  }

  private async decision(userId: string, farmId: string): Promise<FarmRef | null> {
    const { redis, logger, farmClient } = this.deps;
    const key = vetKeys.farmAccess(userId, farmId);
    try {
      const raw = await redis.get(key);
      if (raw !== null) return raw === '0' ? null : (JSON.parse(raw) as FarmRef);
    } catch (err) {
      logger.warn({ err }, 'farm-access cache unavailable; asking farm-service');
    }
    const farm = await farmClient.view(farmId);
    const ref: FarmRef | null =
      farm?.owner.userId === userId
        ? {
            farmId: farm.id,
            farmCode: farm.farmCode,
            name: farm.name,
            status: farm.status,
            productionTypes: farm.productionTypes ?? [],
            territoryCode: farm.location?.territoryCode ?? null,
            districtName: farm.location?.districtName ?? null,
          }
        : null;
    try {
      if (ref === null) await redis.set(key, '0', 'EX', DENY_TTL_SECONDS);
      else await redis.set(key, JSON.stringify(ref), 'EX', ALLOW_TTL_SECONDS);
    } catch (err) {
      logger.warn({ err }, 'farm-access cache write failed');
    }
    return ref;
  }
}
