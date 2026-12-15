/**
 * Minimal text-only PDF (Helvetica, A4 landscape, 46 lines a page), enough for a printable daily
 * list (#196) without a PDF dependency. Non-Latin-1 characters are replaced ("₹" → "Rs").
 * shortcut: plain monospace-free text table, upgrade to pdfkit if layout needs grow.
 */
export function textPdf(title: string, lines: readonly string[]): Buffer {
  const clean = (s: string) =>
    s
      .replaceAll('₹', 'Rs ')
      .replace(/[^\x20-\x7E]/g, '?')
      .replaceAll('\\', '\\\\')
      .replaceAll('(', '\\(')
      .replaceAll(')', '\\)');
  const PER_PAGE = 46;
  const pages: string[][] = [];
  for (let i = 0; i < Math.max(1, lines.length); i += PER_PAGE) pages.push(lines.slice(i, i + PER_PAGE));

  const objects: string[] = [];
  const add = (body: string) => objects.push(body); // push returns the 1-based object number
  const catalog = add('');
  const pagesObj = add('');
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const kids: number[] = [];
  pages.forEach((pageLines, p) => {
    const text = [
      'BT /F1 13 Tf 36 560 Td',
      `(${clean(title)}) Tj`,
      '/F1 8 Tf 0 -18 Td 11 TL',
      ...pageLines.map((l) => `(${clean(l.slice(0, 190))}) '`),
      `0 -14 Td (Page ${String(p + 1)} of ${String(pages.length)}) Tj ET`,
    ].join('\n');
    const content = add(`<< /Length ${String(Buffer.byteLength(text, 'latin1'))} >>\nstream\n${text}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${String(pagesObj)} 0 R /MediaBox [0 0 842 595] /Resources << /Font << /F1 ${String(font)} 0 R >> >> /Contents ${String(content)} 0 R >>`));
  });
  objects[catalog - 1] = `<< /Type /Catalog /Pages ${String(pagesObj)} 0 R >>`;
  objects[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${String(k)} 0 R`).join(' ')}] /Count ${String(kids.length)} >>`;

  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${String(i + 1)} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${String(objects.length + 1)} /Root ${String(catalog)} 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
