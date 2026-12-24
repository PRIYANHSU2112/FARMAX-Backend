import type { Logger } from '@farmx/common/logger';

import type { VendorConfig } from '../config/index.js';
import { type InternalTarget, callInternal } from './internal-http.js';

/** A warehouse title event as `/internal/wms/title-events/:id` answers (money = paise strings). */
export interface TitleFacts {
  id: string;
  /** KEPT (D-84): units of a sale FarmX or the carrier lost; the vendor keeps its money. */
  kind: 'TRANSFER' | 'REVERSAL' | 'LOSS' | 'KEPT';
  /** RETURN = units the buyer had received; ALLOCATION / RTO / LOSS_CASE = units that never got there. */
  sourceType: string;
  sourceId: string;
  vendorId: string;
  ownerType: string;
  warehouseId: string;
  variantId: string;
  batchId: string;
  qty: number;
  shipmentId: string | null;
  orderId: string | null;
  unitPricePaise: string | null;
  listPricePaise: string | null;
  /** D-84, for all units, before GST: offers this vendor pays for, and the membership saving. */
  vendorDiscountPaise?: string;
  farmxDiscountPaise?: string;
  ruleId: string | null;
  titleTrigger: string | null;
  reversesId: string | null;
  /** D-84: who pays for the units (VENDOR, FARMX, LOGISTICS, BUYER); null = nobody, they are good. */
  borneBy?: string | null;
  refNo: string;
  occurredAt: string;
  /** Units of a title that passed before delivery and reached the buyer since; null = none yet. */
  delivered?: { qty: number; at: string } | null;
  sku: string | null;
  productName: string | null;
  gstRate: string | null;
  hsnCode?: string | null;
  /** FarmX's GSTIN the goods were bought for; null = the company's main one. */
  warehouseGstin?: string | null;
}

export interface VendorFacts {
  id: string;
  code: string;
  name: string;
  gstin: string | null;
  status: string;
}

/** warehouse-service internal reads (service token, 3 s; network / 5xx retried once). */
export class WarehouseClient {
  private readonly target: InternalTarget;

  constructor(deps: { config: VendorConfig; logger: Logger }) {
    this.target = {
      service: 'warehouse-service',
      baseUrl: deps.config.WAREHOUSE_SERVICE_URL,
      token: deps.config.INTERNAL_SERVICE_TOKEN,
      logger: deps.logger,
      timeoutMs: 3_000,
    };
  }

  titleEvent(id: string): Promise<TitleFacts> {
    return callInternal<TitleFacts>(this.target, 'GET', `/internal/wms/title-events/${id}`);
  }

  vendor(id: string): Promise<VendorFacts> {
    return callInternal<VendorFacts>(this.target, 'GET', `/internal/wms/vendors/${id}`);
  }
}
