/**
 * Serving rules (D-73, guide rule 21). Pure functions (unit-tested): which farm of a customer an
 * ad may reach, whether its pack is in stock at that farm's depot, and why a booking is paused.
 */
import type { FarmTargeting } from '../../adapters/catalog-clients.js';
import type { PauseCause } from '../bookings/index.js';

export type TargetFarm = FarmTargeting['farms'][number];

/** The audience of a running booking, as the serve index keeps it. */
export interface Audience {
  seatMandals: readonly string[];
  ageBands: readonly string[];
  productionTypes: readonly string[];
  includeB2c: boolean;
  categoryId: string | null;
}

/** The pack state ads keep from inventory / product / quality events (null = never reported). */
export interface PackState {
  active: boolean;
  recalled: boolean;
  stockNodeIds: readonly string[];
  inStock: boolean;
  stockSequence: number;
}

/**
 * The first farm of the customer the ad may reach: its mandal is in the audience, the owner's age
 * band and the farm's production types match (empty = any), B2C farms only when the booking takes
 * them, and P2 / P3 only on the category being browsed. Offers consent is checked by the caller.
 */
export function farmFor(
  a: Audience,
  ageBand: string | null,
  farms: readonly TargetFarm[],
  browsingCategoryId?: string,
): TargetFarm | null {
  if (
    a.categoryId !== null &&
    browsingCategoryId !== undefined &&
    a.categoryId !== browsingCategoryId
  )
    return null;
  if (a.ageBands.length > 0 && (ageBand === null || !a.ageBands.includes(ageBand))) return null;
  return (
    farms.find(
      (f) =>
        f.mandalKey !== null &&
        a.seatMandals.includes(f.mandalKey) &&
        (!f.b2c || a.includeB2c) &&
        (a.productionTypes.length === 0 ||
          f.productionTypes.some((t) => a.productionTypes.includes(t))),
    ) ?? null
  );
}

/**
 * In stock where it matters. Per depot when inventory reports nodes: the depots given (a farm's
 * primary / backup, or every depot of a booking's mandals); none known → network stock. Never
 * reported → `fallback` (the product card's network stock).
 */
export function inStockAt(
  state: PackState | null,
  nodeIds: readonly (string | null)[],
  fallback: boolean,
): boolean {
  if (state === null || state.stockSequence === 0) return fallback;
  const known = nodeIds.filter((n): n is string => n !== null);
  if (state.stockNodeIds.length === 0 || known.length === 0) return state.inStock;
  return known.some((n) => state.stockNodeIds.includes(n));
}

export interface ConditionInput {
  /** Causes in force now (ADMIN is kept unless `admin` says otherwise). */
  current: readonly string[];
  admin?: boolean;
  /** The advertised pack (null: brand / category ad without a pack). */
  hasPack: boolean;
  state: PackState | null;
  serveNodeIds: readonly string[];
  licenceValidUntil: string | null;
  today: string;
  creativeOk: boolean;
  placementOk: boolean;
  /** Last audience recount (null = not counted yet). */
  audienceFarms: number | null;
  minAudienceFarms: number;
}

/** The eight serving conditions (stored on the booking) and the pause causes they give. */
export function causesOf(i: ConditionInput): {
  causes: PauseCause[];
  conditions: Record<string, unknown>;
} {
  const inStock = !i.hasPack || inStockAt(i.state, i.serveNodeIds, true);
  const productActive = !i.hasPack || i.state?.active !== false;
  const recalled = i.hasPack && i.state?.recalled === true;
  const licencesValid = i.licenceValidUntil === null || i.licenceValidUntil >= i.today;
  const audienceOk = i.audienceFarms === null || i.audienceFarms >= i.minAudienceFarms;
  const admin = i.admin ?? i.current.includes('ADMIN');
  const causes: PauseCause[] = [];
  if (!inStock) causes.push('STOCK_OUT');
  if (!productActive) causes.push('PRODUCT');
  if (recalled) causes.push('RECALL');
  if (!licencesValid) causes.push('LICENCE');
  if (!i.creativeOk) causes.push('CREATIVE');
  if (!i.placementOk) causes.push('PLACEMENT');
  if (!audienceOk) causes.push('AUDIENCE');
  if (admin) causes.push('ADMIN');
  return {
    causes,
    conditions: {
      authorised: true,
      paid: true,
      inStock,
      audienceFarms: i.audienceFarms,
      audienceOk,
      creativeValidated: i.creativeOk,
      productActive: productActive && !recalled,
      licencesValid,
      placementAllowed: i.placementOk,
      checkedAt: new Date().toISOString(),
    },
  };
}

/** Fisher–Yates on a copy (equal chance for every eligible ad). */
export function shuffled<T>(items: readonly T[], random: () => number = Math.random): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}
