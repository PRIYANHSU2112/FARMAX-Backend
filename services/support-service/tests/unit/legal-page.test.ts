import { describe, expect, it } from 'vitest';

import { legalPageHtml } from '../../src/features/legal/legal.html.js';
import type { LegalView } from '../../src/features/legal/legal.types.js';

const doc = (over: Partial<LegalView> = {}): LegalView => ({
  id: '0190a000-0000-7000-8000-000000000001',
  kind: 'ACCOUNT_DELETION',
  app: null,
  version: 2,
  title: 'Delete your FarmX account',
  intro: 'One account for every FarmX app.',
  sections: [{ heading: 'In the app', body: 'Settings → Delete account.\nConfirm with the code.' }],
  status: 'PUBLISHED',
  effectiveFrom: new Date('2026-12-21T00:00:00Z'),
  publishedAt: null,
  publishedBy: null,
  updatedAt: new Date('2026-12-21T00:00:00Z'),
  ...over,
});

describe('legal page HTML (D-81 Play Store deletion link)', () => {
  it('renders title, version, sections and line breaks', () => {
    const html = legalPageHtml(doc());
    expect(html).toContain('<title>Delete your FarmX account · FarmX</title>');
    expect(html).toContain('version 2 · effective 2026-12-21');
    expect(html).toContain('<h2>In the app</h2>');
    expect(html).toContain('Settings → Delete account.<br>Confirm with the code.');
  });

  it('escapes staff-written text (no markup or script reaches the page)', () => {
    const html = legalPageHtml(
      doc({
        title: '<script>alert(1)</script>',
        intro: null,
        sections: [{ heading: 'a "b" & c', body: '<img src=x onerror=alert(1)>' }],
      }),
    );
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('<h2>a &quot;b&quot; &amp; c</h2>');
  });
});
