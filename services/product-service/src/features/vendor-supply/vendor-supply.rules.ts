import type { VariantSupplyFacts } from './vendor-supply.repository.js';

/**
 * D-79 licence rule for one variant (pure, unit-tested). Returns the category to suspend under
 * LICENCE_UNCOVERED, or null when the listing stays.
 *  - no supplier linked → never licence-suspended;
 *  - the category needs a licence only if it is a key of the suppliers' coverage maps;
 *  - covered = some non-INACTIVE supplier has the category not needing a licence, or a coverage
 *    date on or after today (vendor-service sets null when nothing valid covers it);
 *  - suspended only when NOT covered AND no sellable stock (received stock stays sellable).
 */
export function uncoveredCategory(f: VariantSupplyFacts, today: string): string | null {
  const live = f.suppliers.filter((s) => s.status !== 'INACTIVE');
  if (f.suppliers.length === 0) return null;
  const covered = live.some((s) => {
    if (!(f.categoryId in s.coverage)) return true;
    const until = s.coverage[f.categoryId];
    return until !== null && until !== undefined && until >= today;
  });
  if (covered || f.inStock) return null;
  return f.categoryId;
}
