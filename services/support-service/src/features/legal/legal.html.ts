import type { LegalView } from './legal.types.js';

const ESC: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
const esc = (text: string) => text.replace(/[&<>"']/g, (c) => ESC[c] ?? c);

/** Blank-line separated paragraphs; a single newline becomes a line break. */
const paragraphs = (text: string) =>
  text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p !== '')
    .map((p) => `<p>${esc(p).replaceAll('\n', '<br>')}</p>`)
    .join('\n');

/** A published legal page as one self-contained HTML page (no scripts; the route sends a strict CSP). */
export const legalPageHtml = (doc: LegalView): string => {
  const effective =
    doc.effectiveFrom === null
      ? ''
      : ` · effective ${doc.effectiveFrom.toISOString().slice(0, 10)}`;
  const sections = doc.sections
    .map((s) => `<h2>${esc(s.heading)}</h2>\n${paragraphs(s.body)}`)
    .join('\n');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(doc.title)} · FarmX</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:720px;margin:0 auto;padding:24px 16px;color:#1f2933}h1{font-size:1.6em;margin:0 0 4px}h2{font-size:1.15em;margin:28px 0 8px}.meta{color:#52606d;font-size:.9em}</style>
</head>
<body>
<h1>${esc(doc.title)}</h1>
<p class="meta">FarmX · version ${String(doc.version)}${effective}</p>
${doc.intro === null ? '' : paragraphs(doc.intro)}
${sections}
</body>
</html>
`;
};
