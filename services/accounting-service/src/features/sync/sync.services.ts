import { fromDateColumn, istDay } from '../../shared/clock.js';
import { type Gst, gstOf, gstr1Section, gstSplit } from '../../shared/gst.js';
import type { DocumentRow } from '../documents/index.js';
import type { Leg } from '../ledger/index.js';
import type { RuleKey } from '../rules/index.js';
import { CannotPost } from './sync.context.js';
import type { DriverStatementRow, ServiceRow, SyncSource, WalletEntryRow } from './sync.types.js';

interface ServiceKind {
  label: string;
  /** Service accounting code printed on the invoice. */
  sac: string;
  gst: RuleKey;
  share: RuleKey;
}
const CONSULTATION: ServiceKind = {
  label: 'Vet consultation',
  sac: '998352',
  gst: 'gst.vet_bps',
  share: 'share.vet_bps',
};
const LAB_BOOKING: ServiceKind = {
  label: 'Lab test',
  sac: '998346',
  gst: 'gst.lab_bps',
  share: 'share.lab_bps',
};
/** By the reference type payment-service keeps on the payment. */
export const SERVICES: Record<string, ServiceKind> = { CONSULTATION, LAB_BOOKING };

/** A part of an advance with its share of the GST that was taken on it. */
export const partOf = (receipt: DocumentRow, paise: number): Gst & { taxablePaise: number } => {
  const total = Number(receipt.totalPaise);
  const taken = gstOf({
    cgstPaise: Number(receipt.cgstPaise),
    sgstPaise: Number(receipt.sgstPaise),
    igstPaise: Number(receipt.igstPaise),
  });
  const gst = total === 0 ? 0 : Math.round((taken * paise) / total);
  return { taxablePaise: paise - gst, ...gstSplit(gst, null, null) };
};

/**
 * Consultations and lab tests. The farmer pays first (an advance, with its GST); the income follows
 * when the service was given, with an invoice of our own. What we owe the vet or the lab is booked the
 * same day, also when the service was free for the farmer.
 */
const service = (
  kind: ServiceKind,
  source: Pick<SyncSource<ServiceRow>, 'key' | 'name' | 'path' | 'events'>,
): SyncSource<ServiceRow> => ({
  ...source,
  service: 'vet',
  subject: (s) => `${kind.label} ${s.no}`,
  async apply(ctx, s) {
    const day = istDay(new Date(s.doneAt ?? s.updatedAt));
    if (s.done && !s.inHouse && s.providerId !== null) {
      const cost = Math.round((s.feePaise * Number(ctx.rule(kind.share, day))) / 10_000);
      const partyId = await ctx.party('PROVIDER', s.providerId, s.providerName);
      const key = `svcc:${s.id}`;
      const text = `${kind.label} ${s.no}: fee of ${s.providerName ?? 'the provider'}`;
      ctx.post({
        key,
        type: 'SERVICE',
        no: s.no,
        date: day,
        text,
        legs: [
          { account: 'SERVICE_COST', dr: cost },
          { account: 'PROVIDER_PAYABLE', cr: cost, partyId },
        ],
      });
      // Their bill names it later.
      if (cost > 0)
        await ctx.doc({
          type: 'SERVICE_FEE',
          refId: s.id,
          docNo: s.no,
          docDate: day,
          status: 'BOOKED',
          partyId,
          partyName: s.providerName,
          taxablePaise: cost,
          totalPaise: cost,
          lines: [{ description: text, taxablePaise: cost, totalPaise: cost }],
          postKey: key,
        });
    }
    if ((!s.done && !s.closed) || s.paymentId === null) return;
    const receipt = await ctx.documents.one(ctx.tx, 'RECEIPT', s.paymentId);
    if (receipt === null) {
      // Closed without a payment (it failed or ran out of time): nothing to book.
      if (!s.done) return;
      throw new CannotPost('payment-service has not reported its payment yet; it is tried again');
    }

    const keptPaise = Number(receipt.totalPaise) - s.refundPaise;
    const legs = (part: { taxablePaise: number }): Leg[] => [
      { account: 'CUSTOMER_ADVANCES', dr: part.taxablePaise, partyId: receipt.partyId },
      { account: 'SERVICE_INCOME', cr: part.taxablePaise },
    ];
    const document = async (
      type: 'SERVICE_INVOICE' | 'CREDIT_NOTE',
      paise: number,
      postKey: string,
    ): Promise<DocumentRow> => {
      const known = await ctx.documents.one(ctx.tx, type, s.id);
      if (known !== null) return known;
      const note = type === 'CREDIT_NOTE';
      const part = partOf(receipt, paise);
      const gstin = ctx.gstinOf(null);
      // A refund decided later: the invoice stays as it was issued, the credit note has that day.
      const docDate = await ctx.issueDay(note ? istDay(new Date(s.updatedAt)) : day);
      return ctx.doc({
        type,
        refId: s.id,
        docNo: await ctx.number(note ? 'SC' : 'SV', docDate),
        docDate,
        status: 'ISSUED',
        partyId: receipt.partyId,
        partyName: receipt.partyName,
        gstin,
        // shortcut: our own state; when the CA sets a GST rate, use the state of the farm.
        placeOfSupply: gstin.slice(0, 2),
        section: gstr1Section({ ...part, buyerGstin: null, totalPaise: paise }, note),
        originalRef: note ? s.id : null,
        ...part,
        totalPaise: paise,
        lines: [
          {
            description: `${kind.label} ${s.no}${note ? ': part of the fee given back' : ''}`,
            hsnSac: kind.sac,
            qty: 1,
            gstRateBp: (receipt.meta as { gstRateBp?: number }).gstRateBp,
            ...part,
            totalPaise: paise,
          },
        ],
        reference: s.no,
        meta: {
          docType: gstOf(part) === 0 ? 'BILL_OF_SUPPLY' : 'TAX_INVOICE',
          paymentId: s.paymentId,
          provider: s.providerName,
        },
        postKey,
      });
    };

    const key = `svc:${s.id}`;
    const known = await ctx.documents.one(ctx.tx, 'SERVICE_INVOICE', s.id);
    if (known === null && keptPaise <= 0) return;
    const invoice = known ?? (await document('SERVICE_INVOICE', keptPaise, key));
    ctx.post({
      key,
      type: 'SERVICE',
      no: invoice.docNo,
      date: fromDateColumn(invoice.docDate),
      text: `${kind.label} ${s.no}${s.done ? '' : ', not given: the part we keep'}`,
      legs: legs({ taxablePaise: Number(invoice.taxablePaise) }),
    });
    const back = Number(invoice.totalPaise) - keptPaise;
    if (back <= 0) return;
    const noteKey = `svcr:${s.id}`;
    const note = await document('CREDIT_NOTE', back, noteKey);
    ctx.post({
      key: noteKey,
      type: 'CREDIT_NOTE',
      no: note.docNo,
      date: fromDateColumn(note.docDate),
      text: `${kind.label} ${s.no}: part of the fee given back`,
      legs: legs({ taxablePaise: -Number(note.taxablePaise) }),
    });
  },
});

export const consultations = service(CONSULTATION, {
  key: 'consultations',
  name: 'Vet consultations',
  path: '/internal/vet/accounting/consultations',
  events: {
    'vet.consultation_status_changed.v1': 5_000,
    'payment.vet_service_refunded.v1': 10_000,
  },
});
export const labBookings = service(LAB_BOOKING, {
  key: 'lab_bookings',
  name: 'Lab tests',
  path: '/internal/vet/accounting/lab-bookings',
  events: { 'vet.lab_booking_status_changed.v1': 5_000, 'payment.vet_service_refunded.v1': 10_000 },
});

/** Wallet money that no payment brought in: converted points and corrections by staff. */
export const walletEntries: SyncSource<WalletEntryRow> = {
  key: 'wallet_entries',
  name: 'Wallet: points and corrections',
  service: 'wallet',
  path: '/internal/wallet/accounting/entries',
  events: { 'wallet.transaction_posted.v1': 3_000 },
  subject: (e) => `Wallet entry ${e.journalNo}`,
  async apply(ctx, e) {
    if (e.kind === 'REVERSAL')
      throw new CannotPost(
        'A wallet entry was reversed: the technical team must say what it reversed',
      );
    const points = e.kind === 'POINTS_CONVERSION';
    const paise = e.kind === 'ADJUSTMENT_DEBIT' ? -e.amountPaise : e.amountPaise;
    ctx.post({
      key: `wal:${e.id}`,
      type: points ? 'POINTS' : 'WALLET',
      no: e.journalNo,
      date: istDay(new Date(e.updatedAt)),
      text: `${points ? 'Points turned into wallet money' : 'Wallet corrected by staff'}: ${e.title}`,
      legs: [
        { account: points ? 'REWARDS_EXPENSE' : 'OTHER_EXPENSES', dr: paise },
        { account: 'CUSTOMER_WALLETS', cr: paise, partyId: await ctx.party('CUSTOMER', e.userId) },
      ],
    });
  },
};

/**
 * Driver pay belongs to the day it was earned. A minus carried to the next statement needs no entry:
 * it is the driver's balance.
 */
export const driverStatements: SyncSource<DriverStatementRow> = {
  key: 'driver_statements',
  name: 'Driver statements',
  service: 'logistics',
  path: '/internal/logistics/accounting/statements',
  events: { 'logistics.statement_status_changed.v1': 5_000 },
  subject: (s) => `Driver statement ${s.statementNo}`,
  async apply(ctx, s) {
    const last = s.payments.at(-1);
    if (s.status === 'PAID' && s.payablePaise > 0 && last === undefined)
      throw new CannotPost('It is marked as paid, but logistics-service has no payment for it');
    const partyId = await ctx.party('DRIVER', s.driverId, s.driverName);
    const key = `drv:${s.id}`;
    ctx.post({
      key,
      type: 'DRIVER',
      no: s.statementNo,
      date: s.date,
      text: `Driver pay for ${s.date}, statement ${s.statementNo}`,
      legs: [
        { account: 'DELIVERY_COST', dr: s.earnedPaise, warehouseId: s.warehouseId },
        { account: 'TDS_PAYABLE', cr: s.tdsPaise, partyId },
        { account: 'DRIVER_PAYABLE', cr: s.earnedPaise - s.tdsPaise, partyId },
      ],
    });
    const keys: string[] = [];
    for (const p of s.payments) {
      const no = p.attempt === 1 ? s.statementNo : `${s.statementNo}/${String(p.attempt)}`;
      const money = (what: 'drvp' | 'drvr', date: string, text: string) => {
        const paise = what === 'drvp' ? p.amountPaise : -p.amountPaise;
        const id = `${what}:${s.id}:${String(p.attempt)}`;
        keys.push(id);
        ctx.post({
          key: id,
          type: 'DRIVER',
          no,
          date,
          text: `${text}, UTR ${p.utr ?? '–'}`,
          legs: [
            { account: 'DRIVER_PAYABLE', dr: paise, partyId },
            { account: p.method === 'RAZORPAYX' ? 'RAZORPAYX' : 'BANK', cr: paise },
          ],
        });
      };
      money('drvp', istDay(new Date(p.paidAt)), `Driver paid, statement ${no}`);
      if (p.returnedOn !== null)
        money('drvr', p.returnedOn, `Driver payment ${no} returned by the bank`);
    }
    await ctx.doc({
      type: 'STATEMENT',
      refId: s.id,
      docNo: s.statementNo,
      docDate: s.date,
      status: s.status,
      partyId,
      partyName: s.driverName,
      section: s.tdsSection,
      warehouseId: s.warehouseId,
      taxablePaise: s.earnedPaise,
      totalPaise: s.earnedPaise - s.tdsPaise,
      lines: [
        ...s.lines.map((l) => ({
          description: l.label,
          qty: l.qty,
          taxablePaise: l.amountPaise,
          totalPaise: l.amountPaise,
        })),
        ...[
          { description: 'Corrections', paise: s.adjustmentsPaise },
          { description: 'TDS', paise: -s.tdsPaise },
        ]
          .filter((l) => l.paise !== 0)
          .map((l) => ({ description: l.description, taxablePaise: l.paise, totalPaise: l.paise })),
      ],
      reference: last?.utr ?? null,
      meta: { keys, tdsPaise: s.tdsPaise },
      postKey: key,
    });
  },
};
