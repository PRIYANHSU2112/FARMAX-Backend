import { AppError, ErrorCode } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

import type { WarehouseConfig } from '../config/index.js';

/** A vendor-owned lot of a shipment that is ready to leave. */
export interface DraftLot {
  allocationId: string;
  vendorId: string;
  variantId: string;
  batchId: string;
  sku: string | null;
  qty: number;
  unitPricePaise: number;
  /** For the whole `qty`, before GST: offers this vendor pays for, and the membership saving. */
  vendorDiscountPaise: number;
  farmxDiscountPaise: number;
  gstRate: string | null;
  /** The purchase posts with the sale only when title passes at dispatch. */
  atDispatch: boolean;
}

export interface DraftRequest {
  shipmentId: string;
  shipmentNo: string;
  orderId: string;
  warehouseId: string;
  invoiceNo: string;
  lots: DraftLot[];
}

/** D-84 accounting-service: the sale + purchase draft of a shipment, before it may leave. */
export class AccountingClient {
  constructor(private readonly deps: { config: WarehouseConfig; logger: Logger }) {}

  /** Idempotent per shipment + invoice. A refusal (no vendor rate …) comes back; down → 503. */
  async draft(body: DraftRequest): Promise<{ ok: true } | { ok: false; message: string }> {
    const { config, logger } = this.deps;
    const down = (cause: unknown) => {
      logger.warn({ cause, shipmentNo: body.shipmentNo }, 'accounting draft failed');
      return new AppError(ErrorCode.SERVICE_UNAVAILABLE, 'Accounting service unavailable', 503, {
        details: { reason: 'ACCOUNTING_UNAVAILABLE' },
      });
    };
    if (config.INTERNAL_SERVICE_TOKEN === undefined)
      throw down('INTERNAL_SERVICE_TOKEN is not set');
    let res: Response;
    try {
      res = await fetch(`${config.ACCOUNTING_SERVICE_URL}/internal/accounting/drafts`, {
        method: 'POST',
        headers: {
          [INTERNAL_TOKEN_HEADER]: config.INTERNAL_SERVICE_TOKEN,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8_000),
      });
    } catch (err) {
      throw down(err);
    }
    if (!res.ok) throw down(`status ${String(res.status)}`);
    const { data } = (await res.json()) as { data: { status: string; error: string | null } };
    return data.error === null ? { ok: true } : { ok: false, message: data.error.slice(0, 300) };
  }
}
