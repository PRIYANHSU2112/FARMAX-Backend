import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import PDFDocument from 'pdfkit';

import type { InvoiceView } from './invoices.service.js';
import { amountInWords } from './invoices.words.js';

/**
 * A4 GST document of an ad booking from the stored row only (layout follows order-service
 * invoices.pdf.ts). Deterministic: PDF dates are the issue time. DejaVu Sans has the ₹ sign.
 */
const require = createRequire(import.meta.url);
const FONT = readFileSync(require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf'));
const FONT_BOLD = readFileSync(require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf'));

const M = 36;
const WIDTH = 595.28 - 2 * M;
const INK = '#1f2937';
const MUTED = '#6b7280';
const RULE = '#d1d5db';

const format = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const money = (amount: string) => `₹${format.format(Number(amount))}`;
const day = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' });

export interface Seller {
  legalName: string;
  gstin: string | null;
  address: string | null;
  stateCode: string;
}

const addressLines = (a: Record<string, unknown>): string[] =>
  [
    [a.line1, a.line2].filter((v) => typeof v === 'string' && v !== '').join(', '),
    [a.city, a.district].filter((v) => typeof v === 'string' && v !== '').join(', '),
    [a.state, a.pinCode].filter((v) => typeof v === 'string' && v !== '').join(' '),
  ].filter((l) => l !== '');

const TITLE: Record<InvoiceView['kind'], string> = {
  INVOICE: 'TAX INVOICE',
  CREDIT_NOTE: 'CREDIT NOTE',
  RECEIPT_VOUCHER: 'RECEIPT VOUCHER',
  REFUND_VOUCHER: 'REFUND VOUCHER',
};

export function renderAdInvoicePdf(
  doc: InvoiceView,
  seller: Seller,
  originalNumber: string | null,
): Promise<Buffer> {
  const at = new Date(doc.issuedAt);
  const title = TITLE[doc.kind];
  const pdf = new PDFDocument({
    size: 'A4',
    margin: M,
    info: {
      Title: `${title} ${doc.number}`,
      Author: seller.legalName,
      Creator: 'FarmX',
      Producer: 'FarmX',
      CreationDate: at,
      ModDate: at,
    },
  });
  pdf.registerFont('body', FONT);
  pdf.registerFont('bold', FONT_BOLD);
  const chunks: Buffer[] = [];
  pdf.on('data', (c: Buffer) => {
    chunks.push(c);
  });
  const done = new Promise<Buffer>((resolve, reject) => {
    pdf.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    pdf.on('error', reject);
  });

  pdf.font('bold').fontSize(16).fillColor(INK).text(title, M, M);
  pdf.font('body').fontSize(9).fillColor(MUTED);
  pdf.text(`No. ${doc.number} · Date ${day.format(at)} · FY ${doc.fy}`);
  if (originalNumber !== null)
    pdf.text(`Against invoice ${originalNumber} · Reason ${doc.reason ?? '—'}`);
  pdf.moveDown();

  const top = pdf.y;
  const col = WIDTH / 2 - 8;
  pdf.font('bold').fontSize(9).fillColor(INK).text('Supplier', M, top, { width: col });
  pdf
    .font('body')
    .text(
      [
        seller.legalName,
        seller.address ?? '',
        `GSTIN ${seller.gstin ?? '—'} · State ${seller.stateCode}`,
      ]
        .filter((l) => l !== '')
        .join('\n'),
      { width: col },
    );
  const left = pdf.y;
  pdf.font('bold').text('Recipient', M + col + 16, top, { width: col });
  pdf
    .font('body')
    .text(
      [
        doc.buyer.legalName,
        ...addressLines(doc.buyer.address),
        `GSTIN ${doc.buyer.gstin ?? 'Unregistered'} · State ${doc.buyer.stateCode}`,
        `Place of supply ${doc.placeOfSupply}`,
      ].join('\n'),
      { width: col },
    );
  pdf.y = Math.max(left, pdf.y) + 12;

  const row = (label: string, value: string, bold = false) => {
    const y = pdf.y;
    pdf
      .font(bold ? 'bold' : 'body')
      .fontSize(9)
      .fillColor(INK);
    pdf.text(label, M, y, { width: WIDTH - 120 });
    pdf.text(value, M + WIDTH - 120, y, { width: 120, align: 'right' });
    pdf.moveDown(0.3);
  };
  pdf
    .moveTo(M, pdf.y)
    .lineTo(M + WIDTH, pdf.y)
    .strokeColor(RULE)
    .stroke();
  pdf.moveDown(0.4);
  row(`Description (SAC ${doc.sac})`, 'Amount', true);
  for (const line of doc.lines)
    row(
      line.quantity > 1 ? `${line.label} × ${String(line.quantity)}` : line.label,
      money((line.amountPaise / 100).toFixed(2)),
    );
  pdf
    .moveTo(M, pdf.y)
    .lineTo(M + WIDTH, pdf.y)
    .strokeColor(RULE)
    .stroke();
  pdf.moveDown(0.4);
  if (doc.kind === 'INVOICE') {
    row('Subtotal', money(doc.subtotal));
    if (doc.discount !== '0.00')
      row('Discounts (launch partner, wallet bonus)', `−${money(doc.discount)}`);
  }
  row('Taxable value', money(doc.taxable));
  if (doc.igst === '0.00') {
    row('CGST 9%', money(doc.cgst));
    row('SGST 9%', money(doc.sgst));
  } else row('IGST 18%', money(doc.igst));
  row('Total', money(doc.total), true);
  if (doc.gstPaidBefore !== '0.00')
    row(
      doc.kind === 'INVOICE'
        ? 'GST already paid on ad wallet top-ups'
        : 'GST back in the ad wallet as already paid',
      money(doc.gstPaidBefore),
    );
  pdf.moveDown(0.5);
  pdf.font('body').fontSize(8).fillColor(MUTED);
  pdf.text(`Amount in words: ${amountInWords(BigInt(doc.totalPaise))}`, M, pdf.y, { width: WIDTH });
  pdf.text('Advertising services. This is a computer-generated document.', { width: WIDTH });
  pdf.end();
  return done;
}
