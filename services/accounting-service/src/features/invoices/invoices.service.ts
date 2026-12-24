import { ValidationError } from '@farmx/common/errors';
import { type Tx, advisoryXactLock } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import { fyStart, istDay } from '../../shared/clock.js';
import { type Gst, gstOf, gstOn, gstr1Section, outputLegs } from '../../shared/gst.js';
import { conflict, found } from '../../shared/helpers.js';
import type { BillChoice, DocumentInput, DocumentLine } from '../documents/index.js';
import type { Leg } from '../ledger/index.js';
import { itemLegs } from '../payments/index.js';

export interface InvoiceInput {
  partyId: string;
  /** Printed on the invoice. */
  buyerAddress: string;
  /** The warehouse that sells: its GSTIN. */
  warehouseId?: string | null;
  /** GST state code; left out = the state of the buyer's GSTIN, else ours. */
  placeOfSupply?: string | null;
  dueOn?: string | null;
  lines: {
    accountId?: string | null;
    description: string;
    hsnSac: string;
    qty?: number;
    amountPaise: number;
    gstRateBp: number;
  }[];
  note?: string | null;
}
export interface CreditInput {
  reason: string;
  /** `line` counts from 1. Left out = everything not credited yet. */
  lines?: { line: number; amountPaise: number }[];
}
export interface ReceivedInput {
  partyId: string;
  receivedOn: string;
  utr: string;
  accountId?: string | null;
  bills: BillChoice[];
  note?: string | null;
}

/** What our own invoices and credit notes keep besides the register columns. */
interface InvoiceMeta {
  docType: 'TAX_INVOICE' | 'BILL_OF_SUPPLY' | 'CREDIT_NOTE';
  address: string;
  /** Income account per line. */
  accounts: string[];
  /** Credit note: value and GST taken off each line of the invoice. */
  credited?: ({ line: number; taxablePaise: number } & Gst)[];
  reason?: string;
}

const add = (rows: readonly Gst[]): Gst => ({
  cgstPaise: rows.reduce((n, r) => n + r.cgstPaise, 0),
  sgstPaise: rows.reduce((n, r) => n + r.sgstPaise, 0),
  igstPaise: rows.reduce((n, r) => n + r.igstPaise, 0),
});

/**
 * Sales outside the shop (scrap, a service to a company): a GST invoice with its own series, and the
 * money that comes in for it. A second person approves each of them.
 */
export class InvoicesService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'vouchersService'
      | 'vouchersRepository'
      | 'documentsRepository'
      | 'documentsService'
      | 'ledgerRepository'
      | 'ledgerService'
      | 'ledgerPosting'
      | 'upstreams'
    >,
  ) {}

  async create(c: Caller, input: InvoiceInput) {
    const gstin = await this.deps.upstreams.gstinOf(input.warehouseId);
    if (gstin === null)
      throw conflict('NO_GSTIN', 'Our GSTIN is not set for this place: an invoice needs it');
    return this.deps.vouchersService.save(c, async (tx) => {
      const party = await this.party(tx, input.partyId);
      const accounts = await this.incomeAccounts(tx, input.lines);
      const today = istDay();
      if (input.dueOn != null && input.dueOn < today)
        throw new ValidationError([{ path: 'dueOn', message: 'The due date is over already' }]);
      const placeOfSupply = input.placeOfSupply ?? (party.gstin ?? gstin).slice(0, 2);
      const interState = placeOfSupply !== gstin.slice(0, 2);
      const lines = input.lines.map((l): DocumentLine & Gst => {
        const gst = gstOn(l.amountPaise, l.gstRateBp, interState);
        return {
          description: l.description,
          hsnSac: l.hsnSac,
          qty: l.qty ?? 1,
          gstRateBp: l.gstRateBp,
          taxablePaise: l.amountPaise,
          ...gst,
          totalPaise: l.amountPaise + gstOf(gst),
        };
      });
      const gst = add(lines);
      const value = lines.reduce((n, l) => n + l.taxablePaise, 0);
      const totalPaise = value + gstOf(gst);
      const legs: Leg[] = [
        { account: 'OTHER_RECEIVABLES', dr: totalPaise, partyId: party.id },
        ...lines.map((l, i) => ({
          account: accounts[i] ?? 'OTHER_INCOME',
          cr: l.taxablePaise,
          warehouseId: input.warehouseId ?? null,
          note: l.description,
        })),
        ...outputLegs(gst, gstin),
      ];
      const meta: InvoiceMeta = {
        docType: gstOf(gst) === 0 ? 'BILL_OF_SUPPLY' : 'TAX_INVOICE',
        address: input.buyerAddress,
        accounts,
      };
      return {
        kind: 'INVOICE',
        entryDate: today,
        narration: input.note ?? `Invoice to ${party.name}: ${lines[0]?.description ?? ''}`,
        lines: await this.deps.ledgerPosting.lines(tx, legs),
        partyId: party.id,
        doc: {
          type: 'OTHER_INVOICE',
          docDate: today,
          dueOn: input.dueOn ?? null,
          partyId: party.id,
          partyName: party.name,
          partyGstin: party.gstin,
          gstin,
          placeOfSupply,
          section: gstr1Section({ ...gst, buyerGstin: party.gstin, totalPaise }),
          warehouseId: input.warehouseId ?? null,
          taxablePaise: value,
          ...gst,
          totalPaise,
          duePaise: -totalPaise,
          lines,
          meta: { ...meta },
        },
      };
    });
  }

  /** Lowers an issued invoice, whole or line by line. What the buyer has not paid yet goes down by itself. */
  async credit(c: Caller, invoiceId: string, input: CreditInput) {
    return this.deps.vouchersService.save(c, async (tx) => {
      // Two credit notes at once must not take off the same rupee twice.
      await advisoryXactLock(tx, `accounting:credit:${invoiceId}`);
      const { invoice, sold, left } = await this.standing(tx, invoiceId);
      const { address, accounts } = invoice.meta as unknown as InvoiceMeta;
      const chosen =
        input.lines ??
        left.flatMap((l, i) => (l.value > 0 ? [{ line: i + 1, amountPaise: l.value }] : []));
      if (chosen.length === 0)
        throw conflict('NOTHING_LEFT', 'This invoice is credited in full already');
      const issues: { path: string; message: string }[] = [];
      const credited = chosen.map(({ line, amountPaise }, i) => {
        const rest = left[line - 1];
        if (rest === undefined || amountPaise > rest.value)
          issues.push({
            path: `lines.${String(i)}.amountPaise`,
            message:
              rest === undefined
                ? 'The invoice has no such line'
                : `Only ₹${(rest.value / 100).toLocaleString('en-IN')} of line ${String(line)} is left`,
          });
        const rate = sold[line - 1]?.gstRateBp ?? 0;
        // The last part takes the rest of the GST, so the parts add up to the invoice.
        const gst =
          rest?.value === amountPaise
            ? rest.gst
            : gstOn(amountPaise, rate, invoice.igstPaise !== 0n);
        return { line, taxablePaise: amountPaise, ...gst };
      });
      if (issues.length > 0) throw new ValidationError(issues);

      const gst = add(credited);
      const value = credited.reduce((n, l) => n + l.taxablePaise, 0);
      const totalPaise = value + gstOf(gst);
      const legs: Leg[] = [
        ...credited.map((l) => ({
          account: accounts[l.line - 1] ?? 'OTHER_INCOME',
          dr: l.taxablePaise,
          warehouseId: invoice.warehouseId,
          note: input.reason,
        })),
        ...outputLegs(gst, invoice.gstin ?? '', -1),
        { account: 'OTHER_RECEIVABLES', cr: totalPaise, partyId: invoice.partyId },
      ];
      const meta: InvoiceMeta = {
        docType: 'CREDIT_NOTE',
        address,
        accounts,
        credited,
        reason: input.reason,
      };
      return {
        kind: 'CREDIT_NOTE',
        entryDate: istDay(),
        narration: `Credit note for ${invoice.docNo}: ${input.reason}`.slice(0, 500),
        lines: await this.deps.ledgerPosting.lines(tx, legs),
        partyId: invoice.partyId ?? undefined,
        reference: invoice.docNo,
        doc: {
          type: 'CREDIT_NOTE',
          docDate: istDay(),
          partyId: invoice.partyId,
          partyName: invoice.partyName,
          partyGstin: invoice.partyGstin,
          gstin: invoice.gstin,
          placeOfSupply: invoice.placeOfSupply,
          section: gstr1Section(
            { ...gst, buyerGstin: invoice.partyGstin, totalPaise: Number(invoice.totalPaise) },
            true,
          ),
          originalRef: invoiceId,
          warehouseId: invoice.warehouseId,
          taxablePaise: value,
          ...gst,
          totalPaise,
          duePaise: totalPaise,
          lines: credited.map(({ line, ...l }) => {
            const of = sold[line - 1];
            return {
              description: of?.description ?? '',
              hsnSac: of?.hsnSac ?? null,
              qty: l.taxablePaise === of?.taxablePaise ? of.qty : 1,
              gstRateBp: of?.gstRateBp,
              ...l,
              totalPaise: l.taxablePaise + gstOf(l),
            };
          }),
          reference: invoice.docNo,
          meta: { ...meta },
        },
      };
    });
  }

  /** The lines a credit note can still lower, and by how much. */
  async creditable(invoiceId: string) {
    const { sold, left } = await this.standing(undefined, invoiceId);
    return sold.flatMap(({ description, hsnSac, taxablePaise }, i) => {
      const leftPaise = left[i]?.value ?? 0;
      return leftPaise > 0
        ? [{ line: i + 1, description, hsnSac: hsnSac ?? null, taxablePaise, leftPaise }]
        : [];
    });
  }

  /** An issued invoice, and what its credit notes (waiting ones too) leave of each line. */
  private async standing(tx: Tx | undefined, invoiceId: string) {
    const [doc, credits] = await Promise.all([
      this.deps.documentsRepository.one(tx, 'OTHER_INVOICE', invoiceId),
      this.deps.vouchersRepository.creditsOf(tx, invoiceId),
    ]);
    const invoice = found(doc, 'Invoice');
    const sold = invoice.lines as unknown as (DocumentLine & Gst)[];
    const before = credits.flatMap(
      (v) => ((v.doc as DocumentInput).meta as unknown as InvoiceMeta).credited ?? [],
    );
    const left = sold.map((l, i) => {
      const gone = before.filter((b) => b.line === i + 1);
      const taxed = add(gone);
      return {
        value: l.taxablePaise - gone.reduce((n, g) => n + g.taxablePaise, 0),
        gst: {
          cgstPaise: l.cgstPaise - taxed.cgstPaise,
          sgstPaise: l.sgstPaise - taxed.sgstPaise,
          igstPaise: l.igstPaise - taxed.igstPaise,
        },
      };
    });
    return { invoice, sold, left };
  }

  /** Money for our invoices, or back from a supplier for a debit note. */
  async received(c: Caller, input: ReceivedInput) {
    return this.deps.vouchersService.save(c, async (tx) => {
      const party = await this.party(tx, input.partyId);
      if (input.receivedOn > istDay())
        throw new ValidationError([
          { path: 'receivedOn', message: 'The day cannot be in the future' },
        ]);
      const utr = input.utr.toUpperCase();
      await advisoryXactLock(tx, `accounting:received:${party.id}`);
      const from = fyStart(input.receivedOn);
      const same = await this.deps.vouchersRepository.sameNumber(tx, {
        kinds: ['RECEIPT'],
        partyId: party.id,
        reference: utr,
        from,
        to: `${String(Number(from.slice(0, 4)) + 1)}-03-31`,
      });
      if (same !== null) throw conflict('UTR_USED', `This UTR is entered already: ${same}`);
      const items = await this.deps.documentsService.chosen(tx, party.id, input.bills);
      const total = -items.reduce((n, i) => n + i.paise, 0);
      if (total <= 0)
        throw new ValidationError([
          { path: 'bills', message: 'We owe them this: make a payment instead' },
        ]);
      const legs: Leg[] = [
        {
          account: await this.deps.ledgerService.moneyAccount(tx, input.accountId),
          dr: total,
        },
        ...itemLegs(items, party.id),
      ];
      return {
        kind: 'RECEIPT',
        entryDate: await this.deps.vouchersService.openDay(tx, input.receivedOn),
        narration: input.note ?? `Received from ${party.name}, UTR ${utr}`,
        lines: await this.deps.ledgerPosting.lines(tx, legs),
        partyId: party.id,
        reference: utr,
        doc: {
          type: 'RECEIPT',
          docDate: input.receivedOn,
          partyId: party.id,
          partyName: party.name,
          partyGstin: party.gstin,
          section: 'OTHER',
          taxablePaise: total,
          totalPaise: total,
          lines: items.map((i) => ({
            description: i.docNo,
            taxablePaise: -i.paise,
            totalPaise: -i.paise,
          })),
          reference: utr,
          meta: { settles: items.map(({ documentId, paise }) => ({ documentId, paise })) },
        },
      };
    });
  }

  private async party(tx: Tx, partyId: string) {
    const [party] = await this.deps.ledgerRepository.parties(tx, [partyId]);
    return found(party ?? null, 'Party');
  }

  /** The income account of each line: chosen, or "Other income". */
  private async incomeAccounts(tx: Tx, lines: InvoiceInput['lines']): Promise<string[]> {
    const other = (await this.deps.ledgerRepository.systemAccounts(tx)).get('OTHER_INCOME') ?? '';
    const ids = lines.map((l) => l.accountId ?? other);
    const income = new Set(
      (await this.deps.ledgerRepository.accounts(tx, [...new Set(ids)]))
        .filter((a) => a.type === 'INCOME')
        .map((a) => a.id),
    );
    const issues = ids.flatMap((id, i) =>
      income.has(id)
        ? []
        : [{ path: `lines.${String(i)}.accountId`, message: 'Choose an income account' }],
    );
    if (issues.length > 0) throw new ValidationError(issues);
    return ids;
  }
}
