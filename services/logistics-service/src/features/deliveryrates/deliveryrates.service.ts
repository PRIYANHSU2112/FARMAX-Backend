import type { Tx } from '@farmx/database';
import type { DeliveryRates } from '@farmx/infra/delivery';
import type { WarehouseCoverageReplacedV1, WarehouseUpsertedV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import { emitLogisticsEvent } from '../../adapters/events.js';
import { buildLanes, laneChunks, sameLanes } from './deliveryrates.lanes.js';
import type { GeoImportResult, PincodeGeoRow } from './deliveryrates.types.js';

export interface LaneRebuild {
  warehouseId: string;
  /** UNKNOWN warehouse, or SUPERSEDED: a newer change has its own job queued. */
  skipped?: 'UNKNOWN' | 'SUPERSEDED';
  changed: boolean;
  laneVersion: number;
  lanes: number;
  estimated: number;
  /** PINs without a centroid and nothing to average from (no lane; reported). */
  unmeasured: number;
}

const COLD = new Set(['CC_REF', 'CC_FRZ']);
const GEO_BATCH = 1_000;

/**
 * D-80 delivery rates (logistics owns them): the warehouse + coverage read models, the All-India
 * PIN centroid import and the lanes (road km + days warehouse → PIN) built from them.
 */
export class DeliveryRatesService {
  private readonly repo: Cradle['deliveryRatesRepository'];

  constructor(
    private readonly deps: Pick<
      Cradle,
      'deliveryRatesRepository' | 'runInTransaction' | 'jobsRuntime' | 'logger'
    >,
  ) {
    this.repo = deps.deliveryRatesRepository;
  }

  // ── Event consumers (inside the inbox transaction) ──

  async applyWarehouse(tx: Tx, d: WarehouseUpsertedV1): Promise<boolean> {
    if (d.deleted) return this.repo.deleteWarehouse(tx, d.warehouseId, d.version);
    const applied = await this.repo.upsertWarehouse(
      tx,
      {
        warehouseId: d.warehouseId,
        code: d.code,
        name: d.name,
        type: d.type,
        status: d.status,
        stateCode: d.stateCode,
        district: d.district,
        pinCode: d.pinCode,
        lat: d.latitude === null ? null : Number(d.latitude),
        lng: d.longitude === null ? null : Number(d.longitude),
        hasColdChain: d.temperatureClasses.some((c) => COLD.has(c)),
        servesAllPins: d.servesAllPins ?? false,
        allPinsPriority: d.allPinsPriority ?? 900,
      },
      d.version,
    );
    // Location or serves-all may have moved: rebuild (a rebuild with no change cuts no version).
    if (applied) await this.markLanes(tx, [d.warehouseId]);
    return applied;
  }

  async applyCoverage(tx: Tx, d: WarehouseCoverageReplacedV1): Promise<boolean> {
    const applied = await this.repo.replaceCoverage(
      tx,
      d.warehouseId,
      d.coverageVersion,
      d.entries,
    );
    if (applied) await this.markLanes(tx, [d.warehouseId]);
    return applied;
  }

  // ── Lanes ──

  /**
   * Marks warehouses dirty (all when null) and queues their delayed rebuild. Queued inside the
   * transaction: the job runs 30 s later and skips a stamp it cannot see (rolled back), and the
   * startup sweep re-queues anything still dirty.
   */
  async markLanes(tx: Tx, ids: readonly string[] | null, delayMs = 30_000): Promise<number> {
    const marked = await this.repo.markLanesDirty(tx, ids);
    for (const m of marked)
      await this.deps.jobsRuntime.enqueueLanes(m.warehouseId, m.stamp, delayMs);
    return marked.length;
  }

  /** Startup sweep: re-queue every warehouse still marked dirty (lost job, crash). */
  async requeueDirtyLanes(): Promise<number> {
    const dirty = await this.repo.dirtyWarehouses();
    for (const d of dirty)
      if (d.lanesDirtyAt !== null)
        await this.deps.jobsRuntime.enqueueLanes(d.warehouseId, d.lanesDirtyAt, 0);
    return dirty.length;
  }

  /**
   * Rebuilds one warehouse's lanes. With `stamp` (delayed job) it skips when a newer change is
   * queued or the work is already done. A changed lane set gets the next `laneVersion` and goes out
   * as chunked `logistics.delivery_lanes_changed.v1` events in the same transaction. `resend` cuts a
   * new version even when nothing changed (a service that started listening later gets the lanes).
   */
  rebuildLanes(
    warehouseId: string,
    correlationId: string,
    { stamp, resend = false }: { stamp?: Date; resend?: boolean } = {},
  ): Promise<LaneRebuild> {
    return this.deps.runInTransaction(async (tx) => {
      const none = {
        warehouseId,
        changed: false,
        laneVersion: 0,
        lanes: 0,
        estimated: 0,
        unmeasured: 0,
      };
      const w = await this.repo.lockLaneWarehouse(tx, warehouseId);
      if (w === null) return { ...none, skipped: 'UNKNOWN' as const };
      if (
        stamp !== undefined &&
        (w.lanesDirtyAt === null || w.lanesDirtyAt.getTime() > stamp.getTime())
      )
        return { ...none, laneVersion: w.laneVersion, skipped: 'SUPERSEDED' as const };
      const settings = await this.repo.settings(tx);
      const pins = await this.repo.lanePins(tx, warehouseId, w.servesAllPins);
      const overrides = await this.repo.laneOverrides(tx, warehouseId);
      const stored = await this.repo.storedLanes(tx, warehouseId);
      const built = buildLanes(w, pins, overrides, settings);
      const changed = resend || !sameLanes(stored, built.lanes);
      let laneVersion = w.laneVersion;
      if (changed) {
        laneVersion += 1;
        await this.repo.replaceLanes(tx, warehouseId, laneVersion, built.lanes);
        const chunks = laneChunks(
          built.lanes.map((l) => ({
            pinCode: l.pinCode,
            roadKm: l.roadKm,
            deliveryDays: l.deliveryDays,
            outOfRoutePaise: l.outOfRoutePaise,
            estimated: l.estimated,
          })),
        );
        for (const [i, lanes] of chunks.entries())
          await emitLogisticsEvent(
            tx,
            'logistics.delivery_lanes_changed.v1',
            { warehouseId, laneVersion, chunk: i + 1, of: chunks.length, lanes },
            correlationId,
          );
      }
      if (w.lanesDirtyAt !== null) await this.repo.clearLanesDirty(tx, warehouseId, w.lanesDirtyAt);
      return {
        warehouseId,
        changed,
        laneVersion,
        lanes: built.lanes.length,
        estimated: built.lanes.filter((l) => l.estimated).length,
        unmeasured: built.unmeasured.length,
      };
    });
  }

  /** Every warehouse, one transaction each (the lanes:rebuild script and the admin button). */
  async rebuildAllLanes(correlationId: string, resend = false): Promise<LaneRebuild[]> {
    const out: LaneRebuild[] = [];
    for (const id of await this.repo.allWarehouseIds())
      out.push(await this.rebuildLanes(id, correlationId, { resend }));
    return out;
  }

  /** Sends the live rate version again (consumers that have it ignore it). null = none published. */
  resendRates(correlationId: string): Promise<number | null> {
    return this.deps.runInTransaction(async (tx) => {
      const p = await this.repo.livePublish(tx);
      if (p?.version == null) return null;
      await emitLogisticsEvent(
        tx,
        'logistics.delivery_rates_published.v1',
        {
          version: p.version,
          publishedAt: (p.decidedAt ?? new Date()).toISOString(),
          rates: { ...(p.snapshot as DeliveryRates), version: p.version },
        },
        correlationId,
      );
      return p.version;
    });
  }

  // ── PIN centroids (import script) ──

  /** Upserts the rows in batches; admin corrections are kept. Idempotent (same file → same rows). */
  async importGeo(rows: readonly PincodeGeoRow[]): Promise<GeoImportResult> {
    let upserted = 0;
    for (let i = 0; i < rows.length; i += GEO_BATCH)
      upserted += await this.repo.upsertGeoBatch(rows.slice(i, i + GEO_BATCH));
    const counts = await this.repo.geoCounts();
    return {
      rows: rows.length,
      upserted,
      keptAdmin: rows.length - upserted,
      withoutCoordinates: counts.withoutCoordinates,
    };
  }

  /** The rates in force (the newest approved version); null = none published yet. */
  async publishedRates(): Promise<DeliveryRates | null> {
    return ((await this.repo.latestPublished())?.snapshot as DeliveryRates | undefined) ?? null;
  }

  warehousesWithoutLocation() {
    return this.repo.warehousesWithoutLocation();
  }
}
