import { describe, expect, it } from 'vitest';

import { chooseCarton, dimWeightKg, materialNeeds, materialStatus } from '../../src/features/fulfilment/fulfilment.packing.rules.js';

describe('D-75 P3 packing rules', () => {
  it('material status: negative, out, low (at / below min), in stock', () => {
    expect(materialStatus(-1, 5)).toBe('NEGATIVE');
    expect(materialStatus(0, 5)).toBe('OUT');
    expect(materialStatus(5, 5)).toBe('LOW');
    expect(materialStatus(6, 5)).toBe('IN_STOCK');
    expect(materialStatus(1, 0)).toBe('IN_STOCK');
  });

  it('dimensional weight = L×W×H ÷ divisor, 1 decimal; null when a side is missing', () => {
    expect(dimWeightKg(120, 80, 75, 5000)).toBe(144);
    expect(dimWeightKg(30, 20, 15, 5000)).toBe(1.8);
    expect(dimWeightKg(null, 80, 75, 5000)).toBeNull();
    expect(dimWeightKg(10, 10, 10, 0)).toBeNull();
  });

  it('carton choice: fewest packages, then least spare load, then code; cold → cold-capable only', () => {
    const opts = [
      { id: '1', code: 'PAL', maxKg: 250, coldCapable: false },
      { id: '2', code: 'BOX', maxKg: 25, coldCapable: false },
      { id: '3', code: 'BOX2', maxKg: 25, coldCapable: false },
      { id: '4', code: 'COLD', maxKg: 10, coldCapable: true },
    ];
    expect(chooseCarton(opts, 20, false).map((r) => [r.option.code, r.count])).toEqual([['BOX', 1], ['BOX2', 1], ['PAL', 1]]);
    expect(chooseCarton(opts, 60, false)[0]).toMatchObject({ option: { code: 'PAL' }, count: 1, netKgPerPackage: 60 });
    expect(chooseCarton(opts, 25, true)).toEqual([{ option: opts[3], count: 3, netKgPerPackage: 8.333 }]);
    expect(chooseCarton(opts.slice(3), 5, false)[0]).toMatchObject({ option: { code: 'COLD' }, count: 1 });
    expect(chooseCarton([{ id: '5', code: 'BAG', maxKg: null, coldCapable: false }], 0, false)[0]?.count).toBe(1);
  });

  it('material needs: 1 container + its kit per package', () => {
    const kit = (id: string) => (id === 'BOX' ? [{ materialId: 'TAPE', qty: 2 }, { materialId: 'LABEL', qty: 1 }] : []);
    const need = materialNeeds([{ materialId: 'BOX' }, { materialId: 'BOX' }, { materialId: 'PAL' }], kit);
    expect(Object.fromEntries(need)).toEqual({ BOX: 2, TAPE: 4, LABEL: 2, PAL: 1 });
  });
});
