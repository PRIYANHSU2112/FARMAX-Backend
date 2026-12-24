import { readCsv } from '@farmx/common/sheets';
import { describe, expect, it } from 'vitest';

import { fieldState, hashOf, itemState, packOf } from '../../src/features/catalogue/catalogue.rules.js';
import { COLUMNS, mapHeader, rowsOf, templateCsv, validateRow } from '../../src/features/product-info/product-info.rules.js';

const CATS = [{ id: '01900000-0000-7000-8000-000000000001', name: 'Vaccines' }];

describe('product-info rules (D-79 P5)', () => {
  it('maps headers by key or label; price and unknown columns are ignored', () => {
    const m = mapHeader(['Product Name', 'MRP', 'brand', 'Selling price', 'GST rate %', 'Colour', 'Brand']);
    expect([...m.columns.entries()]).toEqual([
      [0, 'product_name'],
      [2, 'brand'],
      [4, 'gst_rate'],
    ]);
    expect(m.ignored).toEqual(['MRP', 'Selling price', 'Colour', 'Brand']);
  });

  it('the template example row is valid and round-trips through the CSV reader', () => {
    const parsed = rowsOf(readCsv(templateCsv()));
    if ('error' in parsed) throw new Error(parsed.error);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]?.rowNo).toBe(2);
    expect(validateRow(parsed.rows[0]?.values ?? {}, CATS)).toEqual([]);
    expect(Object.keys(parsed.rows[0]?.values ?? {})).toHaveLength(COLUMNS.length);
  });

  it('reports required, format, category and formula errors per field', () => {
    const errors = validateRow({ product_name: '=HYPERLINK("x")', brand: 'B', category: 'Feed', hsn_code: '123', gst_rate: '7', pack_size: '0' }, CATS);
    const by = new Map(errors.map((e) => [e.field, e.message]));
    expect(by.get('Product name')).toMatch(/formulas/);
    expect(by.get('Brand')).toMatch(/at least 2/);
    expect(by.get('Category')).toMatch(/approved categories/);
    expect(by.get('HSN code')).toBe('4, 6 or 8 digits');
    expect(by.get('GST rate %')).toMatch(/0, 5, 12/);
    expect(by.get('Pack size')).toMatch(/above 0/);
    expect(by.get('Storage')).toBe('required');
  });

  it('accepts the category by id or by name in any case', () => {
    const ok = { ...Object.fromEntries(COLUMNS.map((c) => [c.key, c.example])), category: 'vaccines' };
    expect(validateRow(ok, CATS)).toEqual([]);
    expect(validateRow({ ...ok, category: CATS[0]?.id ?? '' }, CATS)).toEqual([]);
  });

  it('rejects empty files, missing headers and blank-only bodies', () => {
    expect(rowsOf([])).toEqual({ error: 'The file is empty' });
    expect(rowsOf([['x', 'y'], ['1', '2']])).toHaveProperty('error');
    expect(rowsOf([['Product name'], [''], ['  ']])).toEqual({ error: 'The file has a header but no product rows' });
  });
});

describe('catalogue check rules (D-79 P5)', () => {
  it('derives the item state from open corrections, verified / waived revision', () => {
    expect(itemState('3.1', undefined, 0)).toBe('NEW');
    expect(itemState('3.1', { verifiedRev: '3.1', waivedRev: null }, 0)).toBe('VERIFIED');
    expect(itemState('3.1', { verifiedRev: '3.1', waivedRev: null }, 1)).toBe('WAITING');
    expect(itemState('3.2', { verifiedRev: '3.1', waivedRev: null }, 0)).toBe('CHANGED');
    expect(itemState('3.2', { verifiedRev: '3.1', waivedRev: '3.2' }, 0)).toBe('WAIVED');
    expect(itemState('3.2', { verifiedRev: null, waivedRev: null }, 0)).toBe('NEW');
  });

  it('marks a field CHANGED once its value differs from what the vendor verified', () => {
    expect(fieldState('18 months', undefined)).toBe('WAITING');
    expect(fieldState('18 months', hashOf('18 months'))).toBe('VERIFIED');
    expect(fieldState('24 months', hashOf('18 months'))).toBe('CHANGED');
    expect(fieldState(null, hashOf(null))).toBe('VERIFIED');
  });

  it('formats packs', () => {
    expect(packOf('1000.000', 'doses', 1)).toBe('1000 doses');
    expect(packOf('5', 'kg', 4)).toBe('5 kg × 4');
  });
});
