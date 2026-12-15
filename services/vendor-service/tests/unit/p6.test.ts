import { describe, expect, it } from 'vitest';

import {
  applyEdits,
  grossPaise,
  matchAmounts,
  matchLine,
  nextBlocker,
  overall,
  plusDays,
  rateInForce,
  requiredDocs,
  vendorPoStatus,
} from '../../src/features/procurement/procurement.rules.js';

describe('D-79 P6 procurement rules', () => {
  it('asks for the e-way bill only over ₹50,000 and the GOA note only for sale-or-return', () => {
    expect(requiredDocs({ saleOrReturn: false, valuePaise: 5_000_000 })).toEqual(['PROFORMA', 'CHALLAN']);
    expect(requiredDocs({ saleOrReturn: false, valuePaise: 5_000_001 })).toEqual(['PROFORMA', 'CHALLAN', 'EWAY_BILL']);
    expect(requiredDocs({ saleOrReturn: true, valuePaise: 0 })).toEqual(['PROFORMA', 'CHALLAN', 'GOODS_ON_APPROVAL']);
  });

  it('values qty at the PO rate plus GST in whole paise', () => {
    expect(grossPaise(10, 12_500, 12)).toBe(140_000);
    expect(grossPaise(3, 3_333, null)).toBe(9_999);
  });

  it('matches one SKU: waiting, matched, tolerance, variance, over the PO', () => {
    expect(matchLine({ poQty: 100, grnQty: null, invoiceQty: 100, ratePaise: 100 }).state).toBe('WAITING');
    expect(matchLine({ poQty: 100, grnQty: 100, invoiceQty: null, ratePaise: 100 }).state).toBe('WAITING');
    expect(matchLine({ poQty: 100, grnQty: 100, invoiceQty: 100, ratePaise: 100 })).toEqual({ state: 'MATCHED', variancePaise: 0 });
    expect(matchLine({ poQty: 100, grnQty: 99, invoiceQty: 100, ratePaise: 100 })).toEqual({ state: 'WITHIN_TOLERANCE', variancePaise: 100 });
    expect(matchLine({ poQty: 100, grnQty: 90, invoiceQty: 100, ratePaise: 100 })).toEqual({ state: 'VARIANCE', variancePaise: 1000 });
    expect(matchLine({ poQty: 100, grnQty: 101, invoiceQty: 101, ratePaise: 100 }).state).toBe('VARIANCE');
  });

  it('checks the proforma total against the expected value', () => {
    expect(matchAmounts(null, 1000).state).toBe('WAITING');
    expect(matchAmounts(100_000, 100_000).state).toBe('MATCHED');
    expect(matchAmounts(101_000, 100_000)).toEqual({ state: 'WITHIN_TOLERANCE', variancePaise: 1000 });
    expect(matchAmounts(110_000, 100_000)).toEqual({ state: 'VARIANCE', variancePaise: 10_000 });
  });

  it('rolls states up: variance wins, then waiting', () => {
    expect(overall(['MATCHED', 'VARIANCE', 'WAITING'])).toBe('VARIANCE');
    expect(overall(['MATCHED', 'WAITING'])).toBe('WAITING');
    expect(overall(['MATCHED', 'WITHIN_TOLERANCE'])).toBe('WITHIN_TOLERANCE');
    expect(overall(['MATCHED'])).toBe('MATCHED');
    expect(overall([])).toBe('WAITING');
  });

  it('shows the vendor PO status and the next blocker', () => {
    expect(vendorPoStatus('DRAFT', 0)).toBe('PREPARING');
    expect(vendorPoStatus('PENDING_APPROVAL', 0)).toBe('AWAITING_APPROVAL');
    expect(vendorPoStatus('APPROVED', 0)).toBe('APPROVED');
    expect(vendorPoStatus('APPROVED', 1)).toBe('DISPATCHED');
    expect(vendorPoStatus('PARTIALLY_RECEIVED', 1)).toBe('PARTIALLY_RECEIVED');
    expect(nextBlocker({ status: 'AWAITING_APPROVAL', missingDocs: [], remainingUnits: 10, failedDispatch: false })).toBe('Waiting for FarmX approval');
    expect(nextBlocker({ status: 'APPROVED', missingDocs: ['PROFORMA'], remainingUnits: 10, failedDispatch: false })).toBe('Upload proforma invoice');
    expect(nextBlocker({ status: 'APPROVED', missingDocs: [], remainingUnits: 10, failedDispatch: false })).toBe('Ready to dispatch');
    expect(nextBlocker({ status: 'DISPATCHED', missingDocs: [], remainingUnits: 0, failedDispatch: false })).toBe('At the warehouse: waiting for the GRN');
    expect(nextBlocker({ status: 'CLOSED', missingDocs: [], remainingUnits: 5, failedDispatch: false })).toBeNull();
  });

  it('applies line edits and refuses a kept line without quantity or an unknown ladder', () => {
    const lines = [
      { lineNo: 1, quantity: 0, saleOrReturn: false, ladder: null, state: 'SUGGESTED' },
      { lineNo: 2, quantity: 0, saleOrReturn: false, ladder: null, state: 'SUGGESTED' },
    ];
    const ok = applyEdits(lines, [{ lineId: '1', state: 'ACCEPTED', quantity: 5 }, { lineId: '2', state: 'REMOVED' }], []);
    expect(ok.problems).toEqual([]);
    expect(ok.lines.map((l) => [l.state, l.quantity])).toEqual([['ACCEPTED', 5], ['REMOVED', 0]]);
    expect(lines[0]?.state).toBe('SUGGESTED');
    const bad = applyEdits(lines, [{ lineId: '1', state: 'AMENDED' }, { lineId: '9' }, { lineId: '2', ladder: 'X', state: 'REMOVED' }], []);
    expect(bad.problems.map(([p]) => p)).toEqual(['lines.0.quantity', 'lines.1.lineId', 'lines.2.ladder']);
  });

  it('keeps a rate in force through its last day and counts calendar days', () => {
    expect(rateInForce({ effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31' }, '2026-12-31')).toBe(true);
    expect(rateInForce({ effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31' }, '2027-01-01')).toBe(false);
    expect(rateInForce({ effectiveFrom: '2026-12-16', effectiveTo: null }, '2026-12-15')).toBe(false);
    expect(plusDays('2026-12-15', 30)).toBe('2027-01-14');
  });
});
