import { ConflictError, NotFoundError } from '@farmx/common/errors';
import type { Paginated } from '@farmx/common/types';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { istDay } from '../../adapters/clock.js';
import { rupees } from '../../adapters/money.js';
import type { AdvertiserView } from '../advertisers/index.js';
import type { Actor } from '../audit/index.js';
import { renderAdInvoicePdf } from './invoices.pdf.js';
import type { InvoiceRow, Prisma } from './invoices.repository.js';

/** Buyer snapshot printed on the document (the advertiser at issue time). */
export interface Buyer {
  legalName: string;
  gstin: string | null;
  stateCode: string;
  address: Record<string, unknown>;
}

export const buyerOf = (
  a: Pick<AdvertiserView, 'legalName' | 'gstin' | 'stateCode' | 'billingAddress'>,
): Buyer => ({
  legalName: a.legalName,
  gstin: a.gstin,
  stateCode: a.stateCode,
  address: a.billingAddress as unknown as Record<string, unknown>,
});

export interface InvoiceLine {
  label: string;
  quantity: number;
  amountPaise: number;
}

export interface InvoiceView {
  id: string;
  number: string;
  kind: InvoiceRow['kind'];
  fy: string;
  advertiserId: string;
  /** null on vouchers. */
  bookingId: string | null;
  /** CREDIT_NOTE: the invoice it lowers. */
  invoiceId: string | null;
  /** RECEIPT_VOUCHER: the top-up. */
  paymentId: string | null;
  /** REFUND_VOUCHER: the wallet refund. */
  adjustmentId: string | null;
  issuedAt: string;
  buyer: Buyer;
  placeOfSupply: string;
  sac: string;
  lines: InvoiceLine[];
  subtotal: string;
  discount: string;
  taxable: string;
  cgst: string;
  sgst: string;
  igst: string;
  total: string;
  totalPaise: number;
  /** GST that top-ups already paid: used by an INVOICE, given back by a CREDIT_NOTE. */
  gstPaidBefore: string;
  credited: string;
  reason: string | null;
}

const REGISTER_BATCH = 1000;
const REGISTER_HEAD = [
  'Number',
  'Type',
  'Date',
  'FY',
  'Buyer',
  'Buyer GSTIN',
  'Buyer state',
  'Place of supply',
  'SAC',
  'Against invoice',
  'Taxable',
  'CGST',
  'SGST',
  'IGST',
  'Total',
  'GST paid on top-up',
  'Reason',
];
const KIND_LABEL: Record<InvoiceRow['kind'], string> = {
  INVOICE: 'Invoice',
  CREDIT_NOTE: 'Credit note',
  RECEIPT_VOUCHER: 'Receipt voucher',
  REFUND_VOUCHER: 'Refund voucher',
};
/** CSV cell: quoted when needed; text starting like a formula is defused (CSV injection). */
const csvCell = (v: string): string => {
  const safe = /^[=+\-@\t\r]/.test(v) && !/^-?\d+(\.\d+)?$/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};

const toView = (r: InvoiceRow): InvoiceView => ({
  id: r.id,
  number: r.number,
  kind: r.kind,
  fy: r.fy,
  advertiserId: r.advertiserId,
  bookingId: r.bookingId,
  invoiceId: r.invoiceId,
  paymentId: r.paymentId,
  adjustmentId: r.adjustmentId,
  issuedAt: r.issuedAt.toISOString(),
  buyer: r.buyer as unknown as Buyer,
  placeOfSupply: r.placeOfSupply,
  sac: r.sac,
  lines: r.lines as unknown as InvoiceLine[],
  subtotal: rupees(r.subtotalPaise),
  discount: rupees(r.discountPaise),
  taxable: rupees(r.taxablePaise),
  cgst: rupees(r.cgstPaise),
  sgst: rupees(r.sgstPaise),
  igst: rupees(r.igstPaise),
  total: rupees(r.totalPaise),
  totalPaise: Number(r.totalPaise),
  gstPaidBefore: rupees(r.advanceTaxPaise),
  credited: rupees(r.creditedPaise),
  reason: r.reason,
});

/** Indian financial year of an instant (IST): April–March, "2026-27". */
export const fyOf = (at: Date): string => {
  const ist = new Date(at.getTime() + 330 * 60_000);
  const year = ist.getUTCFullYear();
  const start = ist.getUTCMonth() >= 3 ? year : year - 1;
  return `${String(start)}-${String((start + 1) % 100).padStart(2, '0')}`;
};

export interface TaxParts {
  taxablePaise: bigint;
  cgstPaise: bigint;
  sgstPaise: bigint;
  igstPaise: bigint;
}

/** Tax parts plus the GST that top-ups already paid (D-84). */
export type BilledParts = TaxParts & { advanceTaxPaise: bigint };

/**
 * GST documents of ad bookings (SAC 998365): the tax invoice at payment capture (a top-up is a
 * deposit, no invoice) and a credit note whenever an invoiced value goes down. When the rate card
 * takes GST at the top-up (D-84): a receipt voucher then, a refund voucher when it is paid back.
 * Numbers are gapless per series and financial year: ADV/2026-27/000123, ADC/…, ADR/…, ADF/….
 */
export class InvoicesService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      'invoicesRepository' | 'config' | 'auditService' | 'runInTransaction'
    >,
  ) {}

  /** GST register and credit-note totals (reports / insights features). */
  get reportReads(): Pick<Cradle['invoicesRepository'], 'register' | 'creditTotals'> {
    return this.deps.invoicesRepository;
  }

  private async number(tx: Tx, series: 'ADV' | 'ADC' | 'ADR' | 'ADF', fy: string): Promise<string> {
    const n = await this.deps.invoicesRepository.nextNumber(tx, series, fy);
    return `${series}/${fy}/${String(n).padStart(6, '0')}`;
  }

  async issueInvoice(
    tx: Tx,
    input: {
      advertiserId: string;
      bookingId: string;
      buyer: Buyer;
      lines: InvoiceLine[];
      subtotalPaise: bigint;
      discountPaise: bigint;
      parts: TaxParts;
      /** GST of it that top-ups already paid. */
      advanceTaxPaise: bigint;
      createdBy: string | null;
    },
  ): Promise<{ id: string; number: string }> {
    const issuedAt = new Date();
    const fy = fyOf(issuedAt);
    const { parts } = input;
    const row = await this.deps.invoicesRepository.create(tx, {
      number: await this.number(tx, 'ADV', fy),
      kind: 'INVOICE',
      fy,
      advertiserId: input.advertiserId,
      bookingId: input.bookingId,
      issuedAt,
      buyer: input.buyer as unknown as Prisma.InputJsonObject,
      placeOfSupply: input.buyer.stateCode,
      sellerStateCode: this.deps.config.SELLER_STATE_CODE,
      lines: input.lines as unknown as Prisma.InputJsonArray,
      subtotalPaise: input.subtotalPaise,
      discountPaise: input.discountPaise,
      ...parts,
      totalPaise: parts.taxablePaise + parts.cgstPaise + parts.sgstPaise + parts.igstPaise,
      advanceTaxPaise: input.advanceTaxPaise,
      createdBy: input.createdBy,
    });
    return { id: row.id, number: row.number };
  }

  /** GST on a top-up, or its return with money paid back out of the wallet (D-84). */
  async issueVoucher(
    tx: Tx,
    input: {
      of: { paymentId: string } | { adjustmentId: string };
      advertiserId: string;
      buyer: Buyer;
      /** With the GST inside. */
      amountPaise: bigint;
      taxPaise: bigint;
      createdBy: string | null;
    },
  ): Promise<{ id: string; number: string }> {
    const receipt = 'paymentId' in input.of;
    const issuedAt = new Date();
    const fy = fyOf(issuedAt);
    const seller = this.deps.config.SELLER_STATE_CODE;
    const half = input.buyer.stateCode === seller ? input.taxPaise / 2n : 0n;
    const taxable = input.amountPaise - input.taxPaise;
    const row = await this.deps.invoicesRepository.create(tx, {
      number: await this.number(tx, receipt ? 'ADR' : 'ADF', fy),
      kind: receipt ? 'RECEIPT_VOUCHER' : 'REFUND_VOUCHER',
      fy,
      advertiserId: input.advertiserId,
      ...input.of,
      issuedAt,
      buyer: input.buyer as unknown as Prisma.InputJsonObject,
      placeOfSupply: input.buyer.stateCode,
      sellerStateCode: seller,
      lines: [
        {
          label: receipt ? 'Advance for advertising: ad wallet top-up' : 'Advance paid back',
          quantity: 1,
          amountPaise: Number(taxable),
        },
      ],
      subtotalPaise: taxable,
      discountPaise: 0n,
      taxablePaise: taxable,
      cgstPaise: half,
      sgstPaise: half,
      igstPaise: input.taxPaise - 2n * half,
      totalPaise: input.amountPaise,
      createdBy: input.createdBy,
    });
    return { id: row.id, number: row.number };
  }

  /** What earlier credit notes took back from an invoice (refund calculator input). */
  creditedParts(tx: Tx, invoiceId: string): Promise<BilledParts> {
    return this.deps.invoicesRepository.creditedParts(tx, invoiceId);
  }

  /** The invoiced parts of an invoice (locked: credit notes on it run one at a time). */
  async lockInvoice(tx: Tx, invoiceId: string): Promise<BilledParts & { totalPaise: bigint }> {
    const row = await this.deps.invoicesRepository.lock(tx, invoiceId);
    if (row?.kind !== 'INVOICE') throw new NotFoundError('Invoice');
    return row;
  }

  /** A credit note lowering an invoice (caller locked it and computed the parts). */
  async issueCreditNote(
    tx: Tx,
    input: {
      invoiceId: string;
      parts: TaxParts;
      /** GST of it that goes back to the wallet as already paid. */
      advanceTaxPaise: bigint;
      reason: string;
      createdBy: string | null;
    },
  ): Promise<{ id: string; number: string } | null> {
    const { parts } = input;
    const total = parts.taxablePaise + parts.cgstPaise + parts.sgstPaise + parts.igstPaise;
    if (total === 0n) return null;
    const repo = this.deps.invoicesRepository;
    const invoice = await repo.lock(tx, input.invoiceId);
    if (invoice?.kind !== 'INVOICE') throw new NotFoundError('Invoice');
    if (invoice.creditedPaise + total > invoice.totalPaise)
      throw new ConflictError('More than the invoice is left', {
        details: { reason: 'OVER_CREDIT' },
      });
    const issuedAt = new Date();
    const fy = fyOf(issuedAt);
    const row = await repo.create(tx, {
      number: await this.number(tx, 'ADC', fy),
      kind: 'CREDIT_NOTE',
      fy,
      advertiserId: invoice.advertiserId,
      bookingId: invoice.bookingId,
      invoiceId: invoice.id,
      issuedAt,
      buyer: invoice.buyer as Prisma.InputJsonValue,
      placeOfSupply: invoice.placeOfSupply,
      sellerStateCode: invoice.sellerStateCode,
      lines: [
        {
          label: `Credit against ${invoice.number}`,
          quantity: 1,
          amountPaise: Number(parts.taxablePaise),
        },
      ],
      subtotalPaise: parts.taxablePaise,
      discountPaise: 0n,
      // Only the four tax parts: callers may pass the refund calculator's result (with bonus).
      taxablePaise: parts.taxablePaise,
      cgstPaise: parts.cgstPaise,
      sgstPaise: parts.sgstPaise,
      igstPaise: parts.igstPaise,
      totalPaise: total,
      advanceTaxPaise: input.advanceTaxPaise,
      reason: input.reason,
      createdBy: input.createdBy,
    });
    await repo.addCredited(tx, invoice.id, total);
    return { id: row.id, number: row.number };
  }

  /** One document; `advertiserId` set = a vendor, who only sees their own (else 404). */
  async get(id: string, advertiserId?: string): Promise<InvoiceView> {
    const row = await this.deps.invoicesRepository.find(id);
    if (row === null || (advertiserId !== undefined && row.advertiserId !== advertiserId))
      throw new NotFoundError('Invoice');
    return toView(row);
  }

  /** GST register CSV of [from, to) in issue order, read in batches; the export is audited (rule 30). */
  async registerCsv(actor: Actor, from: Date, to: Date): Promise<string> {
    const lines = [REGISTER_HEAD.join(',')];
    const numbers = new Map<string, string>();
    let after: { issuedAt: Date; id: string } | null = null;
    for (;;) {
      const rows = await this.deps.invoicesRepository.register(from, to, after, REGISTER_BATCH);
      for (const r of rows) numbers.set(r.id, r.number);
      const missing = rows.flatMap((r) =>
        r.invoiceId !== null && !numbers.has(r.invoiceId) ? [r.invoiceId] : [],
      );
      for (const n of await this.deps.invoicesRepository.numbers(missing))
        numbers.set(n.id, n.number);
      for (const r of rows) {
        const v = toView(r);
        lines.push(
          [
            v.number,
            KIND_LABEL[v.kind],
            istDay(r.issuedAt),
            v.fy,
            v.buyer.legalName,
            v.buyer.gstin ?? '',
            v.buyer.stateCode,
            v.placeOfSupply,
            v.sac,
            v.invoiceId === null ? '' : (numbers.get(v.invoiceId) ?? v.invoiceId),
            v.taxable,
            v.cgst,
            v.sgst,
            v.igst,
            v.total,
            v.gstPaidBefore,
            v.reason ?? '',
          ]
            .map(csvCell)
            .join(','),
        );
      }
      const last = rows.at(-1);
      if (rows.length < REGISTER_BATCH || last === undefined) break;
      after = { issuedAt: last.issuedAt, id: last.id };
    }
    await this.deps.runInTransaction((tx) =>
      this.deps.auditService.record(tx, actor, {
        action: 'invoices.exported',
        targetType: 'invoice',
        targetId: 'gst-register',
        after: { from: from.toISOString(), to: to.toISOString(), rows: lines.length - 1 },
      }),
    );
    return `\uFEFF${lines.join('\r\n')}\r\n`;
  }

  async list(
    query: Parameters<Cradle['invoicesRepository']['list']>[0],
  ): Promise<Paginated<InvoiceView>> {
    const page = await this.deps.invoicesRepository.list(query);
    return { ...page, items: page.items.map(toView) };
  }

  async ofBooking(bookingId: string): Promise<InvoiceView[]> {
    return (await this.deps.invoicesRepository.ofBooking(bookingId)).map(toView);
  }

  /** A4 PDF rendered from the stored document (never the live booking). */
  async pdf(id: string, advertiserId?: string): Promise<{ number: string; bytes: Buffer }> {
    const view = await this.get(id, advertiserId);
    const original = view.invoiceId === null ? null : await this.get(view.invoiceId);
    const { config } = this.deps;
    const bytes = await renderAdInvoicePdf(
      view,
      {
        legalName: config.SELLER_LEGAL_NAME ?? 'FarmX',
        gstin: config.SELLER_GSTIN ?? null,
        address: config.SELLER_ADDRESS ?? null,
        stateCode: config.SELLER_STATE_CODE,
      },
      original?.number ?? null,
    );
    return { number: view.number, bytes };
  }
}
