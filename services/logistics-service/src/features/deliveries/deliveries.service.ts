import type { WarehouseClient } from '../../adapters/warehouse-client.js';
import type { Driver } from '../../middleware/guards.js';

/**
 * "My deliveries" and Scan (D-67 Phase 2): read through warehouse-service, the source of the
 * shipments, limited to the signed-in driver's trips (no copy, no lag).
 */
export class DeliveriesService {
  constructor(private readonly deps: { warehouseClient: WarehouseClient }) {}

  list(d: Driver, q: { tab?: string; q?: string; cursor?: string; limit: number }) {
    return this.deps.warehouseClient.deliveries(d.driverId, q);
  }

  detail(d: Driver, shipmentId: string) {
    return this.deps.warehouseClient.delivery(d.driverId, shipmentId);
  }

  /** Scan tab: what the code is and what to do next (unit QR → public verification). */
  async scan(d: Driver, code: string) {
    const r = await this.deps.warehouseClient.scan(d.driverId, code);
    return {
      ...r,
      verifyPath: r.type === 'UNIT' ? `/v1/verify/${encodeURIComponent(r.code)}` : null,
    };
  }
}
