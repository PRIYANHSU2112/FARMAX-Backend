import type { Logger } from '@farmx/common/logger';
import type { RunInTransaction, Tx } from '@farmx/database';
import type {
  DispatchDriverChangedV1,
  DispatchTripChangedV1,
  DispatchVehicleChangedV1,
} from '@farmx/infra/events';

import type { JobsRuntime } from '../../adapters/jobs.js';
import type { SyncKind, SyncPage, WarehouseClient } from '../../adapters/warehouse-client.js';
import { type Caller, actorOf } from '../../middleware/guards.js';
import type { AuditService } from '../audit/index.js';
import type { DocumentsService } from '../documents/index.js';
import type { DriversService } from '../drivers/index.js';
import type { TripsService } from '../trips/index.js';

interface Deps {
  warehouseClient: WarehouseClient;
  driversService: DriversService;
  documentsService: DocumentsService;
  tripsService: TripsService;
  auditService: AuditService;
  jobsRuntime: JobsRuntime;
  runInTransaction: RunInTransaction;
  logger: Logger;
}

const CORRELATION = 'projections-resync';

/**
 * Rebuilds the fleet read copies from warehouse-service (`/internal/wms/driver/sync/*`): the same
 * snapshots as the events, applied with the same rules (highest version wins), one transaction per
 * row. Safe to run any time, also while events flow.
 */
export class ProjectionsService {
  constructor(private readonly deps: Deps) {}

  /** Admin button: queue the job (one at a time) and audit who asked. */
  async requestResync(caller: Caller) {
    await this.deps.jobsRuntime.enqueue('projections-resync');
    await this.deps.runInTransaction((tx) =>
      this.deps.auditService.record(tx, actorOf(caller), {
        action: 'projection.resync_requested',
        targetType: 'projection',
        targetId: 'fleet',
      }),
    );
    return { queued: true };
  }

  /** The job: drivers, vehicles (with eligibility), then trips (running + last 30 days). */
  async resync(): Promise<Record<SyncKind, { seen: number; applied: number }>> {
    const out = {
      drivers: { seen: 0, applied: 0 },
      vehicles: { seen: 0, applied: 0 },
      trips: { seen: 0, applied: 0 },
    };
    for (const kind of ['drivers', 'vehicles', 'trips'] as const) {
      let after: string | null = null;
      do {
        const page: SyncPage<unknown> = await this.deps.warehouseClient.sync(kind, after);
        for (const item of page.items) {
          out[kind].seen += 1;
          const applied = await this.deps.runInTransaction((tx) => this.apply(tx, kind, item));
          if (applied) out[kind].applied += 1;
        }
        after = page.nextAfter;
      } while (after !== null);
    }
    this.deps.logger.info(out, 'logistics projections resynced');
    return out;
  }

  private async apply(tx: Tx, kind: SyncKind, item: unknown): Promise<boolean> {
    const { driversService, documentsService, tripsService } = this.deps;
    if (kind === 'trips') return tripsService.apply(tx, item as DispatchTripChangedV1);
    if (kind === 'drivers') {
      const s = item as DispatchDriverChangedV1;
      const applied = await driversService.applyDriverSnapshot(tx, s);
      // Always recheck: eligibility rules or documents may have changed while events were lost.
      await documentsService.ownerChanged(tx, 'DRIVER', s.driverId, s.warehouseId, CORRELATION);
      return applied;
    }
    const s = item as DispatchVehicleChangedV1;
    const applied = await driversService.applyVehicleSnapshot(tx, s);
    await documentsService.ownerChanged(tx, 'VEHICLE', s.vehicleId, s.warehouseId, CORRELATION);
    return applied;
  }
}
