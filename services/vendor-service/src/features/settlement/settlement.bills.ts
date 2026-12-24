import { NotFoundError } from '@farmx/common/errors';
import { type Tx, toPage } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { fromDateColumn, istDay, toDateColumn } from '../../adapters/clock.js';
import { emitVendorEvent } from '../../adapters/events.js';
import type { BillRow, BillUnits, PositionRow } from './settlement.bills.repository.js';
import type { Page } from './settlement.repository.js';
import { assertVendor, conflict, found, pageOf, plain } from './settlement.shared.js';
import { inr } from './settlement.vendor.js';

/** GSTINs of two states = IGST, of one = CGST + SGST; null = a GSTIN is missing. */
export const taxSplit = (gstPaise: bigint, seller: string | null, buyer: string | null) => {
  if (!seller || !buyer) return { interState: null, igst: 0n, cgst: 0n, sgst: 0n };
  const interState = seller.slice(0, 2) !== buyer.slice(0, 2);
  const half = gstPaise / 2n;
  return interState
    ? { interState, igst: gstPaise, cgst: 0n, sgst: 0n }
    : { interState, igst: 0n, cgst: half, sgst: gstPaise - half };
};

/**
 * What finance sees per vendor. Payout = delivered − returns − fees − TDS − GST held + GST whose
 * invoice matched; below zero the vendor owes it and the next payouts recover it.
 */
export const positionOf = (r: PositionRow) => {
  const payout = r.delivered - r.returns - r.fees - r.tds - r.gstHeld + r.gstReleased;
  const waiting = r.gstHeld + r.gstWaiting;
  return {
    id: r.vendorId,
    vendorId: r.vendorId,
    deliveredPaise: Number(r.delivered),
    returnsPaise: Number(r.returns),
    feesPaise: Number(r.fees),
    tdsPaise: Number(r.tds),
    gstHeldPaise: Number(r.gstHeld),
    gstReleasedPaise: Number(r.gstReleased),
    payoutPaise: Number(payout > 0n ? payout : 0n),
    owesPaise: Number(payout < 0n ? -payout : 0n),
    /** GST of goods already paid that still waits for the vendor's invoice. */
    gstWaitingPaise: Number(r.gstWaiting),
    openRuns: r.openRuns,
    bank: r.bankChange ? 'CHANGE_PENDING' : r.hasAccount ? 'OK' : 'MISSING',
    status: payout < 0n ? 'OWES' : waiting > 0n ? 'NO_INVOICE' : payout > 0n ? 'READY' : 'CLEAR',
  };
};

/**
 * D-84 daily bills: what FarmX bought from a vendor on one day for one of its GSTINs, drafted by the
 * system. The vendor issues its tax invoice against it. Goods returned on the day they were bought
 * come off that bill; later returns go on the day's credit-note bill, for the vendor's credit note.
 */
export class SettlementBills {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'settlementRepository'
      | 'settlementBillsRepository'
      | 'runInTransaction'
      | 'warehouseClient'
      | 'config'
      | 'logger'
    >,
  ) {}

  private get repo() {
    return this.deps.settlementBillsRepository;
  }

  /** Puts priced units on the bill of today and answers its id. */
  async put(
    tx: Tx,
    b: {
      vendorId: string;
      /** The GSTIN of the warehouse; null = FarmX's main one. */
      buyerGstin: string | null;
      isReturn: boolean;
      /** Return: the bill its sale is on. */
      saleBillId: string | null;
    } & BillUnits,
  ): Promise<string> {
    const today = istDay();
    const billDate = toDateColumn(today);
    const u = { units: b.units, valuePaise: b.valuePaise, gstPaise: b.gstPaise };
    let buyerGstin = b.buyerGstin ?? this.deps.config.SELLER_GSTIN ?? '';
    if (b.saleBillId !== null) {
      const same = await this.repo.add(tx, { id: b.saleBillId, billDate }, u);
      if (same !== null) return same;
      buyerGstin = (await this.repo.bill(b.saleBillId, tx))?.buyerGstin ?? buyerGstin;
    }
    const key = { vendorId: b.vendorId, buyerGstin, kind: b.isReturn ? 'CREDIT_NOTE' : 'INVOICE' };
    const id =
      (await this.repo.add(tx, { ...key, billDate }, u)) ??
      (await this.repo.open(tx, await this.deps.settlementRepository.nextNo(tx, 'VDB'), {
        ...key,
        ...u,
        billDate: today,
      }));
    // Midnight passed in between and the bill is closed: the caller tries again with the new day.
    if (id === null) throw conflict('BILL_CLOSED', 'The day just ended; try again');
    return id;
  }

  /** After midnight: the bills of earlier days wait for the vendor's invoice, and the vendor is told. */
  async closeDays(): Promise<number> {
    const today = istDay();
    let closed = 0;
    for (const vendorId of await this.repo.vendorsToClose(toDateColumn(today)))
      try {
        await this.deps.runInTransaction(async (tx) => {
          const bills = await this.repo.closeDays(tx, vendorId, today);
          closed += bills.length;
          const nil = bills.filter((b) => b.status === 'MATCHED');
          if (nil.length > 0)
            await this.repo.releaseGst(
              tx,
              nil.map((b) => b.id),
            );
          const waiting = bills.filter((b) => b.status === 'WAITING');
          if (waiting.length > 0) await this.notice(tx, vendorId, today, waiting);
        });
      } catch (err) {
        this.deps.logger.error({ err, vendorId }, 'daily vendor bills not closed');
      }
    return closed;
  }

  private notice(tx: Tx, vendorId: string, today: string, bills: readonly BillRow[]) {
    const invoices = bills.filter((b) => b.kind === 'INVOICE');
    const gst = invoices.reduce((n, b) => n + b.gstPaise, 0n);
    const list = bills
      .slice(0, 5)
      .map((b) => `${b.billNo} (${b.kind === 'INVOICE' ? 'invoice' : 'credit note'})`)
      .join(', ');
    return emitVendorEvent(
      tx,
      'vendor.notice.v1',
      {
        vendorId,
        kind: 'vendor_bill',
        permission: 'vendor_finance.view',
        ref: bills[0]?.id ?? null,
        key: `vendor-bill:${vendorId}:${today}`,
        vars: {
          title: `Upload your ${invoices.length > 0 ? 'tax invoice' : 'credit note'} for the daily bill`,
          body: `${list}.${gst > 0n ? ` FarmX pays the GST part, ₹${inr(gst)}, once the invoice matches.` : ''}`,
          link: '/settlements',
          high: 0,
        },
      },
      vendorId,
    );
  }

  // ── staff ──

  async list(
    q: Page & { vendorId?: string; status?: string; kind?: string; from?: string; to?: string },
  ) {
    return pageOf(await this.repo.list(this.filter(q), q), q.limit);
  }

  async get(id: string) {
    const { bill, lines, tax, vendor, buyer, invoices } = await this.read(id);
    return {
      ...plain(bill),
      totalPaise: Number(bill.valuePaise + bill.gstPaise),
      interState: tax.interState,
      igstPaise: Number(tax.igst),
      cgstPaise: Number(tax.cgst),
      sgstPaise: Number(tax.sgst),
      vendor,
      buyer,
      lines: lines.map(plain),
      invoices: invoices.map((i) => ({
        id: i.id,
        invNo: i.invNo,
        number: i.number,
        invoiceDate: i.invoiceDate,
        amountPaise: Number(i.amountPaise),
        status: i.status,
        mismatch: i.mismatch,
      })),
    };
  }

  async positions(q: Page & { vendorId?: string }) {
    const rows = await this.repo.positions(q.cursor, q.limit, q.vendorId);
    return toPage(rows.map(positionOf), q.limit);
  }

  // ── vendor portal ──

  async vendorList(
    vendorId: string,
    q: Page & { status?: string; kind?: string; from?: string; to?: string },
  ) {
    const p = toPage(await this.repo.list(this.filter({ ...q, vendorId }), q), q.limit);
    return { ...p, items: p.items.map((b) => this.view(b)) };
  }

  async vendorGet(vendorId: string, id: string) {
    const { bill, lines, tax, vendor, buyer, invoices } = await this.read(id, vendorId);
    return {
      ...this.view(bill),
      interState: tax.interState,
      igst: inr(tax.igst),
      cgst: inr(tax.cgst),
      sgst: inr(tax.sgst),
      vendor: { name: vendor.name, gstin: vendor.gstin },
      buyer,
      lines: lines.map((l) => ({
        sku: l.sku,
        product: l.productName ?? 'Unnamed product',
        hsnCode: l.hsnCode,
        gstPercent: l.gstBps / 100,
        units: l.units,
        value: inr(l.valuePaise),
        gst: inr(l.gstPaise),
      })),
      invoices: invoices.map((i) => ({
        invoiceId: i.id,
        number: i.number,
        status: i.status,
        mismatch: i.mismatch,
        note: i.status === 'REJECTED' ? i.resolveNote : null,
      })),
    };
  }

  private view(b: BillRow) {
    return {
      billId: b.id,
      billNo: b.billNo,
      billDate: fromDateColumn(b.billDate),
      kind: b.kind,
      buyerGstin: b.buyerGstin === '' ? null : b.buyerGstin,
      status: b.status,
      units: b.units,
      value: inr(b.valuePaise),
      gst: inr(b.gstPaise),
      total: inr(b.valuePaise + b.gstPaise),
      /** An invoice can be sent for it: its day is over and nothing matched yet. */
      open: b.settledAt === null && fromDateColumn(b.billDate) < istDay(),
    };
  }

  private async read(id: string, vendorId?: string) {
    const bill = found(await this.repo.bill(id), 'Bill');
    if (vendorId !== undefined && bill.vendorId !== vendorId) throw new NotFoundError('Bill');
    const [lines, invoices, v] = await Promise.all([
      this.repo.lines([id]),
      this.repo.invoicesOf(bill),
      assertVendor(this.deps.warehouseClient, bill.vendorId),
    ]);
    const { SELLER_LEGAL_NAME: name, SELLER_ADDRESS: address } = this.deps.config;
    return {
      bill,
      lines,
      invoices,
      tax: taxSplit(bill.gstPaise, v.gstin, bill.buyerGstin),
      vendor: { name: v.name, code: v.code, gstin: v.gstin },
      buyer: {
        name: name ?? null,
        gstin: bill.buyerGstin === '' ? null : bill.buyerGstin,
        address: address ?? null,
      },
    };
  }

  private filter(q: {
    vendorId?: string;
    status?: string;
    kind?: string;
    from?: string;
    to?: string;
  }) {
    return {
      vendorId: q.vendorId,
      status: q.status,
      kind: q.kind,
      from: q.from === undefined ? undefined : toDateColumn(q.from),
      to: q.to === undefined ? undefined : toDateColumn(q.to),
    };
  }
}
