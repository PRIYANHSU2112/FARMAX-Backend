import type { Cradle } from '@fastify/awilix';

import { emitWarehouseEvent } from '../../adapters/events.js';
import { uuidv7 } from '../../adapters/uuid.js';
import { SOR_ALERT_BEFORE, SOR_RETURN_BEFORE } from '../stock/index.js';
import type { SorDueRow } from './consignment.repository.js';

/** RTV drafts made by the job carry this creator (no staff user; audit shows the system). */
export const SYSTEM_USER = '00000000-0000-0000-0000-000000000000';
/** Days past the SOR return window before the daily storage charge starts (D-79 P7 views use it too). */
export const GRACE_DAYS = 15;
const BATCH = 500;
const istToday = () => new Date(Date.now() + 19_800_000).toISOString().slice(0, 10);

/**
 * D-77 W19.06 daily SOR ageing (03:15 IST), per warehouse × vendor × batch. D-84: day 0 is the date of
 * the vendor's challan and nothing stays past day 180. Day 150 → DUE alert (once); day 170 → the
 * vendor's available units are held (QH, SOR_AGEING) and a return to vendor is drafted (approve →
 * delivery challan, as any RTV), again for units that become available later (a customer return);
 * day 180 + 15 days grace → a daily storage charge (only when a rate is set).
 */
export class SorAgeing {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'consignmentRepository'
      | 'quarantineService'
      | 'quarantineRepository'
      | 'vendorReturns'
      | 'runInTransaction'
      | 'config'
      | 'logger'
    >,
  ) {}

  async run(): Promise<{ due: number; returned: number; charged: number }> {
    const today = istToday();
    const todayMs = Date.parse(today);
    const out = { due: 0, returned: 0, charged: 0 };
    const events = new Map<string, { vendorId: string; warehouseId: string; step: 'DUE' | 'RTV'; batches: number; units: number; firstDueOn: string; rtvIds: string[] }>();
    const note = (r: SorDueRow, step: 'DUE' | 'RTV', rtvId: string | null) => {
      const k = `${r.vendorId}|${r.warehouseId}|${step}`;
      const dueOn = r.dueOn.toISOString().slice(0, 10);
      const e = events.get(k) ?? { vendorId: r.vendorId, warehouseId: r.warehouseId, step, batches: 0, units: 0, firstDueOn: dueOn, rtvIds: [] };
      e.batches += 1;
      e.units += r.units;
      if (dueOn < e.firstDueOn) e.firstDueOn = dueOn;
      if (rtvId !== null) e.rtvIds.push(rtvId);
      events.set(k, e);
    };
    const storage = new Map<string, { vendorId: string; warehouseId: string; variantId: string; units: number }>();
    let after: [string, string, string, string] | null = null;
    for (;;) {
      const rows = await this.deps.consignmentRepository.sorDue('ALL', { dueWithinDays: SOR_ALERT_BEFORE }, BATCH, after);
      for (const r of rows.slice(0, BATCH)) {
        const daysLeft = Math.round((r.dueOn.getTime() - todayMs) / 86_400_000);
        const key = { warehouseId: r.warehouseId, batchId: r.batchId, vendorId: r.vendorId };
        const flag = { ...key, variantId: r.variantId, units: r.units, windowDays: r.windowDays };
        if (await this.deps.consignmentRepository.flag(undefined, { ...flag, kind: 'DUE' })) {
          out.due += 1;
          note(r, 'DUE', null);
        }
        if (daysLeft <= SOR_RETURN_BEFORE && r.available > 0) {
          const rtvId = await this.returnToVendor(r).catch((err: unknown) => {
            this.deps.logger.warn({ err, batchId: r.batchId, vendorId: r.vendorId }, 'SOR return draft failed');
            return null;
          });
          if (rtvId !== null) {
            out.returned += 1;
            note(r, 'RTV', rtvId);
          }
        }
        if (daysLeft < -GRACE_DAYS) {
          const k = `${r.vendorId}|${r.warehouseId}`;
          const s = storage.get(k) ?? { vendorId: r.vendorId, warehouseId: r.warehouseId, variantId: r.variantId, units: 0 };
          s.units += r.units;
          storage.set(k, s);
        }
      }
      const last = rows[BATCH - 1];
      if (rows.length <= BATCH || last === undefined) break;
      after = [last.dueOn.toISOString().slice(0, 10), last.batchId, last.vendorId, last.warehouseId];
    }
    const rate = this.deps.config.SOR_STORAGE_PAISE_PER_UNIT_DAY;
    await this.deps.runInTransaction(async (tx) => {
      for (const e of events.values())
        await emitWarehouseEvent(tx, 'warehouse.sor_return_due.v1', e, `sor:${e.vendorId}:${e.warehouseId}:${today}`);
      if (rate > 0)
        for (const s of storage.values()) {
          out.charged += 1;
          // vendor-service dedupes on kind + sourceRef, so a re-run of the day charges once.
          await emitWarehouseEvent(
            tx,
            'warehouse.vendor_charge_raised.v1',
            {
              kind: 'STORAGE',
              sourceRef: `storage:${s.vendorId}:${s.warehouseId}:${today}`,
              sourceId: s.warehouseId,
              sourceNo: `STORAGE-${today}`,
              vendorId: s.vendorId,
              warehouseId: s.warehouseId,
              variantId: s.variantId,
              qty: s.units,
              amountPaise: String(BigInt(rate) * BigInt(s.units)),
              reasonCode: 'SOR_STORAGE',
              raisedAt: new Date().toISOString(),
            },
            `storage:${s.vendorId}:${s.warehouseId}:${today}`,
          );
        }
    });
    return out;
  }

  /** Hold the vendor's available units of the batch here, then draft the RTV from that hold (one tx). */
  private async returnToVendor(r: SorDueRow): Promise<string> {
    const costs = await this.deps.vendorReturns.costs(r.warehouseId, [r.variantId]);
    return this.deps.runInTransaction(async (tx) => {
      const key = { warehouseId: r.warehouseId, batchId: r.batchId, vendorId: r.vendorId };
      await this.deps.consignmentRepository.flag(tx, { ...key, kind: 'RTV', variantId: r.variantId, units: r.available, windowDays: r.windowDays });
      const requestId = uuidv7();
      const reason = `Goods on sale or return must be back with the vendor by ${r.dueOn.toISOString().slice(0, 10)} (${String(r.windowDays)} days from the challan of ${r.challanDate.toISOString().slice(0, 10)})`;
      const holdId = await this.deps.quarantineService.holdInTx(
        tx,
        { userId: null, ip: null, requestId },
        {
          warehouseId: r.warehouseId,
          batchId: r.batchId,
          variantId: r.variantId,
          reasonCode: 'SOR_AGEING',
          notes: reason,
          source: 'SOR_AGEING',
          owner: { ownerType: 'SOR', vendorId: r.vendorId },
        },
        'system',
      );
      const hold = await this.deps.quarantineRepository.lockHold(tx, holdId);
      if (hold === null) throw new Error('SOR hold vanished');
      const picks = (hold.positions as unknown as { positionId: string; qty: number }[]).map((p) => ({
        ...p,
        fromStatus: 'QUARANTINED' as const,
      }));
      const rtvId = await this.deps.vendorReturns.createInTx(tx, { userId: SYSTEM_USER, ip: null, requestId }, {
        warehouseId: r.warehouseId,
        vendorId: r.vendorId,
        source: 'SOR_AGEING',
        sourceId: holdId,
        reason,
        picks,
        costs,
      });
      await this.deps.quarantineRepository.updateHold(tx, holdId, {
        status: 'DISPOSITION_PENDING',
        dispositionType: 'RTV',
        dispositionId: rtvId,
      });
      await this.deps.consignmentRepository.setFlagRtv(tx, key, rtvId);
      return rtvId;
    });
  }
}
