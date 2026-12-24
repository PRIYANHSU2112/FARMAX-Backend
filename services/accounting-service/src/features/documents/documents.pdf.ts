import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { STATE_NAMES, amountInWords } from '@farmx/common/gst';
import PDFDocument from 'pdfkit';

import type { DocumentLine, DocumentRow } from './documents.repository.js';

/**
 * A4 GST document from the register row only, so it prints the same every time. Vet and lab services,
 * other sales and their credit notes (orders and ads have their own in order-service / ads-service).
 */
const require = createRequire(import.meta.url);
// DejaVu Sans has the ₹ sign; the standard PDF fonts do not.
const FONT = readFileSync(require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf'));
const FONT_BOLD = readFileSync(require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf'));

const M = 36;
const WIDTH = 595.28 - 2 * M;
const BOTTOM = 841.89 - M - 40;
const INK = '#1f2937';
const MUTED = '#6b7280';
const RULE = '#d1d5db';

const rupees = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const money = (paise: number) => `₹${rupees.format(paise / 100)}`;
const day = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'UTC' });
const state = (code: string | null) =>
  code === null ? '—' : `${STATE_NAMES[code] ?? 'State'} (${code})`;

export interface Seller {
  legalName: string;
  address: string | null;
}

const COLUMNS: { label: string; width: number; cell: (l: DocumentLine) => string }[] = [
  { label: 'Description', width: 158, cell: (l) => l.description },
  { label: 'HSN/SAC', width: 56, cell: (l) => l.hsnSac ?? '—' },
  { label: 'Qty', width: 35, cell: (l) => String(l.qty ?? 1) },
  { label: 'Value', width: 78, cell: (l) => money(l.taxablePaise) },
  { label: 'Rate', width: 38, cell: (l) => `${String((l.gstRateBp ?? 0) / 100)}%` },
  {
    label: 'GST',
    width: 74,
    cell: (l) => money((l.cgstPaise ?? 0) + (l.sgstPaise ?? 0) + (l.igstPaise ?? 0)),
  },
  { label: 'Total', width: 84, cell: (l) => money(l.totalPaise) },
];

export function renderDocumentPdf(
  d: DocumentRow,
  seller: Seller,
  original: Pick<DocumentRow, 'docNo' | 'docDate'> | null,
): Promise<Buffer> {
  const meta = d.meta as { docType?: string; address?: string; reason?: string };
  const title =
    d.type === 'CREDIT_NOTE'
      ? 'CREDIT NOTE'
      : meta.docType === 'BILL_OF_SUPPLY'
        ? 'BILL OF SUPPLY'
        : 'TAX INVOICE';
  const pdf = new PDFDocument({
    size: 'A4',
    margin: M,
    info: {
      Title: `${title} ${d.docNo}`,
      Author: seller.legalName,
      Creator: 'FarmX',
      Producer: 'FarmX',
      CreationDate: d.docDate,
      ModDate: d.docDate,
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
  const rule = () => {
    pdf
      .moveTo(M, pdf.y)
      .lineTo(M + WIDTH, pdf.y)
      .strokeColor(RULE)
      .stroke();
    pdf.moveDown(0.4);
  };

  pdf.font('bold').fontSize(16).fillColor(INK).text(title, M, M);
  pdf.font('body').fontSize(9).fillColor(MUTED);
  pdf.text(`No. ${d.docNo} · Date ${day.format(d.docDate)}`);
  if (original !== null)
    pdf.text(`Against invoice ${original.docNo} of ${day.format(original.docDate)}`);
  if (meta.reason !== undefined) pdf.text(`Reason: ${meta.reason}`);
  pdf.moveDown();

  const top = pdf.y;
  const col = WIDTH / 2 - 8;
  const side = (label: string, x: number, lines: (string | null | undefined)[]): number => {
    pdf.font('bold').fontSize(9).fillColor(INK).text(label, x, top, { width: col });
    pdf.font('body').text(lines.filter(Boolean).join('\n'), { width: col });
    return pdf.y;
  };
  const left = side('Supplier', M, [
    seller.legalName,
    seller.address,
    `GSTIN ${d.gstin ?? '—'}`,
    `State ${state(d.gstin?.slice(0, 2) ?? null)}`,
  ]);
  const right = side('Recipient', M + col + 16, [
    d.partyName ?? 'Customer',
    meta.address,
    `GSTIN ${d.partyGstin ?? 'Unregistered'}`,
    `Place of supply ${state(d.placeOfSupply)}`,
    d.reference === null || original !== null ? null : `Reference ${d.reference}`,
  ]);
  pdf.y = Math.max(left, right) + 12;
  rule();

  const row = (cells: string[], bold = false) => {
    const y = pdf.y;
    let x = M;
    let end = y;
    pdf
      .font(bold ? 'bold' : 'body')
      .fontSize(8.5)
      .fillColor(INK);
    cells.forEach((text, i) => {
      const { width } = COLUMNS[i] ?? { width: 0 };
      pdf.text(text, x, y, { width: width - 4, align: i < 2 ? 'left' : 'right' });
      end = Math.max(end, pdf.y);
      x += width;
    });
    pdf.y = end + 4;
  };
  const head = () => {
    row(
      COLUMNS.map((c) => c.label),
      true,
    );
    rule();
  };
  head();
  for (const l of d.lines as unknown as DocumentLine[]) {
    if (pdf.y > BOTTOM - 40) {
      pdf.addPage();
      head();
    }
    row(COLUMNS.map((c) => c.cell(l)));
  }
  if (pdf.y > BOTTOM - 130) pdf.addPage();
  rule();

  const total = (label: string, paise: bigint, bold = false) => {
    const y = pdf.y;
    pdf
      .font(bold ? 'bold' : 'body')
      .fontSize(9)
      .fillColor(INK);
    pdf.text(label, M, y, { width: WIDTH - 120, align: 'right' });
    pdf.text(money(Number(paise)), M + WIDTH - 110, y, { width: 110, align: 'right' });
    pdf.moveDown(0.3);
  };
  total('Taxable value', d.taxablePaise);
  if (d.igstPaise !== 0n) total('IGST', d.igstPaise);
  else {
    total('CGST', d.cgstPaise);
    total('SGST', d.sgstPaise);
  }
  total('Total', d.totalPaise, true);
  pdf.moveDown(0.5);
  pdf.font('body').fontSize(8).fillColor(MUTED);
  pdf.text(`Amount in words: ${amountInWords(d.totalPaise)}`, M, pdf.y, { width: WIDTH });
  pdf.text('Reverse charge: No. This is a computer-generated document.', { width: WIDTH });
  pdf.end();
  return done;
}
