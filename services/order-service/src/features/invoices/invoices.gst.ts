import { createHash } from 'node:crypto';

import { STATE_NAMES, isValidGstin, isValidHsn } from './invoices.tax-ids.js';
import { amountInWords } from './invoices.words.js';
import type {
  ActiveInvoice,
  AlreadyInvoiced,
  CreditDraft,
  CreditLines,
  DraftLine,
  HsnSummaryRow,
  InvoiceDraft,
  InvoiceOrderFacts,
  Issue,
  SellerInfo,
  ShipmentRequest,
  Totals,
} from './invoices.types.js';

/**
 * Fingerprint of what a shipment dispatches: sorted `orderLineNo:qty` pairs, SHA-256, first 16
 * hex characters. warehouse-service computes the SAME value (shared test vector in both suites)
 * and re-checks it under the shipment row lock at gate-out, so goods and invoice always match.
 * Lines with qty 0 are ignored (nothing dispatched).
 */
export const linesHash = (lines: readonly { lineNo: number; qty: number }[]): string =>
  createHash('sha256')
    .update(
      lines
        .filter((l) => l.qty > 0)
        .map((l) => [l.lineNo, l.qty] as const)
        .sort((a, b) => a[0] - b[0])
        .map(([n, q]) => `${String(n)}:${String(q)}`)
        .join(','),
    )
    .digest('hex')
    .slice(0, 16);

/**
 * Last instant a credit note may be issued against an invoice of financial year `fy` (CGST Act
 * s.34(2)): 30 November following the end of that financial year, 23:59:59.999 IST.
 * "2627" (Apr 2026 – Mar 2027) → 2027-11-30 23:59:59.999 IST.
 */
export const creditNoteDeadline = (fy: string): Date => {
  const endYear = 2000 + Number(fy.slice(2, 4));
  return new Date(Date.UTC(endYear, 10, 30, 18, 29, 59, 999));
};

/**
 * Pure invoice builder (no I/O). The order already carries GST computed half-up per line on the
 * discounted value (D-31); an invoice never re-prices, it BILLS a share of each order line.
 *
 * Share of a line for this shipment = cumulative(before + k) − cumulative(before), where
 * cumulative(n) = round_half_up(lineAmount × n / orderedQty). Every component uses the same rule,
 * so all shipments of a line add up to the order line EXACTLY (no stored running totals, no
 * drift), whatever the split; units cancelled before dispatch are simply never billed.
 * Freight is billed in full on the first invoice of the order.
 *
 * D-80 phase 7: CGST + SGST or IGST follows the state of the warehouse THIS shipment leaves from,
 * not the split shown at checkout. The total never changes: CGST = SGST = half, IGST = 2 × half
 * (pricing `gstFor`), and the shares are taken on the half, so a line shipped from two states still
 * adds up exactly.
 */

const INVOICEABLE = new Set([
  'CONFIRMED',
  'IN_FULFILMENT',
  'PARTIALLY_DELIVERED',
  'DELIVERED',
  'COMPLETED',
]);

/** round_half_up(amount × n / d) in exact integer arithmetic (amount ≥ 0, 0 ≤ n ≤ d, d > 0). */
export const cumulative = (amount: bigint, n: number, d: number): bigint =>
  (amount * BigInt(n) * 2n + BigInt(d)) / (BigInt(d) * 2n);

const share = (amount: bigint, before: number, k: number, qty: number): bigint =>
  cumulative(amount, before + k, qty) - cumulative(amount, before, qty);

interface Tax {
  cgstPaise: bigint;
  sgstPaise: bigint;
  igstPaise: bigint;
}
const taxOf = (t: Tax) => t.cgstPaise + t.sgstPaise + t.igstPaise;

/** The tax of units `before + 1 … before + k` of an amount taxed as `t`, for this supply type. */
const taxShare = (t: Tax, intra: boolean, before: number, k: number, qty: number): Tax => {
  // Odd = an IGST rounded as one amount (orders before D-80): never split, see the issue below.
  if (taxOf(t) % 2n !== 0n)
    return { cgstPaise: 0n, sgstPaise: 0n, igstPaise: share(t.igstPaise, before, k, qty) };
  const half = share(taxOf(t) / 2n, before, k, qty);
  return intra
    ? { cgstPaise: half, sgstPaise: half, igstPaise: 0n }
    : { cgstPaise: 0n, sgstPaise: 0n, igstPaise: 2n * half };
};

export function buildInvoice(
  facts: InvoiceOrderFacts,
  already: AlreadyInvoiced,
  shipment: ShipmentRequest,
  seller: SellerInfo,
): { draft: InvoiceDraft | null; issues: Issue[] } {
  const issues: Issue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });

  // ── Parties ──
  if (!INVOICEABLE.has(facts.status))
    add('order.status', `order is ${facts.status}; only CONFIRMED orders are invoiced`);
  if (seller.gstin === null || seller.legalName === null || seller.address === null)
    add('seller', 'seller GSTIN, legal name and address must be configured');
  else if (!isValidGstin(seller.gstin)) add('seller.gstin', 'invalid GSTIN (format or checksum)');
  else if (seller.gstin.slice(0, 2) !== seller.stateCode)
    add(
      'seller.stateCode',
      `the goods leave from state ${seller.stateCode} but the GSTIN is of ${seller.gstin.slice(0, 2)}; add the GSTIN of that state to the warehouse`,
    );
  else if (seller.companyPan !== undefined && seller.gstin.slice(2, 12) !== seller.companyPan)
    add('seller.gstin', "the warehouse's GSTIN belongs to another PAN than the company's");
  const buyerGstin = facts.billing.gstin;
  if (buyerGstin !== null && !isValidGstin(buyerGstin))
    add('buyer.gstin', 'invalid GSTIN (format or checksum)');
  const pos = facts.billing.placeOfSupply;
  if (STATE_NAMES[pos] === undefined) add('buyer.placeOfSupply', `unknown state code "${pos}"`);
  const supplyType = pos === seller.stateCode ? 'INTRA' : 'INTER';
  const intra = supplyType === 'INTRA';

  // ── Lines ──
  if (shipment.lines.length === 0) add('shipment.lines', 'nothing to invoice');
  const seen = new Set<number>();
  const lines: DraftLine[] = [];
  for (const [i, req] of shipment.lines.entries()) {
    const path = `shipment.lines[${String(i)}]`;
    const line = facts.lines.find((l) => l.lineNo === req.lineNo);
    if (seen.has(req.lineNo)) add(path, `line ${String(req.lineNo)} appears twice`);
    seen.add(req.lineNo);
    if (line === undefined) {
      add(path, `order has no line ${String(req.lineNo)}`);
      continue;
    }
    const before = already.qtyByLine.get(line.lineNo) ?? 0;
    const open = line.qty - line.cancelledQty - before;
    if (!Number.isInteger(req.qty) || req.qty < 1 || req.qty > open) {
      add(path, `qty must be 1..${String(Math.max(open, 0))} for line ${String(line.lineNo)}`);
      continue;
    }
    if (!isValidHsn(line.hsnCode)) add(`${path}.hsn`, `invalid HSN "${line.hsnCode}"`);
    if (intra && taxOf(line) % 2n !== 0n)
      add(`${path}.tax`, 'order line tax does not match the supply type');
    const gross = share(line.grossPaise, before, req.qty, line.qty);
    const taxable = share(line.taxablePaise, before, req.qty, line.qty);
    const tax = taxShare(line, intra, before, req.qty, line.qty);
    lines.push({
      lineNo: lines.length + 1,
      kind: 'GOODS',
      orderLineNo: line.lineNo,
      variantId: line.variantId,
      sku: line.sku,
      description: line.name,
      hsnSac: line.hsnCode,
      qty: req.qty,
      unitPricePaise: line.unitPricePaise,
      grossPaise: gross,
      discountPaise: gross - taxable,
      taxablePaise: taxable,
      gstRateBp: line.gstRateBp,
      ...tax,
      totalPaise: taxable + taxOf(tax),
    });
  }

  // ── Freight: in full on the first invoice ──
  const f = facts.freight;
  if (f !== null && f.taxablePaise > 0n && !already.freightInvoiced && lines.length > 0) {
    if (!isValidHsn(f.sac)) add('freight.sac', `invalid SAC "${f.sac}"`);
    if (intra && taxOf(f) % 2n !== 0n)
      add('freight.tax', 'freight tax does not match the supply type');
    const tax = taxShare(f, intra, 0, 1, 1);
    lines.push({
      lineNo: lines.length + 1,
      kind: 'FREIGHT',
      orderLineNo: null,
      variantId: null,
      sku: null,
      description: 'Freight / delivery charges',
      hsnSac: f.sac,
      qty: 1,
      unitPricePaise: f.taxablePaise,
      grossPaise: f.taxablePaise,
      discountPaise: 0n,
      taxablePaise: f.taxablePaise,
      gstRateBp: f.gstRateBp,
      ...tax,
      totalPaise: f.taxablePaise + taxOf(tax),
    });
  }

  const totals = totalsOf(lines);
  if (lines.length > 0 && totals.grandTotalPaise <= 0n)
    add('totals.grandTotal', 'invoice total must be positive');
  if (issues.length > 0) return { draft: null, issues };

  const docType = lines.every((l) => l.gstRateBp === 0) ? 'BILL_OF_SUPPLY' : 'TAX_INVOICE';
  return {
    draft: {
      docType,
      supplyType,
      gstr1Section:
        buyerGstin !== null
          ? 'B2B'
          : supplyType === 'INTER' && totals.grandTotalPaise > seller.b2clThresholdPaise
            ? 'B2CL'
            : 'B2CS',
      lines,
      hsnSummary: hsnSummary(lines),
      totals,
      amountInWords: amountInWords(totals.grandTotalPaise),
    },
    issues,
  };
}

/**
 * Pure credit-note builder (no I/O). Credits a share of each INVOICE line with the same
 * cumulative rule as the invoice itself:
 *   credit(k) = cumulative(lineAmount, c + k, invoicedQty) − cumulative(lineAmount, c, invoicedQty)
 * where c = units already credited on that line. Every component (gross, taxable, CGST, SGST,
 * IGST) uses it, so however a line is credited (one note or many), the notes add up to the
 * invoice line EXACTLY when it is fully credited: zero paise drift, never more than invoiced.
 * Supply type and tax split come from the invoice line (never recomputed). Freight is credited
 * only by `'ALL'` (a full void / remainder credit).
 */
export function buildCreditNote(
  invoice: Pick<ActiveInvoice, 'lines' | 'creditedQty' | 'buyerGstin' | 'snapshot'>,
  request: CreditLines,
): { draft: CreditDraft | null; issues: Issue[] } {
  const issues: Issue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });
  const lines: DraftLine[] = [];

  const credit = (inv: (typeof invoice.lines)[number], k: number) => {
    const done = invoice.creditedQty.get(inv.lineNo) ?? 0;
    const part = (amount: bigint) =>
      cumulative(amount, done + k, inv.qty) - cumulative(amount, done, inv.qty);
    const gross = part(inv.grossPaise);
    const taxable = part(inv.taxablePaise);
    const cgst = part(inv.cgstPaise);
    const sgst = part(inv.sgstPaise);
    const igst = part(inv.igstPaise);
    lines.push({
      lineNo: lines.length + 1,
      kind: inv.kind,
      orderLineNo: inv.orderLineNo,
      variantId: inv.variantId,
      sku: inv.sku,
      description: inv.description,
      hsnSac: inv.hsnSac,
      qty: k,
      unitPricePaise: inv.unitPricePaise,
      grossPaise: gross,
      discountPaise: gross - taxable,
      taxablePaise: taxable,
      gstRateBp: inv.gstRateBp,
      cgstPaise: cgst,
      sgstPaise: sgst,
      igstPaise: igst,
      totalPaise: taxable + cgst + sgst + igst,
    });
  };

  if (request === 'ALL') {
    for (const inv of invoice.lines) {
      const open = inv.qty - (invoice.creditedQty.get(inv.lineNo) ?? 0);
      if (open > 0) credit(inv, open);
    }
    if (lines.length === 0) add('invoice', 'the invoice is already fully credited');
  } else {
    if (request.length === 0) add('lines', 'nothing to credit');
    const seen = new Set<number>();
    for (const [i, req] of request.entries()) {
      const path = `lines[${String(i)}]`;
      if (seen.has(req.orderLineNo)) add(path, `order line ${String(req.orderLineNo)} twice`);
      seen.add(req.orderLineNo);
      const inv = invoice.lines.find(
        (l) => l.kind === 'GOODS' && l.orderLineNo === req.orderLineNo,
      );
      if (inv === undefined) {
        add(path, `the invoice does not bill order line ${String(req.orderLineNo)}`);
        continue;
      }
      const open = inv.qty - (invoice.creditedQty.get(inv.lineNo) ?? 0);
      if (!Number.isInteger(req.qty) || req.qty < 1 || req.qty > open) {
        add(
          path,
          `qty must be 1..${String(Math.max(open, 0))} for order line ${String(req.orderLineNo)}`,
        );
        continue;
      }
      credit(inv, req.qty);
    }
  }
  if (issues.length > 0) return { draft: null, issues };

  const after = new Map(invoice.creditedQty);
  for (const l of lines) {
    const inv = invoice.lines.find((x) =>
      l.kind === 'FREIGHT' ? x.kind === 'FREIGHT' : x.orderLineNo === l.orderLineNo,
    );
    if (inv !== undefined) after.set(inv.lineNo, (after.get(inv.lineNo) ?? 0) + l.qty);
  }
  const fullyCredited = invoice.lines.every((l) => (after.get(l.lineNo) ?? 0) >= l.qty);
  const totals = totalsOf(lines);
  const section = invoice.snapshot.document.gstr1Section;
  return {
    draft: {
      lines,
      hsnSummary: hsnSummary(lines),
      totals,
      amountInWords: amountInWords(totals.grandTotalPaise),
      gstr1Section: invoice.buyerGstin !== null ? 'CDNR' : section === 'B2CL' ? 'CDNUR' : 'B2CS',
      fullyCredited,
    },
    issues,
  };
}

/** Header = Σ lines (no rupee round-off: the buyer paid the exact paise total). */
export const totalsOf = (lines: readonly DraftLine[]): Totals => {
  const sum = (pick: (l: DraftLine) => bigint) => lines.reduce((acc, l) => acc + pick(l), 0n);
  const taxable = sum((l) => l.taxablePaise);
  const cgst = sum((l) => l.cgstPaise);
  const sgst = sum((l) => l.sgstPaise);
  const igst = sum((l) => l.igstPaise);
  return {
    taxablePaise: taxable,
    cgstPaise: cgst,
    sgstPaise: sgst,
    igstPaise: igst,
    totalTaxPaise: cgst + sgst + igst,
    roundOffPaise: 0n,
    grandTotalPaise: taxable + cgst + sgst + igst,
  };
};

/** HSN / SAC × rate summary (sums of already-rounded line amounts; never re-rounded). */
export const hsnSummary = (lines: readonly DraftLine[]): HsnSummaryRow[] => {
  const rows = new Map<string, HsnSummaryRow>();
  for (const l of lines) {
    const key = `${l.hsnSac}|${String(l.gstRateBp)}`;
    const row = rows.get(key) ?? {
      hsnSac: l.hsnSac,
      gstRateBp: l.gstRateBp,
      qty: 0,
      taxablePaise: 0n,
      cgstPaise: 0n,
      sgstPaise: 0n,
      igstPaise: 0n,
    };
    row.qty += l.qty;
    row.taxablePaise += l.taxablePaise;
    row.cgstPaise += l.cgstPaise;
    row.sgstPaise += l.sgstPaise;
    row.igstPaise += l.igstPaise;
    rows.set(key, row);
  }
  return [...rows.values()];
};
