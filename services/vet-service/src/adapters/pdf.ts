import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

/**
 * PDF building blocks for vet documents (consultation summary, prescription, lab report). Always
 * rendered from IMMUTABLE snapshots after commit (never inside a transaction), so the same
 * document renders the same content and the response is cacheable (ETag). A4, standard fonts
 * (Helvetica has no ₹ glyph: money is written "Rs").
 */
const M = 40;
const A4_WIDTH = 595.28;
export const PDF_WIDTH = A4_WIDTH - 2 * M;
const INK = '#111827';
const MUTED = '#6b7280';
const RULE = '#d1d5db';
const BRAND = '#15803d';

const when = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
export const pdfWhen = (iso: string | null | undefined) =>
  iso === null || iso === undefined || iso === '' ? '—' : when.format(new Date(iso));

export const pdfText = (v: unknown): string =>
  v === null || v === undefined || v === ''
    ? '—'
    : typeof v === 'number'
      ? v.toLocaleString('en-IN')
      : typeof v === 'string'
        ? v
        : JSON.stringify(v);

export interface PdfBuilder {
  doc: PDFKit.PDFDocument;
  done: Promise<Buffer>;
  header(kicker: string, title: string, sub: string): void;
  section(title: string): void;
  rows(pairs: readonly [string, unknown][]): void;
  paragraph(text: string, opts?: { muted?: boolean; size?: number }): void;
  qr(url: string, caption: string): Promise<void>;
  footer(text: string): void;
}

export const createPdf = (title: string, at: Date): PdfBuilder => {
  const doc = new PDFDocument({
    size: 'A4',
    margin: M,
    info: {
      Title: title,
      Author: 'FarmX Vet',
      Creator: 'FarmX',
      Producer: 'FarmX',
      CreationDate: at,
      ModDate: at,
    },
  });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    doc.on('error', reject);
  });
  const rule = () => {
    doc
      .moveTo(M, doc.y + 4)
      .lineTo(M + PDF_WIDTH, doc.y + 4)
      .strokeColor(RULE)
      .lineWidth(0.5)
      .stroke();
    doc.moveDown(0.6);
  };
  return {
    doc,
    done,
    header(kicker, heading, sub) {
      doc.font('Helvetica-Bold').fontSize(9).fillColor(BRAND).text(`FarmX Vet / ${kicker}`, M, M);
      doc.moveDown(0.3).font('Helvetica-Bold').fontSize(18).fillColor(INK).text(heading);
      doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(sub);
      rule();
    },
    section(heading) {
      doc.moveDown(0.4).font('Helvetica-Bold').fontSize(11).fillColor(INK).text(heading);
      doc.moveDown(0.2);
    },
    rows(pairs) {
      for (const [k, v] of pairs) {
        const y = doc.y;
        doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(k, M, y, { width: 150 });
        doc
          .font('Helvetica')
          .fontSize(9)
          .fillColor(INK)
          .text(pdfText(v), M + 155, y, { width: PDF_WIDTH - 155 });
        doc.moveDown(0.15);
      }
    },
    paragraph(text, opts = {}) {
      doc
        .font('Helvetica')
        .fontSize(opts.size ?? 9)
        .fillColor(opts.muted === true ? MUTED : INK)
        .text(text, M, doc.y, { width: PDF_WIDTH });
      doc.moveDown(0.3);
    },
    async qr(url, caption) {
      const png = await QRCode.toBuffer(url, { margin: 1, width: 220, errorCorrectionLevel: 'M' });
      const y = doc.y + 6;
      doc.image(png, M, y, { width: 90 });
      doc
        .font('Helvetica')
        .fontSize(8)
        .fillColor(MUTED)
        .text(caption, M + 100, y + 20, { width: PDF_WIDTH - 100 });
      doc.y = y + 96;
    },
    footer(text) {
      rule();
      doc.font('Helvetica').fontSize(7).fillColor(MUTED).text(text, M, doc.y, { width: PDF_WIDTH });
    },
  };
};
