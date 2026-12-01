import { describe, expect, it } from 'vitest';

import { shipmentUpdateSchema } from '../../src/features/gate/gate.validation.js';
import { relabelSchema } from '../../src/features/stock/stock.validation.js';

describe('rules between two fields', () => {
  const relabel = (mfgDate: string | null, expiryDate: string | null) =>
    relabelSchema.body.validate({
      reason: 'opening stock relabelled',
      splits: [{ batchNo: 'NO24A117', mfgDate, expiryDate, qty: 1 }],
    }).error?.message;
  it('a batch expires after it was made', () => {
    expect(relabel('2026-01-10', '2026-01-10')).toContain('must be after');
    expect(relabel('2026-01-10', '2027-01-10')).toBeUndefined();
    expect(relabel(null, '2027-01-10')).toBeUndefined();
  });
  const invoice = (invoiceNetKg: number | null, invoiceGrossKg: number | null) =>
    shipmentUpdateSchema.body.validate({ invoiceNetKg, invoiceGrossKg, expectedVersion: 1 }).error
      ?.message;
  it('gross weight is not below net weight', () => {
    expect(invoice(1200, 1100)).toContain('must not be below');
    expect(invoice(1100, 1100)).toBeUndefined();
    expect(invoice(1100, null)).toBeUndefined();
  });
});
