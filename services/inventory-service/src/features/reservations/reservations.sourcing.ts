import type { AllocLine, Allocation, SellableFn } from './reservations.allocation.js';

/**
 * Cheapest warehouse choice (D-80 P5; pure, unit-tested). Cold-chain and normal items always
 * travel apart, so a shipment = (warehouse × temperature group).
 *
 *   score = Σ delivery cost + handling × (shipments − 1) + late penalty × days after the fastest plan
 *
 * Every set of 1, 2 and 3 warehouses is tried (10 nearest stocked ones → at most 175). A line stays
 * in one warehouse when any of them holds it in full; only a line nobody holds in full is split.
 * Tie → fewer shipments, then the nearest warehouses.
 */

export type TemperatureGroup = 'NORMAL' | 'COLD';

export interface PlannedShipment {
  warehouseId: string;
  temperatureGroup: TemperatureGroup;
  /** null = no lane to the PIN. */
  roadKm: number | null;
  deliveryDays: number | null;
  /** FarmX's delivery cost (internal, never shown to a buyer); null = no rates / lane. */
  costPaise: number | null;
  lines: { variantId: string; qty: number }[];
}

export interface SourcingNode {
  warehouseId: string;
  hasColdChain: boolean;
  km: number;
  days: number;
}

export interface SourcingRules {
  handlingPaise: number;
  latePenaltyPaise: number;
  /** 1 = the whole order from one warehouse. */
  maxWarehouses: number;
}

export type ShipmentCostFn = (
  warehouseId: string,
  group: TemperatureGroup,
  lines: readonly { variantId: string; qty: number }[],
) => number | null;

const MAX_NODES = 10;

/** Allocations → shipments (warehouse × temperature group), with km, days and cost when known. */
export function shipmentsOf(
  allocations: readonly Allocation[],
  isCold: (variantId: string) => boolean,
  laneOf: (warehouseId: string) => { km: number; days: number } | undefined,
  cost: ShipmentCostFn,
): PlannedShipment[] {
  const groups = new Map<string, PlannedShipment>();
  for (const a of allocations) {
    const temperatureGroup = isCold(a.variantId) ? 'COLD' : 'NORMAL';
    const key = `${a.warehouseId}|${temperatureGroup}`;
    const lane = laneOf(a.warehouseId);
    const s = groups.get(key) ?? {
      warehouseId: a.warehouseId,
      temperatureGroup,
      roadKm: lane?.km ?? null,
      deliveryDays: lane?.days ?? null,
      costPaise: null,
      lines: [],
    };
    s.lines.push({ variantId: a.variantId, qty: a.qty });
    groups.set(key, s);
  }
  return [...groups.values()].map((s) => ({
    ...s,
    costPaise: cost(s.warehouseId, s.temperatureGroup, s.lines),
  }));
}

/** Sets of up to `max` nodes, in the given (nearest-first) order. */
function* combinations(nodes: readonly SourcingNode[], max: number): Generator<SourcingNode[]> {
  for (let i = 0; i < nodes.length; i += 1) {
    const a = nodes[i];
    if (a === undefined) continue;
    yield [a];
    if (max > 1) for (const more of combinations(nodes.slice(i + 1), max - 1)) yield [a, ...more];
  }
}

/** The cheapest plan, or null when no set of `maxWarehouses` can be filled and costed. */
export function planLowestCost(
  lines: readonly AllocLine[],
  nodes: readonly SourcingNode[],
  sellable: SellableFn,
  cost: ShipmentCostFn,
  rules: SourcingRules,
): Allocation[] | null {
  const has = (n: SourcingNode, l: AllocLine) =>
    l.coldChain && !n.hasColdChain ? 0 : Math.max(0, sellable(n.warehouseId, l.variantId));
  const near = nodes
    .filter((n) => lines.some((l) => has(n, l) > 0))
    .sort((a, b) => a.km - b.km || (a.warehouseId < b.warehouseId ? -1 : 1))
    .slice(0, MAX_NODES);
  const whole = new Set(
    lines.filter((l) => near.some((n) => has(n, l) >= l.qty)).map((l) => l.variantId),
  );
  const cold = new Set(lines.filter((l) => l.coldChain).map((l) => l.variantId));
  const laneOf = new Map(near.map((n) => [n.warehouseId, { km: n.km, days: n.days }]));

  /** Lines over one set, nearest warehouse first; null = this set cannot fill the order. */
  const fill = (set: readonly SourcingNode[]): Allocation[] | null => {
    const out: Allocation[] = [];
    for (const l of lines) {
      let left = l.qty;
      for (const n of set) {
        const take = whole.has(l.variantId) ? (has(n, l) >= l.qty ? l.qty : 0) : has(n, l);
        const qty = Math.min(left, take);
        if (qty > 0) out.push({ warehouseId: n.warehouseId, variantId: l.variantId, qty });
        left -= qty;
        if (left === 0) break;
      }
      if (left > 0) return null;
    }
    // A set with an idle warehouse is the same plan as a smaller set.
    return new Set(out.map((a) => a.warehouseId)).size === set.length ? out : null;
  };

  const plans: { allocations: Allocation[]; cost: number; n: number; days: number; km: number }[] =
    [];
  for (const set of combinations(near, rules.maxWarehouses)) {
    const allocations = fill(set);
    if (allocations === null) continue;
    const shipments = shipmentsOf(
      allocations,
      (v) => cold.has(v),
      (w) => laneOf.get(w),
      cost,
    );
    let total = rules.handlingPaise * (shipments.length - 1);
    let costed = true;
    for (const s of shipments) {
      if (s.costPaise === null) costed = false;
      else total += s.costPaise;
    }
    if (!costed) continue;
    plans.push({
      allocations,
      cost: total,
      n: shipments.length,
      days: Math.max(...set.map((x) => x.days)),
      km: set.reduce((sum, x) => sum + x.km, 0),
    });
  }
  const fastest = Math.min(...plans.map((p) => p.days));
  const score = (p: (typeof plans)[number]) => p.cost + rules.latePenaltyPaise * (p.days - fastest);
  plans.sort((a, b) => score(a) - score(b) || a.n - b.n || a.km - b.km);
  return plans[0]?.allocations ?? null;
}
