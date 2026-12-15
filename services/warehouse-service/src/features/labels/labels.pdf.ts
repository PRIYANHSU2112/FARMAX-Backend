import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

import { type LabelFace, type PrintSettings, sizeOf } from './labels.rules.js';

const PT = 72 / 25.4;
const ymd = (d: Date | null) => (d === null ? '—' : d.toISOString().slice(0, 10));

/**
 * D-74 W7 label sheet: one page per label at the printer's label size. The QR is drawn as
 * vector rows (no PNG per label), so 1,000 labels stay fast. The QR holds the code only.
 */
export function renderLabelsPdf(faces: readonly LabelFace[], s: PrintSettings, title: string): Promise<Buffer> {
  const w = s.widthMm * PT;
  const h = s.heightMm * PT;
  const doc = new PDFDocument({
    size: [w, h],
    margin: 0,
    autoFirstPage: false,
    info: { Title: title, Author: 'FarmX', Creator: 'FarmX', Producer: 'FarmX' },
  });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    doc.on('error', reject);
  });
  for (const f of faces) {
    // D-78: a level may have its own label size (print settings templates).
    const size = sizeOf(s, f.level);
    const fw = size.widthMm * PT;
    const fh = size.heightMm * PT;
    const pad = Math.min(fw, fh) * 0.06;
    const qrSide = fh - 2 * pad;
    const textX = pad * 2 + qrSide;
    const textW = Math.max(10, fw - textX - pad);
    const fs = Math.max(4, Math.min(9, fh / 9));
    doc.addPage({ size: [fw, fh], margin: 0 });
    const qr = QRCode.create(f.code, { errorCorrectionLevel: 'M' });
    const n = qr.modules.size;
    const cell = qrSide / n;
    doc.fillColor('#000000');
    for (let y = 0; y < n; y++) {
      let x = 0;
      while (x < n) {
        if (qr.modules.get(y, x) === 0) {
          x++;
          continue;
        }
        const start = x;
        while (x < n && qr.modules.get(y, x) !== 0) x++;
        doc.rect(pad + start * cell, pad + y * cell, (x - start) * cell, cell);
      }
    }
    doc.fill();
    const lines = [
      f.code,
      f.level === 'UNIT' ? (f.sku ?? '') : `${f.level} · ${f.qty} ${f.uom ?? 'units'}`,
      f.name ?? '',
      f.hideBatch === true ? '' : `Batch ${f.batchNo ?? '—'} · Exp ${ymd(f.expiry)}`,
      f.gs1 ?? '',
      f.extra ?? '',
    ].filter((l) => l !== '');
    doc.font('Helvetica-Bold').fontSize(fs).text(lines[0] ?? '', textX, pad, { width: textW, lineBreak: false, ellipsis: true });
    doc.font('Helvetica').fontSize(fs * 0.85);
    for (const [i, l] of lines.slice(1).entries())
      doc.text(l, textX, pad + fs * 1.3 * (i + 1), { width: textW, lineBreak: false, ellipsis: true });
  }
  if (faces.length === 0) doc.addPage({ size: [w, h], margin: 0 });
  doc.end();
  return done;
}
