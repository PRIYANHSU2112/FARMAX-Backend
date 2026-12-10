import PDFDocument from 'pdfkit';

/**
 * D-74 business documents (GRN, PO, debit note): A4 portrait, header + key facts + one line table
 * + optional totals. Rendered after commit from a snapshot (same input → same bytes apart from
 * the creation date). Standard fonts only, so amounts are written "Rs" (no ₹ glyph).
 */

export interface DocPdf {
  kicker: string;
  title: string;
  subtitle: string;
  facts: readonly [string, string | number | null | undefined][];
  columns: readonly { label: string; width: number; align?: 'left' | 'right' }[];
  rows: readonly (string | number | null | undefined)[][];
  totals?: readonly [string, string][];
  footer?: string;
  at: Date;
}

const M = 36;
const INK = '#111827';
const MUTED = '#6b7280';
const RULE = '#d1d5db';
const BRAND = '#ea580c';

const cell = (v: string | number | null | undefined): string =>
  v === null || v === undefined || v === '' ? '—' : typeof v === 'number' ? v.toLocaleString('en-IN') : v;

export function renderDocPdf(d: DocPdf): Promise<Buffer> {
  const doc = new PDFDocument({
    size: 'A4',
    margin: M,
    info: { Title: d.title, Author: 'FarmX', Creator: 'FarmX', Producer: 'FarmX', CreationDate: d.at },
  });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    doc.on('error', reject);
  });
  const width = doc.page.width - 2 * M;

  doc.font('Helvetica-Bold').fontSize(9).fillColor(BRAND).text(`FarmX / ${d.kicker}`, M, M);
  doc.font('Helvetica-Bold').fontSize(18).fillColor(INK).text(d.title, M, M + 14);
  doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(d.subtitle, M, M + 38, { width });
  let y = M + 62;
  doc.moveTo(M, y).lineTo(M + width, y).strokeColor(RULE).stroke();
  y += 10;
  const half = width / 2;
  d.facts.forEach(([k, v], i) => {
    const x = M + (i % 2) * half;
    if (i % 2 === 0 && i > 0) y += 26;
    doc.font('Helvetica').fontSize(8).fillColor(MUTED).text(k, x, y, { width: half - 8 });
    doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(cell(v), x, y + 10, { width: half - 8 });
  });
  y += 40;

  const head = () => {
    let x = M;
    doc.font('Helvetica-Bold').fontSize(8).fillColor(MUTED);
    for (const c of d.columns) {
      doc.text(c.label, x, y, { width: c.width - 4, align: c.align ?? 'left' });
      x += c.width;
    }
    y += 14;
    doc.moveTo(M, y - 3).lineTo(M + width, y - 3).strokeColor(RULE).stroke();
  };
  head();
  doc.font('Helvetica').fontSize(9).fillColor(INK);
  for (const r of d.rows) {
    if (y > doc.page.height - M - 80) {
      doc.addPage();
      y = M;
      head();
      doc.font('Helvetica').fontSize(9).fillColor(INK);
    }
    let x = M;
    let h = 12;
    d.columns.forEach((c, i) => {
      const t = cell(r[i]);
      h = Math.max(h, doc.heightOfString(t, { width: c.width - 4 }));
      doc.text(t, x, y, { width: c.width - 4, align: c.align ?? 'left' });
      x += c.width;
    });
    y += h + 6;
  }
  if (d.totals !== undefined && d.totals.length > 0) {
    doc.moveTo(M, y).lineTo(M + width, y).strokeColor(RULE).stroke();
    y += 8;
    for (const [k, v] of d.totals) {
      doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(k, M + width - 220, y, { width: 120 });
      doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(v, M + width - 100, y, { width: 100, align: 'right' });
      y += 16;
    }
  }
  if (d.footer !== undefined)
    doc.font('Helvetica').fontSize(8).fillColor(MUTED).text(d.footer, M, doc.page.height - M - 20, { width });
  doc.end();
  return done;
}
