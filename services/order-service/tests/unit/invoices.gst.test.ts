import { describe, expect, it } from 'vitest';

import { buildInvoice, cumulative } from '../../src/features/invoices/invoices.gst.js';
import {
  financialYear,
  formatDocNo,
  gstinCheckChar,
  isValidGstin,
  isValidHsn,
} from '../../src/features/invoices/invoices.tax-ids.js';
import type {
  InvoiceOrderFacts,
  OrderLineFacts,
  SellerInfo,
} from '../../src/features/invoices/invoices.types.js';
import { amountInWords } from '../../src/features/invoices/invoices.words.js';

/** A syntactically valid GSTIN for a state (test fixture: checksum computed, not a real entity). */
const gstin = (state: string, pan = 'AABCF1234A') => {
  const first14 = `${state}${pan}1Z`;
  return `${first14}${gstinCheckChar(first14)}`;
};

const SELLER: SellerInfo = {
  gstin: gstin('37'),
  legalName: 'FarmX Agritech Pvt Ltd',
  address: 'Nuzvid, Andhra Pradesh',
  stateCode: '37',
  invoiceSeries: 'FX',
  creditNoteSeries: 'CN',
  b2clThresholdPaise: 10_000_000n,
};

/** GST per line exactly like the pricing engine (half-up per line on the taxable value). */
const line = (
  lineNo: number,
  qty: number,
  unitPaise: bigint,
  discountPaise: bigint,
  rateBp: number,
  inter = false,
): OrderLineFacts => {
  const gross = unitPaise * BigInt(qty);
  const taxable = gross - discountPaise;
  const half = (taxable * BigInt(rateBp) * 2n + 20_000n) / 40_000n;
  const full = (taxable * BigInt(rateBp) * 2n + 10_000n) / 20_000n;
  return {
    lineNo,
    variantId: `v${String(lineNo)}`,
    sku: `SKU-${String(lineNo)}`,
    name: `Item ${String(lineNo)}`,
    hsnCode: '30023000',
    gstRateBp: rateBp,
    qty,
    cancelledQty: 0,
    unitPricePaise: unitPaise,
    grossPaise: gross,
    taxablePaise: taxable,
    cgstPaise: inter ? 0n : half,
    sgstPaise: inter ? 0n : half,
    igstPaise: inter ? full : 0n,
  };
};

const facts = (over: Partial<InvoiceOrderFacts> = {}): InvoiceOrderFacts => ({
  orderId: 'o1',
  orderNo: 'ORD-26-0000001',
  userId: 'u1',
  farmId: 'f1',
  status: 'CONFIRMED',
  placedAt: new Date('2026-11-19T05:00:00Z'),
  currency: 'INR',
  billing: { name: 'Sri Lakshmi Poultry', gstin: null, placeOfSupply: '37' },
  deliveryAddress: { district: 'West Godavari', stateCode: '37' },
  lines: [line(1, 3, 10_000n, 1_000n, 1800), line(2, 1, 25_000n, 0n, 0)],
  freight: null,
  payment: { method: 'upi', paidAt: new Date('2026-11-19T05:05:00Z') },
  ...over,
});
const none = { qtyByLine: new Map<number, number>(), freightInvoiced: false };

describe('GST identifiers and formatting', () => {
  it('validates GSTIN checksum, state and HSN', () => {
    const g = gstin('37');
    expect(isValidGstin(g)).toBe(true);
    const wrong = `${g.slice(0, 14)}${g.endsWith('0') ? '1' : '0'}`;
    expect(isValidGstin(wrong)).toBe(false);
    expect(isValidGstin(gstin('28'))).toBe(false); // 28 is not a GST state code (AP is 37)
    expect(isValidGstin('37AABCF1234A1Y5')).toBe(false); // 14th character must be Z
    expect(['3002', '300230', '30023000'].every(isValidHsn)).toBe(true);
    expect(['30', '30023', '3002300A'].some(isValidHsn)).toBe(false);
  });

  it('financial year switches on 1 April IST; numbers fit 16 characters', () => {
    expect(financialYear(new Date('2026-03-31T18:29:00Z'))).toBe('2526'); // 31 Mar 23:59 IST
    expect(financialYear(new Date('2026-03-31T18:31:00Z'))).toBe('2627'); // 1 Apr 00:01 IST
    expect(financialYear(new Date('2027-01-15T00:00:00Z'))).toBe('2627');
    const no = formatDocNo('FX', '2627', 123);
    expect(no).toBe('FX/2627/0000123');
    expect(formatDocNo('ABC', '2627', 9_999_999)).toBe('ABC/2627/9999999');
    // D-80: a state series has fewer digits, never more than 16 characters.
    expect(formatDocNo('FX36', '2627', 123)).toBe('FX36/2627/000123');
    expect(formatDocNo('ABC36', '2627', 123)).toBe('ABC36/2627/00123');
    expect(() => formatDocNo('FX36', '2627', 1_000_000)).toThrow(/16 characters/);
  });

  it('amount in words (Indian numbering)', () => {
    expect(amountInWords(2_782_150n)).toBe(
      'Rupees Twenty-Seven Thousand Eight Hundred Twenty-One and Fifty Paise Only',
    );
    expect(amountInWords(1_234_567_800n)).toBe(
      'Rupees One Crore Twenty-Three Lakh Forty-Five Thousand Six Hundred Seventy-Eight Only',
    );
    expect(amountInWords(100n)).toBe('Rupees One Only');
    expect(amountInWords(5n)).toBe('Rupees Zero and Five Paise Only');
  });
});

describe('cumulative allocation (property test)', () => {
  it('any split of any line adds up to the line exactly, never negative', () => {
    let seed = 42;
    const rand = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    for (let run = 0; run < 2_000; run += 1) {
      const qty = 1 + rand(60);
      const amount = BigInt(rand(50_000_000));
      let invoiced = 0;
      let billed = 0n;
      while (invoiced < qty) {
        const k = 1 + rand(qty - invoiced);
        const part = cumulative(amount, invoiced + k, qty) - cumulative(amount, invoiced, qty);
        expect(part >= 0n).toBe(true);
        billed += part;
        invoiced += k;
      }
      expect(billed).toBe(amount);
    }
  });

  it('half-up: 1 paisa over 3 units → 0, 1, 0', () => {
    expect([1, 2, 3].map((n) => cumulative(1n, n, 3) - cumulative(1n, n - 1, 3))).toEqual([
      0n,
      1n,
      0n,
    ]);
  });
});

describe('buildInvoice', () => {
  it('intra-state B2C: CGST = SGST, totals = Σ lines, words, mixed rates stay a tax invoice', () => {
    const { draft, issues } = buildInvoice(
      facts(),
      none,
      {
        shipmentId: 's1',
        lines: [
          { lineNo: 1, qty: 3 },
          { lineNo: 2, qty: 1 },
        ],
      },
      SELLER,
    );
    expect(issues).toEqual([]);
    expect(draft).toMatchObject({
      docType: 'TAX_INVOICE',
      supplyType: 'INTRA',
      gstr1Section: 'B2CS',
    });
    const [l1] = draft?.lines ?? [];
    expect(l1).toMatchObject({
      grossPaise: 30_000n,
      discountPaise: 1_000n,
      taxablePaise: 29_000n,
      cgstPaise: 2_610n,
      sgstPaise: 2_610n,
      igstPaise: 0n,
      totalPaise: 34_220n,
    });
    expect(draft?.totals).toMatchObject({
      taxablePaise: 54_000n,
      cgstPaise: 2_610n,
      sgstPaise: 2_610n,
      grandTotalPaise: 59_220n,
    });
    expect(draft?.hsnSummary).toHaveLength(2);
    expect(draft?.amountInWords).toBe('Rupees Five Hundred Ninety-Two and Twenty Paise Only');
  });

  it('inter-state: IGST only; B2CL above the threshold; B2B with a buyer GSTIN', () => {
    const big = [line(1, 10, 1_500_000n, 0n, 1800, true)];
    const inter = facts({
      billing: { name: 'Farm', gstin: null, placeOfSupply: '29' },
      lines: big,
    });
    const r1 = buildInvoice(
      inter,
      none,
      { shipmentId: 's', lines: [{ lineNo: 1, qty: 10 }] },
      SELLER,
    );
    expect(r1.draft).toMatchObject({ supplyType: 'INTER', gstr1Section: 'B2CL' });
    expect(r1.draft?.totals).toMatchObject({ cgstPaise: 0n, sgstPaise: 0n, igstPaise: 2_700_000n });
    const b2b = facts({
      billing: { name: 'Farm', gstin: gstin('29'), placeOfSupply: '29' },
      lines: big,
    });
    expect(
      buildInvoice(b2b, none, { shipmentId: 's', lines: [{ lineNo: 1, qty: 10 }] }, SELLER).draft
        ?.gstr1Section,
    ).toBe('B2B');
  });

  it('D-80: one line shipped from two states adds up to the order exactly, whatever checkout showed', () => {
    const TS: SellerInfo = {
      ...SELLER,
      gstin: gstin('36'),
      stateCode: '36',
      invoiceSeries: 'FX36',
    };
    // 18 % on 101.01 + …: an odd half; checkout quoted CGST + SGST (AP) or IGST = 2 × half (TS).
    const intra = line(1, 7, 3_331n, 5n, 1800);
    const half = intra.cgstPaise;
    for (const l of [intra, { ...intra, cgstPaise: 0n, sgstPaise: 0n, igstPaise: 2n * half }]) {
      const f = facts({
        lines: [l],
        freight: {
          sac: '996511',
          gstRateBp: 1800,
          taxablePaise: 20_000n,
          cgstPaise: l.cgstPaise === 0n ? 0n : 1_800n,
          sgstPaise: l.cgstPaise === 0n ? 0n : 1_800n,
          igstPaise: l.cgstPaise === 0n ? 3_600n : 0n,
        },
      });
      const depot = buildInvoice(
        f,
        none,
        { shipmentId: 'ts', lines: [{ lineNo: 1, qty: 3 }] },
        TS,
      ).draft;
      const central = buildInvoice(
        f,
        { qtyByLine: new Map([[1, 3]]), freightInvoiced: true },
        { shipmentId: 'ap', lines: [{ lineNo: 1, qty: 4 }] },
        SELLER,
      ).draft;
      expect(depot?.supplyType).toBe('INTER'); // Telangana depot → AP address
      expect(depot?.totals.cgstPaise).toBe(0n);
      expect(depot?.lines[1]).toMatchObject({ kind: 'FREIGHT', igstPaise: 3_600n, cgstPaise: 0n });
      expect(central?.supplyType).toBe('INTRA');
      expect(central?.totals.igstPaise).toBe(0n);
      expect(central?.totals.cgstPaise).toBe(central?.totals.sgstPaise);
      expect((depot?.lines[0]?.igstPaise ?? 0n) + 2n * (central?.totals.cgstPaise ?? 0n)).toBe(
        2n * half,
      );
      expect((depot?.totals.grandTotalPaise ?? 0n) + (central?.totals.grandTotalPaise ?? 0n)).toBe(
        l.taxablePaise + 2n * half + 23_600n,
      );
    }
  });

  it('D-80: a warehouse needs a GSTIN of its own state and of the company PAN', () => {
    const ship = { shipmentId: 's', lines: [{ lineNo: 1, qty: 1 }] };
    const noGstin = buildInvoice(facts(), none, ship, { ...SELLER, stateCode: '36' });
    expect(noGstin.draft).toBeNull();
    expect(noGstin.issues[0]).toMatchObject({ path: 'seller.stateCode' });
    const otherPan = buildInvoice(facts(), none, ship, {
      ...SELLER,
      gstin: gstin('36', 'ZZZCF1234A'),
      stateCode: '36',
      companyPan: 'AABCF1234A',
    });
    expect(otherPan.issues[0]?.path).toBe('seller.gstin');
  });

  it('only 0 % lines → bill of supply', () => {
    const r = buildInvoice(
      facts({ lines: [line(1, 2, 5_000n, 0n, 0)] }),
      none,
      { shipmentId: 's', lines: [{ lineNo: 1, qty: 2 }] },
      SELLER,
    );
    expect(r.draft?.docType).toBe('BILL_OF_SUPPLY');
  });

  it('freight is billed in full on the first invoice only', () => {
    const f = facts({
      freight: {
        sac: '996511',
        gstRateBp: 1800,
        taxablePaise: 49_500n,
        cgstPaise: 4_455n,
        sgstPaise: 4_455n,
        igstPaise: 0n,
      },
    });
    const first = buildInvoice(
      f,
      none,
      { shipmentId: 'a', lines: [{ lineNo: 1, qty: 1 }] },
      SELLER,
    );
    expect(first.draft?.lines.map((l) => l.kind)).toEqual(['GOODS', 'FREIGHT']);
    const second = buildInvoice(
      f,
      { qtyByLine: new Map([[1, 1]]), freightInvoiced: true },
      { shipmentId: 'b', lines: [{ lineNo: 1, qty: 2 }] },
      SELLER,
    );
    expect(second.draft?.lines.map((l) => l.kind)).toEqual(['GOODS']);
  });

  it('rejects over-invoicing, cancelled units, duplicates, wrong status and missing seller', () => {
    const cancelled = facts({ lines: [{ ...line(1, 3, 10_000n, 0n, 1800), cancelledQty: 1 }] });
    const over = buildInvoice(
      cancelled,
      { qtyByLine: new Map([[1, 1]]), freightInvoiced: false },
      { shipmentId: 's', lines: [{ lineNo: 1, qty: 2 }] },
      SELLER,
    );
    expect(over.draft).toBeNull();
    expect(over.issues[0]?.message).toBe('qty must be 1..1 for line 1');

    const dup = buildInvoice(
      facts(),
      none,
      {
        shipmentId: 's',
        lines: [
          { lineNo: 1, qty: 1 },
          { lineNo: 1, qty: 1 },
        ],
      },
      SELLER,
    );
    expect(dup.issues.map((i) => i.message)).toContain('line 1 appears twice');

    const pending = buildInvoice(
      facts({ status: 'PENDING_ADMIN_CONFIRMATION' }),
      none,
      { shipmentId: 's', lines: [{ lineNo: 1, qty: 1 }] },
      SELLER,
    );
    expect(pending.issues[0]?.path).toBe('order.status');

    const noSeller = buildInvoice(
      facts(),
      none,
      { shipmentId: 's', lines: [{ lineNo: 1, qty: 1 }] },
      { ...SELLER, gstin: null },
    );
    expect(noSeller.issues[0]?.path).toBe('seller');

    const wrongState = buildInvoice(
      facts(),
      none,
      { shipmentId: 's', lines: [{ lineNo: 1, qty: 1 }] },
      { ...SELLER, gstin: gstin('36') },
    );
    expect(wrongState.issues[0]?.path).toBe('seller.stateCode');
  });

  it('flags an odd IGST (orders before D-80) that cannot be split into CGST + SGST', () => {
    const r = buildInvoice(
      facts({ lines: [line(1, 1, 10_003n, 0n, 1800, true)] }),
      none,
      { shipmentId: 's', lines: [{ lineNo: 1, qty: 1 }] },
      SELLER,
    );
    expect(r.issues.map((i) => i.path)).toContain('shipment.lines[0].tax');
  });
});
