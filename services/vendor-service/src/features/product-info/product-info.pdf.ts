import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import PDFDocument from 'pdfkit';

import { COLUMNS, MAX_ROWS } from './product-info.rules.js';

const require = createRequire(import.meta.url);
const FONT = readFileSync(require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf'));
const FONT_BOLD = readFileSync(require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf'));
const M = 42;
const WIDTH = 595.28 - 2 * M;
const BOTTOM = 841.89 - M;
/** Fixed so the guide is byte-identical until the columns change. */
const ISSUED = new Date('2026-12-15T00:00:00+05:30');

let cached: Promise<Buffer> | null = null;

/** #42 Listing Guide: what each template column means, which are required, and an example. */
export function listingGuidePdf(): Promise<Buffer> {
  cached ??= new Promise<Buffer>((resolve, reject) => {
    const pdf = new PDFDocument({ size: 'A4', margin: M, info: { Title: 'FarmX Listing Guide', Creator: 'FarmX', Producer: 'FarmX', CreationDate: ISSUED, ModDate: ISSUED } });
    pdf.registerFont('body', FONT);
    pdf.registerFont('bold', FONT_BOLD);
    const chunks: Buffer[] = [];
    pdf.on('data', (c: Buffer) => {
      chunks.push(c);
    });
    pdf.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    pdf.on('error', reject);

    pdf.font('bold').fontSize(18).text('FarmX Listing Guide');
    pdf.moveDown(0.4);
    pdf
      .font('body')
      .fontSize(10)
      .text(
        `Fill one row per pack size in the product template (CSV or XLSX, at most 2 MB and ${String(MAX_ROWS)} rows). ` +
          'Keep the first row as the column names. Price columns are ignored: FarmX sets every price. ' +
          'Rows with errors wait until you fix them in the portal; good rows go to FarmX for review, and the catalogue team builds the listing.',
        { width: WIDTH },
      );
    pdf.moveDown(0.8);
    const cols = [150, 60, WIDTH - 150 - 60 - 130, 130];
    const heads = ['Column', 'Required', 'Rule', 'Example'];
    const row = (cells: string[], bold: boolean) => {
      pdf.font(bold ? 'bold' : 'body').fontSize(9);
      const h = Math.max(...cells.map((c, i) => pdf.heightOfString(c, { width: (cols[i] ?? 60) - 6 }))) + 6;
      if (pdf.y + h > BOTTOM) pdf.addPage();
      const y = pdf.y;
      let x = M;
      cells.forEach((c, i) => {
        pdf.text(c, x + 3, y + 3, { width: (cols[i] ?? 60) - 6 });
        x += cols[i] ?? 60;
      });
      pdf
        .moveTo(M, y + h)
        .lineTo(M + WIDTH, y + h)
        .strokeColor('#dddddd')
        .stroke();
      pdf.x = M;
      pdf.y = y + h;
    };
    row(heads, true);
    for (const c of COLUMNS) row([c.header, c.required ? 'Yes' : 'No', c.rule, c.example], false);
    pdf.moveDown(1);
    pdf.font('body').fontSize(9).fillColor('#555555').text('Values must not start with =, + or @ (spreadsheet formulas are not accepted).', M, pdf.y, { width: WIDTH });
    pdf.end();
  });
  return cached;
}
