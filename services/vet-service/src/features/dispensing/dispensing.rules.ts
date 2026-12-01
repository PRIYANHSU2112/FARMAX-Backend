/**
 * Pure dispensing rules (no I/O; unit-tested): pack rounding at add-to-cart and the checkout cap.
 * Quantities are base units of the pack (kg, L, doses) as numbers with 3 decimals.
 */

export interface PackOption {
  variantId: string;
  /** Base units per pack, e.g. 1 (kg), 0.1 (100 g), 1000 (doses). */
  packSize: number;
}

export interface Rounded {
  lines: { variantId: string; packs: number; packSize: number }[];
  total: number;
  packs: number;
  overage: number;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Fewest packs, then least overage, that cover `need` without exceeding `cap` (= need + one
 * smallest pack, the checkout cap), with ONE pack size per Rx line (a reservation is one row per
 * checkout + line; mixing sizes is Future). null when no in-stock size fits.
 */
export const roundPacks = (
  need: number,
  options: readonly PackOption[],
  cap: number,
): Rounded | null => {
  if (need <= 0 || options.length === 0) return null;
  let best: Rounded | null = null;
  for (const o of options) {
    const packs = Math.ceil(need / o.packSize - 1e-9);
    const total = r3(packs * o.packSize);
    if (total + 1e-9 < need || total > cap + 1e-9) continue;
    const overage = r3(total - need);
    if (best === null || packs < best.packs || (packs === best.packs && overage < best.overage))
      best = {
        lines: [{ variantId: o.variantId, packs, packSize: o.packSize }],
        total,
        packs,
        overage,
      };
  }
  return best;
};

/**
 * Checkout cap (#10): already dispensed (committed − reversed) + reserved + requested must stay
 * within prescribedQty + one smallest active pack of the molecule / strength.
 */
export const withinCap = (input: {
  prescribedQty: number;
  smallestPack: number;
  dispensed: number;
  reserved: number;
  requested: number;
}): { ok: boolean; cap: number; remaining: number } => {
  const cap = r3(input.prescribedQty + input.smallestPack);
  const used = r3(input.dispensed + input.reserved);
  return { ok: used + input.requested <= cap + 1e-9, cap, remaining: r3(Math.max(0, cap - used)) };
};
