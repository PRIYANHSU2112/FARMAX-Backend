import { NotFoundError, ValidationError } from '@farmx/common/errors';
import type { Paginated } from '@farmx/common/types';
import { farmKeys } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';

import { LocalCache } from '../../adapters/local-cache.js';
import type { Actor } from '../audit/index.js';
import type {
  PinInput,
  PinListQuery,
  PinView,
  TerritoryInput,
  TerritoryMandals,
  TerritoryView,
} from './geo.types.js';
import { stateForPin } from './pin-states.js';

const PIN_TTL_SECONDS = 86_400;

type Deps = Pick<Cradle, 'geoRepository' | 'cache' | 'runInTransaction' | 'auditService'>;

/**
 * Pin code → territory / mandal / serving nodes. Read path: in-process LRU (≈0 ms) → Redis
 * (single-flight, 24 h) → Postgres primary key. Unknown pins are negatively cached as `null`.
 */
export class GeoService {
  private readonly local = new LocalCache<PinView | null>(5_000, 5 * 60_000);
  /** State territories for pins outside the directory (state code → id/code). */
  private readonly territories = new Map<string, { id: string; code: string }>();

  constructor(private readonly deps: Deps) {}

  /**
   * Any real Indian pin. A pin outside the delivery directory comes back `serviceable: false`
   * in its state's territory (404 only for a range India Post does not use).
   */
  async lookupPin(pinCode: string): Promise<PinView> {
    const pin = await this.findPin(pinCode);
    if (pin !== null) return pin;
    const outside = await this.outsideNetwork(pinCode, null);
    if (outside === null) throw new NotFoundError('Pin code');
    return outside;
  }

  /**
   * For farm locations (D-26 amendment): every valid Indian pin registers. Directory pins keep
   * their territory and nodes; any other pin gets its state territory (FX-MP-…), no nodes and
   * `serviceable: false` — the farm exists, deliveries start once the pin is added to the
   * directory. 422 only for a pin code no Indian state uses.
   */
  async resolveRegistrationPin(pinCode: string, districtName?: string | null): Promise<PinView> {
    const pin = await this.findPin(pinCode);
    if (pin !== null) return pin;
    const outside = await this.outsideNetwork(pinCode, districtName ?? null);
    if (outside === null) {
      throw new ValidationError([{ path: 'pinCode', message: 'Enter a valid Indian pin code' }]);
    }
    return outside;
  }

  private async outsideNetwork(
    pinCode: string,
    districtName: string | null,
  ): Promise<PinView | null> {
    const state = stateForPin(pinCode);
    if (state === null) return null;
    let territory = this.territories.get(state.code);
    if (territory === undefined) {
      const saved = await this.deps.geoRepository.ensureTerritory({
        code: state.code,
        name: state.name,
        districtName: state.name,
        stateCode: state.code,
      });
      territory = { id: saved.id, code: saved.code };
      this.territories.set(state.code, territory);
    }
    return {
      pinCode,
      serviceable: false,
      territory,
      districtName: districtName !== null && districtName.trim() !== '' ? districtName.trim() : state.name,
      mandalName: null,
      villages: [],
      primaryNode: null,
      backupNode: null,
      deliveryPromise: null,
    };
  }

  private async findPin(pinCode: string): Promise<PinView | null> {
    const hit = this.local.get(pinCode);
    if (hit !== undefined) return hit;
    const pin = await this.deps.cache.getOrSet(farmKeys.pin(pinCode), PIN_TTL_SECONDS, () =>
      this.deps.geoRepository.findPin(pinCode),
    );
    this.local.set(pinCode, pin);
    return pin;
  }

  /** ads-service (D-73): audience picker tree. */
  mandalTree(): Promise<TerritoryMandals[]> {
    return this.deps.geoRepository.mandalTree();
  }

  mandalNodes(mandalKeys: string[]): Promise<{ mandalKey: string; nodeIds: string[] }[]> {
    return this.deps.geoRepository.mandalNodes(mandalKeys);
  }

  // ── Admin ──

  listPins(query: PinListQuery): Promise<Paginated<PinView>> {
    return this.deps.geoRepository.listPins(query);
  }

  async upsertPin(pinCode: string, input: PinInput, actor: Actor): Promise<PinView> {
    const territory = await this.deps.geoRepository.findTerritoryByCode(input.territoryCode);
    if (territory === null)
      throw new ValidationError([{ path: 'territoryCode', message: 'Unknown territory' }]);
    const { reason, ...data } = input;
    const view = await this.deps.runInTransaction(async (tx) => {
      const saved = await this.deps.geoRepository.upsertPin(tx, pinCode, territory.id, data);
      await this.deps.auditService.record(tx, actor, {
        action: 'geo.pincode.upsert',
        targetType: 'pincode',
        targetId: pinCode,
        after: saved,
        reason,
      });
      return saved;
    });
    this.local.delete(pinCode);
    await this.deps.cache.invalidate(farmKeys.pin(pinCode)).catch(() => undefined);
    return view;
  }

  listTerritories(): Promise<TerritoryView[]> {
    return this.deps.geoRepository.listTerritories();
  }

  createTerritory(
    input: TerritoryInput & { reason: string },
    actor: Actor,
  ): Promise<TerritoryView> {
    const { reason, ...data } = input;
    return this.deps.runInTransaction(async (tx) => {
      const created = await this.deps.geoRepository.createTerritory(tx, data);
      await this.deps.auditService.record(tx, actor, {
        action: 'geo.territory.create',
        targetType: 'territory',
        targetId: created.id,
        after: created,
        reason,
      });
      return created;
    });
  }

  updateTerritory(
    id: string,
    input: Partial<TerritoryInput> & { reason: string },
    actor: Actor,
  ): Promise<TerritoryView> {
    const { reason, ...data } = input;
    return this.deps.runInTransaction(async (tx) => {
      const updated = await this.deps.geoRepository.updateTerritory(tx, id, data);
      await this.deps.auditService.record(tx, actor, {
        action: 'geo.territory.update',
        targetType: 'territory',
        targetId: id,
        after: updated,
        reason,
      });
      return updated;
    });
  }
}
