import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import PDFDocument from 'pdfkit';

import type { Clause, Rate } from './agreements.rules.js';

const require = createRequire(import.meta.url);
const FONT = readFileSync(require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf'));
const FONT_BOLD = readFileSync(require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf'));
const M = 42;
const WIDTH = 595.28 - 2 * M;
const BOTTOM = 841.89 - M - 30;
const dayFmt = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' });
const timeFmt = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' });
const day = (d: string) => dayFmt.format(new Date(`${d}T00:00:00+05:30`));

export interface AgreementPdfInput {
  agreementNo: string;
  kind: string;
  title: string;
  status: string;
  termStart: string;
  termEnd: string;
  renewalDate: string | null;
  clauses: readonly Clause[];
  rates: readonly Rate[];
  contentSha256: string | null;
  /** PDF creation date: the send time (or draft creation) so the same agreement always renders the same. */
  issuedAt: Date;
  accepted: { name: string | null; at: Date; phone: string | null } | null;
  countersignedAt: Date | null;
}

/**
 * A4 agreement from the frozen content only (deterministic). The acceptance block records the
 * OTP-confirmed acceptance (who, when, masked mobile) and the content SHA-256 it was bound to.
 */
export function renderAgreementPdf(a: AgreementPdfInput): Promise<Buffer> {
  const pdf = new PDFDocument({
    size: 'A4',
    margin: M,
    info: { Title: `${a.agreementNo} ${a.title}`, Creator: 'FarmX', Producer: 'FarmX', CreationDate: a.issuedAt, ModDate: a.issuedAt },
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
  const gap = (lines = 0.6) => pdf.moveDown(lines);
  const room = (h: number) => {
    if (pdf.y + h > BOTTOM) pdf.addPage();
  };

  if (a.status === 'DRAFT') pdf.font('bold').fontSize(9).fillColor('#b45309').text('DRAFT · NOT SENT TO THE VENDOR', M, M);
  pdf.font('bold').fontSize(16).fillColor('#1f2937').text(a.title, M);
  pdf.font('body').fontSize(9).fillColor('#6b7280');
  pdf.text(`${a.agreementNo} · ${a.kind.charAt(0)}${a.kind.slice(1).toLowerCase()} agreement`);
  pdf.text(`Term ${day(a.termStart)} – ${day(a.termEnd)}${a.renewalDate === null ? '' : ` · renewal ${day(a.renewalDate)}`}`);
  gap();

  for (const c of a.clauses) {
    room(40);
    pdf.font('bold').fontSize(10).fillColor(c.risk ? '#b45309' : '#1f2937').text(`${c.risk ? '⚠ ' : ''}${c.heading}`, M, pdf.y, { width: WIDTH });
    pdf.font('body').fontSize(9).fillColor('#1f2937').text(c.text, M, pdf.y, { width: WIDTH, align: 'justify' });
    gap();
  }

  if (a.rates.length > 0) {
    room(40);
    pdf.font('bold').fontSize(10).fillColor('#1f2937').text('Effective-dated rates', M);
    gap(0.3);
    const cols = [
      { w: WIDTH - 300, k: 'Item' },
      { w: 90, k: 'Rate (₹)' },
      { w: 60, k: 'Unit' },
      { w: 75, k: 'From' },
      { w: 75, k: 'Until' },
    ];
    const row = (cells: string[], bold = false) => {
      room(14);
      const y = pdf.y;
      let x = M;
      pdf.font(bold ? 'bold' : 'body').fontSize(8).fillColor('#1f2937');
      cells.forEach((cell, i) => {
        const col = cols[i] ?? { w: 60 };
        pdf.text(cell, x, y, { width: col.w - 4, align: i === 1 ? 'right' : 'left', lineBreak: false, ellipsis: true });
        x += col.w;
      });
      pdf.y = y + 13;
    };
    row(
      cols.map((c) => c.k),
      true,
    );
    for (const r of a.rates) row([r.item, r.rate, r.unit, day(r.effectiveFrom), r.effectiveTo === null ? 'Open' : day(r.effectiveTo)]);
    gap();
  }

  room(90);
  pdf.font('bold').fontSize(10).fillColor('#1f2937').text('Acceptance', M);
  pdf.font('body').fontSize(8.5).fillColor('#374151');
  if (a.accepted === null) pdf.text('Not accepted yet.', M);
  else
    pdf.text(
      `Accepted by ${a.accepted.name ?? 'the vendor'} on ${timeFmt.format(a.accepted.at)} IST by OTP-confirmed acceptance${a.accepted.phone === null ? '' : ` (code sent to ${a.accepted.phone})`}.`,
      M,
      pdf.y,
      { width: WIDTH },
    );
  pdf.text(a.countersignedAt === null ? 'FarmX countersignature pending.' : `Countersigned by FarmX on ${timeFmt.format(a.countersignedAt)} IST.`, M, pdf.y, { width: WIDTH });
  if (a.contentSha256 !== null) {
    gap(0.3);
    pdf.fontSize(7).fillColor('#6b7280').text(`Content SHA-256 ${a.contentSha256}`, M, pdf.y, { width: WIDTH });
  }
  pdf.end();
  return done;
}
