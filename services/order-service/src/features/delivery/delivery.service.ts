import type { Tx } from '@farmx/database';
import { type DeliveryRates, billableGrams, quoteDelivery } from '@farmx/infra/delivery';
import type {
  LogisticsDeliveryLanesChangedV1,
  LogisticsDeliveryRatesPublishedV1,
} from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import { UpstreamRefusal } from '../../adapters/internal-clients.js';
import type { DeliveryContext } from '../pricing/index.js';
import { isColdChain } from '../pricing/index.js';

const CHECK_TIMEOUT_MS = 150;
const DAY_MS = 86_400_000;
const IST_MS = 5.5 * 3_600_000;

/** Indian calendar day `days` after `now` (YYYY-MM-DD). */
const istDayAfter = (now: Date, days: number) =>
  new Date(now.getTime() + IST_MS + days * DAY_MS).toISOString().slice(0, 10);

type Deps = Pick<
  Cradle,
  'deliveryRepository' | 'config' | 'projectionsService' | 'inventoryClient' | 'logger'
>;

/**
 * D-80 delivery fee inputs in order-service: read models of the published logistics rates (every
 * version) and lanes, the fee warehouse + lane for a PIN, and the public delivery check. No HTTP
 * call in the fee itself.
 */
export class DeliveryService {
  constructor(private readonly deps: Deps) {}

  // ── Event consumers (inbox transaction) ──

  applyRates(tx: Tx, d: LogisticsDeliveryRatesPublishedV1) {
    return this.deps.deliveryRepository.applyRates(tx, d.version, new Date(d.publishedAt), d.rates);
  }

  applyLanes(tx: Tx, d: LogisticsDeliveryLanesChangedV1) {
    return this.deps.deliveryRepository.applyLaneChunk(tx, d);
  }

  // ── Fee inputs ──

  /**
   * The engine's input for a PIN; null = engine off, nothing published yet or no lane from an
   * ACTIVE seller-state warehouse (→ the FREIGHT_* env rule).
   */
  async context(pinCode: string | null, farmCategory: string): Promise<DeliveryContext | null> {
    if (!this.deps.config.DELIVERY_ENGINE_ENABLED || pinCode === null) return null;
    const [rates, lane] = await Promise.all([
      this.deps.deliveryRepository.latestRates(),
      this.deps.deliveryRepository.nearestLane(pinCode, this.deps.config.SELLER_STATE_CODE),
    ]);
    if (rates === null || lane === null) return null;
    return { rates, ...lane, bulkBuyer: farmCategory === 'FEED_MILL' };
  }

  /** A published version (partial-cancel refunds reprice with the order's own one). */
  ratesAt(version: number): Promise<DeliveryRates | null> {
    return this.deps.deliveryRepository.ratesAt(version);
  }

  // ── Public check (product page) ──

  async check(pinCode: string, variantId: string | undefined, now = new Date()) {
    const { deliveryRepository, config, projectionsService } = this.deps;
    const [lane, rates, variant] = await Promise.all([
      deliveryRepository.nearestLane(pinCode, config.SELLER_STATE_CODE),
      config.DELIVERY_ENGINE_ENABLED ? deliveryRepository.latestRates() : Promise.resolve(null),
      variantId === undefined
        ? Promise.resolve(undefined)
        : projectionsService.variants([variantId]).then((v) => v[0]),
    ]);
    const stock = variant === undefined ? null : await this.stockAt(pinCode, variant.variantId);
    let startingFeePaise: number | null = null;
    if (lane !== null && rates !== null) {
      const cold = variant !== undefined && isColdChain(variant.temperatureClass);
      const billable = billableGrams(
        [
          {
            qty: 1,
            grams: variant?.weightGrams ?? null,
            lengthMm: variant?.lengthMm ?? null,
            widthMm: variant?.widthMm ?? null,
            heightMm: variant?.heightMm ?? null,
            cold,
            rootCategoryId: variant?.categoryPath[0] ?? variant?.categoryId ?? null,
          },
        ],
        rates.settings,
      );
      const quote = quoteDelivery(rates, {
        warehouseId: lane.warehouseId,
        km: lane.km,
        normal: billable.normal,
        cold: billable.cold,
        outOfRoutePaise: lane.outOfRoutePaise,
        bulkBuyer: false,
      });
      startingFeePaise = quote.status === 'QUOTE_REQUIRED' ? null : quote.fullFeePaise;
    }
    return {
      pinCode,
      deliverable: lane !== null,
      deliveryDays: lane?.deliveryDays ?? null,
      expectedBy: lane === null ? null : istDayAfter(now, lane.deliveryDays),
      estimated: lane?.estimated ?? false,
      startingFeePaise,
      minimumFeePaise:
        rates === null || lane === null
          ? null
          : (rates.settings.warehouseMinFeePaise[lane.warehouseId] ?? rates.settings.minFeePaise),
      stock,
    };
  }

  /** One pack of the variant at the PIN (seller-state warehouses; 150 ms, UNKNOWN on timeout). */
  private async stockAt(pinCode: string, variantId: string) {
    try {
      const r = await this.deps.inventoryClient.availability(
        {
          pinCode,
          lines: [{ variantId, qty: 1 }],
          sellerStateCode: this.deps.config.SELLER_STATE_CODE,
        },
        CHECK_TIMEOUT_MS,
      );
      return {
        variantId,
        status: r.fulfillable ? ('IN_STOCK' as const) : ('OUT_OF_STOCK' as const),
      };
    } catch (err) {
      if (
        err instanceof UpstreamRefusal &&
        (err.reason === 'NOT_SERVICEABLE' || err.reason === 'SELLER_STATE_CHANGED')
      )
        return { variantId, status: 'NOT_SERVICEABLE' as const };
      this.deps.logger.warn({ err }, 'delivery check: stock unknown (inventory slow or down)');
      return { variantId, status: 'UNKNOWN' as const };
    }
  }
}
