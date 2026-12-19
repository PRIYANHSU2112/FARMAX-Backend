/** D-75 P3 packing rules (pure): package checks, material stock status, carton choice. */

/** 06.09 the four checks of every package. */
export const PACK_CHECKS = [
  'WEIGHT_DIMENSIONS',
  'SEAL_CONDITION',
  'CONTENTS_MATCH',
  'PHOTO_REVIEWED',
] as const;
export type PackCheck = (typeof PACK_CHECKS)[number];
export const PACK_CHECK_LABELS: Record<PackCheck, string> = {
  WEIGHT_DIMENSIONS: 'Weight and dimensions checked',
  SEAL_CONDITION: 'Seal and package condition checked',
  CONTENTS_MATCH: 'Product / quantity matches order',
  PHOTO_REVIEWED: 'Photo evidence reviewed',
};

export type MaterialStatus = 'IN_STOCK' | 'LOW' | 'OUT' | 'NEGATIVE';

/** 06.32 status: below zero, none, at / below the minimum, else in stock. */
export const materialStatus = (onHand: number, minStock: number): MaterialStatus =>
  onHand < 0
    ? 'NEGATIVE'
    : onHand === 0
      ? 'OUT'
      : minStock > 0 && onHand <= minStock
        ? 'LOW'
        : 'IN_STOCK';

/** 06.31 dimensional weight (kg, 1 decimal) = L × W × H (cm³) ÷ carrier divisor (cm³/kg). */
export const dimWeightKg = (
  l: number | null,
  w: number | null,
  h: number | null,
  divisor: number,
): number | null =>
  l === null || w === null || h === null || divisor <= 0
    ? null
    : Math.round(((l * w * h) / divisor) * 10) / 10;

export interface CartonOption {
  id: string;
  code: string;
  maxKg: number | null;
  coldCapable: boolean;
}

/**
 * 06.31 recommendation: containers that suit the shipment (cold → cold-capable only; otherwise
 * plain ones while any exist), fewest packages for the net weight, then the least spare load,
 * then code. No weight → 1 package of the smallest rated container.
 */
export function chooseCarton<T extends CartonOption>(
  options: readonly T[],
  netKg: number,
  cold: boolean,
): { option: T; count: number; netKgPerPackage: number }[] {
  const plain = options.filter((o) => !o.coldCapable);
  const fits = cold ? options.filter((o) => o.coldCapable) : plain.length > 0 ? plain : options;
  return fits
    .map((o) => {
      const cap = o.maxKg !== null && o.maxKg > 0 ? o.maxKg : null;
      const count = cap === null || netKg <= 0 ? 1 : Math.max(1, Math.ceil(netKg / cap));
      const spare = cap === null ? Number.MAX_SAFE_INTEGER : count * cap - netKg;
      return {
        option: o,
        count,
        spare,
        netKgPerPackage: Math.round((netKg / count) * 1000) / 1000,
      };
    })
    .sort(
      (a, b) =>
        a.count - b.count || a.spare - b.spare || a.option.code.localeCompare(b.option.code),
    )
    .map(({ option, count, netKgPerPackage }) => ({ option, count, netKgPerPackage }));
}

/** Consumables of some packages: 1 of each container + its kit per package. */
export function materialNeeds(
  packages: readonly { materialId: string }[],
  kitOf: (materialId: string) => readonly { materialId: string; qty: number }[],
): Map<string, number> {
  const need = new Map<string, number>();
  const add = (id: string, n: number) => need.set(id, (need.get(id) ?? 0) + n);
  for (const p of packages) {
    add(p.materialId, 1);
    for (const k of kitOf(p.materialId)) add(k.materialId, k.qty);
  }
  return need;
}
