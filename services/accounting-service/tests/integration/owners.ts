import { randomUUID } from 'node:crypto';

import { gstinCheckChar } from '@farmx/common/gst';
import { feedCursor, feedPosition } from '@farmx/common/feeds';
import { asValue } from 'awilix';
import type { FastifyInstance } from 'fastify';

import { UpstreamRefusal } from '../../src/adapters/internal-http.js';

export const gstin = (state: string, letters = 'AABCG1234F'): string => {
  const base = `${state}${letters}1Z`;
  return `${base}${gstinCheckChar(base)}`;
};

type Row = { id: string; updatedAt: string } & Record<string, unknown>;

/**
 * The other services as accounting-service sees them: feeds in change order and the few direct calls.
 * A row put again with the same id moves to the end of its feed, as a changed row does.
 */
export class Owners {
  private readonly feeds = new Map<string, Row[]>();
  private readonly answers = new Map<string, (path: string, body?: object) => unknown>();
  private clock = Date.now();
  readonly down = new Set<string>();
  readonly asked: string[] = [];
  readonly warehouse = {
    id: randomUUID(),
    code: 'NZD',
    name: 'Nuzvid',
    gstin: gstin('37') as string | null,
    stateCode: '37',
  };

  install(app: FastifyInstance): void {
    app.diContainer.register({ upstreams: asValue(this as never) });
  }

  put(path: string, row: { id: string } & Record<string, unknown>): Row {
    this.clock += 1;
    const full = { ...row, updatedAt: new Date(this.clock).toISOString() };
    const rows = (this.feeds.get(path) ?? []).filter((r) => r.id !== row.id);
    this.feeds.set(path, [...rows, full]);
    return full;
  }

  answer(path: string, reply: (path: string, body?: object) => unknown): void {
    this.answers.set(path, reply);
  }

  private reply(service: string, path: string, body?: object): Promise<unknown> {
    this.asked.push(path);
    if (this.down.has(service)) return Promise.reject(new Error(`${service} is down`));
    const key = [...this.answers.keys()].find((k) => path.startsWith(k));
    if (key === undefined)
      return Promise.reject(new UpstreamRefusal(404, 'NOT_FOUND', 'Not found', undefined));
    return Promise.resolve(JSON.parse(JSON.stringify(this.answers.get(key)?.(path, body))));
  }

  get(service: string, path: string) {
    return this.reply(service, path);
  }
  post(service: string, path: string, body: object) {
    return this.reply(service, path, body);
  }

  feed(service: string, path: string, after: string | null, limit: number) {
    if (this.down.has(service)) return Promise.reject(new Error(`${service} is down`));
    const from = feedPosition(after ?? undefined);
    const items = (this.feeds.get(path) ?? [])
      .filter((r) => {
        const at = new Date(r.updatedAt).getTime();
        return at > from.at.getTime() || (at === from.at.getTime() && r.id > from.id);
      })
      .slice(0, limit);
    const last = items.at(-1);
    return Promise.resolve({
      items: JSON.parse(JSON.stringify(items)) as Row[],
      nextCursor:
        last === undefined ? null : feedCursor({ at: new Date(last.updatedAt), id: last.id }),
    });
  }

  gstinOf(warehouseId: string | null | undefined) {
    return Promise.resolve(warehouseId == null ? gstin('37') : this.warehouse.gstin);
  }

  warehouseFacts() {
    return Promise.resolve(new Map([[this.warehouse.id, this.warehouse]]));
  }
}

export const FEEDS = {
  vendors: '/internal/wms/accounting/vendors',
  items: '/internal/products/accounting',
  invoices: '/internal/invoices/accounting',
  dispatches: '/internal/wms/accounting/dispatches',
  payables: '/internal/settlements/accounting/payables',
  bills: '/internal/settlements/accounting/bills',
  runs: '/internal/settlements/accounting/runs',
  deductions: '/internal/settlements/accounting/deductions',
  payments: '/internal/payments/accounting',
  refunds: '/internal/refunds/accounting',
  adDocuments: '/internal/ads/accounting/invoices',
  adPayments: '/internal/ads/accounting/payments',
  adRefunds: '/internal/ads/accounting/refunds',
  adPayouts: '/internal/ads/accounting/payouts',
  adBookings: '/internal/ads/accounting/bookings',
  consultations: '/internal/vet/accounting/consultations',
  labBookings: '/internal/vet/accounting/lab-bookings',
  wallet: '/internal/wallet/accounting/entries',
  drivers: '/internal/logistics/accounting/statements',
  supplierInvoices: '/internal/wms/accounting/supplier-invoices',
  debitNotes: '/internal/wms/accounting/debit-notes',
  valuations: '/internal/wms/accounting/valuations',
  transferInvoices: '/internal/wms/accounting/transfer-invoices',
  stockLosses: '/internal/wms/accounting/stock-losses',
  adWallets: '/internal/ads/accounting/wallets',
  settlements: '/internal/payments/settlements/accounting',
};

/** A captured payment as payment-service sends it. */
export const paymentRow = (o: {
  id?: string;
  userId: string;
  paise: number;
  at: string;
  purpose: 'ORDER' | 'WALLET_TOPUP' | 'VET_SERVICE' | 'ADS';
  referenceType?: string;
}) => {
  const id = o.id ?? randomUUID();
  return {
    id,
    paymentNo: next('PAY-'),
    purpose: o.purpose,
    orderId: null,
    orderNo: null,
    referenceId: randomUUID(),
    referenceType: o.referenceType ?? null,
    userId: o.userId,
    capturedPaise: o.paise,
    status: 'CAPTURED',
    provider: 'RAZORPAY',
    providerPaymentId: `pay_${id.slice(0, 8)}`,
    method: 'upi',
    capturedAt: o.at,
  };
};
/** The refund of such a payment. */
export const refundRow = (p: ReturnType<typeof paymentRow>, paise: number, at: string) => ({
  id: randomUUID(),
  refundNo: next('RFD-'),
  paymentId: p.id,
  orderId: null,
  referenceId: p.referenceId,
  referenceType: p.referenceType,
  amountPaise: paise,
  reason: 'Cancelled',
  providerRefundId: null,
  processedAt: at,
  payment: {
    provider: p.provider,
    purpose: p.purpose,
    userId: p.userId,
    orderNo: null,
    paymentNo: p.paymentNo,
  },
});

let serial = Math.floor(Date.now() / 1000) % 1_000_000;
export const next = (prefix: string): string => `${prefix}${String((serial += 1))}`;

interface OrderShape {
  /** Paise per unit before GST, units, GST rate in basis points. */
  unit?: number;
  qty?: number;
  gstRateBp?: number;
  freight?: number;
  roundOff?: number;
  interState?: boolean;
}

/** An order of one line as the owners store it: ids, numbers and amounts that belong together. */
export class TestOrder {
  readonly orderId = randomUUID();
  readonly orderNo = next('ORD-');
  readonly userId = randomUUID();
  readonly shipmentId = randomUUID();
  readonly shipmentNo = next('SHP-');
  readonly allocationId = randomUUID();
  readonly titleEventId = randomUUID();
  readonly variantId = randomUUID();
  readonly unit: number;
  readonly qty: number;
  private readonly rate: number;
  private readonly freight: number;
  private readonly roundOff: number;
  private readonly interState: boolean;

  constructor(
    private readonly owners: Owners,
    readonly vendorId: string,
    o: OrderShape = {},
  ) {
    this.unit = o.unit ?? 100_000;
    this.qty = o.qty ?? 100;
    this.rate = o.gstRateBp ?? 500;
    this.freight = o.freight ?? 0;
    this.roundOff = o.roundOff ?? 0;
    this.interState = o.interState ?? false;
  }

  private tax(taxable: number) {
    const gst = Math.round((taxable * this.rate) / 10_000);
    return this.interState
      ? { cgstPaise: 0, sgstPaise: 0, igstPaise: gst }
      : { cgstPaise: gst / 2, sgstPaise: gst / 2, igstPaise: 0 };
  }

  /** A tax invoice of the whole order, or a credit note of some units. */
  document(o: {
    issuedAt: string;
    docNo?: string;
    id?: string;
    status?: string;
    creditOf?: string;
    units?: number;
    isVoid?: boolean;
    withFreight?: boolean;
  }) {
    const units = o.units ?? this.qty;
    const goods = units * this.unit;
    const freight = (o.withFreight ?? o.creditOf === undefined) ? this.freight : 0;
    const line = (kind: string, taxablePaise: number, qty: number) => {
      const t = this.tax(taxablePaise);
      return {
        kind,
        variantId: kind === 'GOODS' ? this.variantId : null,
        sku: kind === 'GOODS' ? 'VAC-1' : null,
        description: kind === 'GOODS' ? 'Lasota vaccine' : 'Delivery',
        hsnSac: kind === 'GOODS' ? '30024200' : '9965',
        qty,
        gstRateBp: this.rate,
        taxablePaise,
        ...t,
        totalPaise: taxablePaise + t.cgstPaise + t.sgstPaise + t.igstPaise,
      };
    };
    const lines = [
      line('GOODS', goods, units),
      ...(freight === 0 ? [] : [line('FREIGHT', freight, 1)]),
    ];
    const sum = (k: 'taxablePaise' | 'cgstPaise' | 'sgstPaise' | 'igstPaise') =>
      lines.reduce((n, l) => n + l[k], 0);
    const roundOffPaise = o.creditOf === undefined || o.isVoid === true ? this.roundOff : 0;
    const id = o.id ?? randomUUID();
    const row = {
      id,
      docType: o.creditOf === undefined ? 'TAX_INVOICE' : 'CREDIT_NOTE',
      docNo: o.docNo ?? next(o.creditOf === undefined ? 'FX/2627/' : 'CN/2627/'),
      status: o.status ?? 'ISSUED',
      orderId: this.orderId,
      orderNo: this.orderNo,
      shipmentId: this.shipmentId,
      originalDocId: o.creditOf ?? null,
      userId: this.userId,
      sellerGstin: gstin('37'),
      buyerGstin: null,
      buyerName: 'Ravi Poultry Farm',
      placeOfSupply: '37',
      supplyType: this.interState ? 'INTER' : 'INTRA',
      gstr1Section: o.creditOf === undefined ? 'B2CS' : 'CDNUR',
      reverseCharge: false,
      taxablePaise: sum('taxablePaise'),
      cgstPaise: sum('cgstPaise'),
      sgstPaise: sum('sgstPaise'),
      igstPaise: sum('igstPaise'),
      roundOffPaise,
      grandTotalPaise:
        sum('taxablePaise') +
        sum('cgstPaise') +
        sum('sgstPaise') +
        sum('igstPaise') +
        roundOffPaise,
      idempotencyKey: `${o.isVoid === true ? 'cn:void:' : 'x:'}${id}`,
      reason: null,
      irn: null,
      ackNo: null,
      issuedAt: o.issuedAt,
      lines,
    };
    return row;
  }

  putDocument(o: Parameters<TestOrder['document']>[0]) {
    const row = this.document(o);
    this.owners.put(FEEDS.invoices, row);
    return row;
  }

  leaves(dispatchedAt: string, invoiceNo: string | null, inDraft = false) {
    this.owners.put(FEEDS.dispatches, {
      id: this.shipmentId,
      shipmentNo: this.shipmentNo,
      orderId: this.orderId,
      warehouseId: this.owners.warehouse.id,
      status: 'DISPATCHED',
      invoiceDocNo: invoiceNo,
      draftInvoiceNo: inDraft ? invoiceNo : null,
      dispatchedAt,
    });
  }

  /** The vendor payable of some units (₹900 of every ₹1,000 by default). */
  payable(
    o: {
      kind?: 'TRANSFER' | 'REVERSAL' | 'LOSS' | 'KEPT';
      borneBy?: 'FARMX' | 'LOGISTICS' | 'VENDOR' | 'BUYER';
      units?: number;
      at?: string;
      dueAt?: string | null;
      status?: string;
      id?: string;
      titleEventId?: string;
      ratePaise?: number;
      tdsPaise?: number;
    } = {},
  ) {
    const units = o.units ?? this.qty;
    const sign = o.kind === 'REVERSAL' ? -1 : 1;
    const gross = sign * units * (o.ratePaise ?? 90_000);
    const gst = Math.round((gross * this.rate) / 10_000);
    const amounts = {
      grossPaise: gross,
      commissionPaise: 0,
      gstPaise: gst,
      amountPaise: o.kind === 'KEPT' ? 0 : gross + gst,
    };
    const at = o.at ?? new Date().toISOString();
    const id = o.id ?? randomUUID();
    this.owners.put(FEEDS.payables, {
      id,
      titleEventId: o.titleEventId ?? this.titleEventId,
      part: 0,
      sourceId: o.kind === undefined || o.kind === 'TRANSFER' ? this.allocationId : randomUUID(),
      kind: o.kind ?? 'TRANSFER',
      borneBy: o.borneBy ?? null,
      vendorId: this.vendorId,
      warehouseId: this.owners.warehouse.id,
      refNo: this.shipmentNo,
      qty: units,
      status: o.status ?? (o.kind === 'KEPT' ? 'CLOSED' : 'ACCRUED'),
      occurredAt: at,
      accruedAt: at,
      dueAt: o.dueAt ?? null,
      ...amounts,
      tdsPaise: o.tdsPaise ?? null,
      title: { qty: units, ...amounts, tdsPaise: o.tdsPaise ?? null },
    });
    return id;
  }

  paid(at: string, paise: number, provider = 'RAZORPAY') {
    const id = randomUUID();
    this.owners.put(FEEDS.payments, {
      id,
      paymentNo: next('PAY-'),
      purpose: 'ORDER',
      orderId: this.orderId,
      orderNo: this.orderNo,
      referenceId: null,
      referenceType: null,
      userId: this.userId,
      capturedPaise: paise,
      refundedPaise: 0,
      status: 'CAPTURED',
      provider,
      providerPaymentId: `pay_${id.slice(0, 8)}`,
      method: 'upi',
      capturedAt: at,
    });
    return id;
  }

  refunded(at: string, paise: number, paymentId: string, provider = 'RAZORPAY') {
    const id = randomUUID();
    this.owners.put(FEEDS.refunds, {
      id,
      refundNo: next('RFD-'),
      paymentId,
      orderId: this.orderId,
      referenceId: null,
      referenceType: null,
      amountPaise: paise,
      reason: 'Return',
      providerRefundId: null,
      processedAt: at,
      payment: {
        provider,
        purpose: 'ORDER',
        userId: this.userId,
        orderNo: this.orderNo,
        paymentNo: 'PAY-1',
      },
    });
    return id;
  }
}
