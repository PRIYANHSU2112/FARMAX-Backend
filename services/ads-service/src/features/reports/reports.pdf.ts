import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import PDFDocument from 'pdfkit';

import type { Sheet } from '../../adapters/xlsx.js';

/**
 * A4 landscape PDF of the same sheets the XLSX export holds: one table per sheet, first row bold,
 * rows break across pages. DejaVu Sans has the ₹ sign (same fonts as the invoices).
 */
const require = createRequire(import.meta.url);
const FONT = readFileSync(require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf'));
const FONT_BOLD = readFileSync(require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf'));

const M = 32;
const INK = '#1f2937';
const MUTED = '#6b7280';
const RULE = '#e5e7eb';
const ROW = 15;

export function sheetsPdf(title: string, subtitle: string, sheets: readonly Sheet[], at: Date) {
  const pdf = new PDFDocument({
    size: 'A4',
    layout: 'landscape',
    margin: M,
    info: { Title: title, Creator: 'FarmX', Producer: 'FarmX', CreationDate: at, ModDate: at },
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
  const width = pdf.page.width - 2 * M;
  const bottom = pdf.page.height - M;

  pdf.font('bold').fontSize(15).fillColor(INK).text(title, M, M);
  pdf.font('body').fontSize(9).fillColor(MUTED).text(subtitle);
  for (const sheet of sheets) {
    if (pdf.y + 3 * ROW > bottom) pdf.addPage();
    pdf.moveDown(0.8);
    pdf.font('bold').fontSize(11).fillColor(INK).text(sheet.name, M);
    pdf.moveDown(0.3);
    const cols = Math.max(1, ...sheet.rows.map((r) => r.length));
    const colWidth = width / cols;
    sheet.rows.forEach((row, ri) => {
      if (pdf.y + ROW > bottom) pdf.addPage();
      const y = pdf.y;
      pdf
        .font(ri === 0 ? 'bold' : 'body')
        .fontSize(8)
        .fillColor(INK);
      row.forEach((cell, ci) => {
        pdf.text(cell === null ? '—' : String(cell), M + ci * colWidth, y, {
          width: colWidth - 4,
          height: ROW,
          ellipsis: true,
          lineBreak: false,
          align: ci > 0 && typeof cell === 'number' ? 'right' : 'left',
        });
      });
      pdf
        .moveTo(M, y + ROW - 3)
        .lineTo(M + width, y + ROW - 3)
        .strokeColor(RULE)
        .lineWidth(0.5)
        .stroke();
      pdf.y = y + ROW;
    });
  }
  pdf.end();
  return done;
}
