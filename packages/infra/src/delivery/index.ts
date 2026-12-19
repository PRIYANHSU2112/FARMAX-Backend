/**
 * D-80 delivery fee calculator (pure: no I/O, integer paise). One function for the cart, preview,
 * checkout, refund (order-service), the simulator (logistics-service) and warehouse scoring.
 * Source: PDF "FarmX delivery fee and multi-warehouse plan" (18 Dec 2026).
 *
 *   vehicle fee  = (base + km × perKm × routeShare + ⌈extra kg⌉ × perExtraKg) × fuel factor
 *   delivery fee = normal part (cheapest fitting vehicle or courier) + cold part + out-of-route,
 *                  rounded to the rupee, then max(minimum, fee) when a fee applies.
 */

export type DeliveryStatus = 'OK' | 'BULK' | 'QUOTE_REQUIRED';

export interface DeliverySettings {
  /** Minimum fee (before GST) whenever a fee applies. */
  minFeePaise: number;
  /** A warehouse's own minimum replaces the general one. */
  warehouseMinFeePaise: Readonly<Record<string, number>>;
  /** L × B × H in mm ÷ divisor = volumetric kg (5,000,000). */
  volumetricDivisor: number;
  /** Feed-mill orders, or more billable kg than this, use the per-tonne bulk card. */
  bulkKg: number;
  /** Grams per pack when a variant has no weight: by root category, else `defaultGrams`. */
  defaultGrams: number;
  defaultGramsByCategory: Readonly<Record<string, number>>;
  /** Fuel factor on the normal vehicle fee: `stepBp` per FULL `stepPaise` of diesel vs base. */
  fuel: { basePaise: number; stepPaise: number; stepBp: number; currentPaise: number | null };
  /** Failed delivery caused by the buyer: share of the pre-discount fee (phase 8). */
  failedDeliveryBp: number;
  /** Warehouse scoring (phase 5): cost of one more parcel, and per day later than the fastest. */
  handlingPaise: number;
  latePenaltyPaise: number;
  /** Lanes: straight line × road factor (13,000 bp = × 1.3); delivery days from distance. */
  roadFactorBp: number;
  baseDeliveryDays: number;
  kmPerExtraDay: number;
}

export interface VehicleTypeRate {
  code: string;
  name: string;
  maxGrams: number;
  /** null = any distance. */
  maxKm: number | null;
  coldCapable: boolean;
  /** Courier: priced by the courier zones, not a rate card. */
  isCourier: boolean;
  /** Warehouses that have this type; null = all. */
  warehouseIds: readonly string[] | null;
  /** P8: drops a route needs to cover its day cost (dispatch hint); absent in older versions. */
  minDrops?: number | null;
}

export interface RateCard {
  vehicleCode: string;
  /** null = every warehouse (a warehouse's own card wins). */
  warehouseId: string | null;
  kind: 'NORMAL' | 'COLD';
  basePaise: number;
  includedGrams: number;
  perKmPaise: number;
  routeShareBp: number;
  perExtraKgPaise: number;
  /** COLD: extra by distance; the last band with km > overKm applies (ascending). */
  distanceBands: readonly { overKm: number; addPaise: number }[];
}

export interface CourierZone {
  /** null = beyond the previous zone. Ascending. */
  upToKm: number | null;
  /** Ascending weight bands. */
  bands: readonly { upToGrams: number; chargePaise: number; costPaise: number }[];
  /** Each extra 10 kg (or part) above the last band. */
  extraPer10Kg: { chargePaise: number; costPaise: number };
}

export interface BulkRate {
  warehouseId: string | null;
  /** null = any distance. Ascending. */
  upToKm: number | null;
  perTonnePaise: number;
  minPaise: number;
}

export interface VehicleCost {
  vehicleCode: string;
  warehouseId: string | null;
  perKmPaise: number;
  driverPaise: number;
  helperPaise: number;
  tollsPaise: number;
  routeKm: number;
  drops: number;
}

/** A published rate version (logistics-service), as every consumer stores it. */
export interface DeliveryRates {
  version: number;
  settings: DeliverySettings;
  /** Active types only (a paused type is left out of the snapshot). */
  vehicleTypes: readonly VehicleTypeRate[];
  cards: readonly RateCard[];
  courier: readonly CourierZone[];
  bulk: readonly BulkRate[];
  costs: readonly VehicleCost[];
}

export interface ShipItem {
  qty: number;
  /** Gross grams of one pack; null = unknown (category default used). */
  grams: number | null;
  lengthMm: number | null;
  widthMm: number | null;
  heightMm: number | null;
  cold: boolean;
  rootCategoryId?: string | null;
}

export interface Billable {
  grams: number;
  /** A weight was missing and a default was used. */
  estimated: boolean;
}

export interface DeliveryInput {
  warehouseId: string;
  km: number;
  normal: Billable;
  cold: Billable;
  outOfRoutePaise: number;
  /** Feed-mill buyer (bulk card whatever the weight). */
  bulkBuyer: boolean;
}

export interface DeliveryParts {
  baseDrop: number;
  distance: number;
  extraWeight: number;
  fuelAdjustment: number;
  courier: number;
  bulk: number;
  cold: number;
  outOfRoute: number;
}

export interface DeliveryQuote {
  status: DeliveryStatus;
  /** Vehicle type of the normal part (a courier code when courier wins); null = no normal items. */
  vehicleCode: string | null;
  coldVehicleCode: string | null;
  km: number;
  billable: { normal: Billable; cold: Billable };
  parts: DeliveryParts;
  /** Sum of the parts rounded to the rupee, before the minimum. */
  calculatedPaise: number;
  minimumPaise: number;
  minimumApplied: boolean;
  /** What the buyer owes before any benefit (0 when QUOTE_REQUIRED: "Contact us for a quote"). */
  fullFeePaise: number;
}

const NO_PARTS: DeliveryParts = {
  baseDrop: 0,
  distance: 0,
  extraWeight: 0,
  fuelAdjustment: 0,
  courier: 0,
  bulk: 0,
  cold: 0,
  outOfRoute: 0,
};

/** Half-up to the rupee (fees are positive). */
const toRupee = (paise: number) => Math.round(paise / 100) * 100;

/** Fuel factor in basis points (10,000 = none). Full steps only, counted toward zero. */
export const fuelFactorBp = (fuel: DeliverySettings['fuel']): number =>
  fuel.currentPaise === null || fuel.stepPaise <= 0
    ? 10_000
    : 10_000 + fuel.stepBp * Math.trunc((fuel.currentPaise - fuel.basePaise) / fuel.stepPaise);

/** Billable grams per temperature group: the higher of real and volumetric weight of the cart. */
export function billableGrams(
  items: readonly ShipItem[],
  settings: Pick<DeliverySettings, 'volumetricDivisor' | 'defaultGrams' | 'defaultGramsByCategory'>,
): { normal: Billable; cold: Billable } {
  const sum = (cold: boolean): Billable => {
    let real = 0;
    let volumetric = 0;
    let estimated = false;
    for (const i of items) {
      if (i.cold !== cold) continue;
      const grams =
        i.grams ??
        (i.rootCategoryId == null
          ? undefined
          : settings.defaultGramsByCategory[i.rootCategoryId]) ??
        settings.defaultGrams;
      if (i.grams === null) estimated = true;
      real += grams * i.qty;
      if (i.lengthMm !== null && i.widthMm !== null && i.heightMm !== null)
        volumetric +=
          ((i.lengthMm * i.widthMm * i.heightMm * 1000) / settings.volumetricDivisor) * i.qty;
    }
    return { grams: Math.ceil(Math.max(real, volumetric)), estimated };
  };
  return { normal: sum(false), cold: sum(true) };
}

const servesFrom = (v: VehicleTypeRate, warehouseId: string) =>
  v.warehouseIds === null || v.warehouseIds.includes(warehouseId);

const fits = (v: VehicleTypeRate, km: number, grams: number) =>
  grams <= v.maxGrams && (v.maxKm === null || km <= v.maxKm);

/** The warehouse's own row wins over the all-warehouses row. */
function pick<T extends { warehouseId: string | null }>(
  rows: readonly T[],
  warehouseId: string,
  match: (r: T) => boolean,
): T | undefined {
  return (
    rows.find((r) => r.warehouseId === warehouseId && match(r)) ??
    rows.find((r) => r.warehouseId === null && match(r))
  );
}

const extraKg = (card: RateCard, grams: number) =>
  Math.ceil(Math.max(0, grams - card.includedGrams) / 1000);

/** One rate card at a distance and weight (paise, unrounded parts). */
function cardFee(card: RateCard, km: number, grams: number, fuelBp: number) {
  const baseDrop = card.basePaise;
  const distance = Math.round((km * card.perKmPaise * card.routeShareBp) / 10_000);
  const extraWeight = extraKg(card, grams) * card.perExtraKgPaise;
  const band = [...card.distanceBands].reverse().find((b) => km > b.overKm)?.addPaise ?? 0;
  const raw = baseDrop + distance + extraWeight + band;
  const fuelAdjustment = Math.round((raw * (fuelBp - 10_000)) / 10_000);
  return { baseDrop, distance, extraWeight, band, fuelAdjustment, total: raw + fuelAdjustment };
}

/** Courier charge (and FarmX cost) for a distance and weight; null = over the courier's limit. */
export function courierRate(
  zones: readonly CourierZone[],
  km: number,
  grams: number,
): { chargePaise: number; costPaise: number } | null {
  const zone = zones.find((z) => z.upToKm === null || km <= z.upToKm);
  if (zone === undefined || zone.bands.length === 0) return null;
  const band = zone.bands.find((b) => grams <= b.upToGrams);
  if (band !== undefined) return { chargePaise: band.chargePaise, costPaise: band.costPaise };
  const last = zone.bands[zone.bands.length - 1];
  if (last === undefined) return null;
  const steps = Math.ceil((grams - last.upToGrams) / 10_000);
  return {
    chargePaise: last.chargePaise + steps * zone.extraPer10Kg.chargePaise,
    costPaise: last.costPaise + steps * zone.extraPer10Kg.costPaise,
  };
}

interface NormalPart {
  vehicleCode: string;
  parts: Partial<DeliveryParts>;
  total: number;
}

/** Cheapest vehicle type (or courier) that is active at the warehouse and carries the order. */
function normalPart(rates: DeliveryRates, input: DeliveryInput, fuelBp: number): NormalPart | null {
  const { km, warehouseId } = input;
  const grams = input.normal.grams;
  let best: NormalPart | null = null;
  for (const v of rates.vehicleTypes) {
    if (!servesFrom(v, warehouseId) || !fits(v, km, grams)) continue;
    let candidate: NormalPart | null = null;
    if (v.isCourier) {
      const c = courierRate(rates.courier, km, grams);
      if (c !== null)
        candidate = {
          vehicleCode: v.code,
          parts: { courier: c.chargePaise },
          total: c.chargePaise,
        };
    } else {
      const card = pick(
        rates.cards,
        warehouseId,
        (c) => c.vehicleCode === v.code && c.kind === 'NORMAL',
      );
      if (card !== undefined) {
        const f = cardFee(card, km, grams, fuelBp);
        candidate = {
          vehicleCode: v.code,
          parts: {
            baseDrop: f.baseDrop,
            distance: f.distance + f.band,
            extraWeight: f.extraWeight,
            fuelAdjustment: f.fuelAdjustment,
          },
          total: f.total,
        };
      }
    }
    if (candidate !== null && (best === null || candidate.total < best.total)) best = candidate;
  }
  return best;
}

/** Cold consignment: cheapest cold-capable type with a COLD card. No fuel factor. */
function coldPart(
  rates: DeliveryRates,
  input: DeliveryInput,
): { vehicleCode: string; total: number } | null {
  let best: { vehicleCode: string; total: number } | null = null;
  for (const v of rates.vehicleTypes) {
    if (!v.coldCapable || !servesFrom(v, input.warehouseId) || !fits(v, input.km, input.cold.grams))
      continue;
    const card = pick(
      rates.cards,
      input.warehouseId,
      (c) => c.vehicleCode === v.code && c.kind === 'COLD',
    );
    if (card === undefined) continue;
    const total = cardFee(card, input.km, input.cold.grams, 10_000).total;
    if (best === null || total < best.total) best = { vehicleCode: v.code, total };
  }
  return best;
}

function bulkPart(rates: DeliveryRates, input: DeliveryInput): number | null {
  const ordered = [...rates.bulk].sort((a, b) => (a.upToKm ?? Infinity) - (b.upToKm ?? Infinity));
  const row = pick(ordered, input.warehouseId, (r) => r.upToKm === null || input.km <= r.upToKm);
  if (row === undefined) return null;
  return Math.max(row.minPaise, Math.round((row.perTonnePaise * input.normal.grams) / 1_000_000));
}

const minimumOf = (settings: DeliverySettings, warehouseId: string) =>
  settings.warehouseMinFeePaise[warehouseId] ?? settings.minFeePaise;

/** The full delivery fee before benefits (see the file header). */
export function quoteDelivery(rates: DeliveryRates, input: DeliveryInput): DeliveryQuote {
  const minimumPaise = minimumOf(rates.settings, input.warehouseId);
  const base = {
    km: input.km,
    billable: { normal: input.normal, cold: input.cold },
    minimumPaise,
  };
  const refuse = (): DeliveryQuote => ({
    ...base,
    status: 'QUOTE_REQUIRED',
    vehicleCode: null,
    coldVehicleCode: null,
    parts: NO_PARTS,
    calculatedPaise: 0,
    minimumApplied: false,
    fullFeePaise: 0,
  });
  const parts: DeliveryParts = { ...NO_PARTS };
  let status: DeliveryStatus = 'OK';
  let vehicleCode: string | null = null;
  if (input.normal.grams > 0) {
    if (input.bulkBuyer || input.normal.grams > rates.settings.bulkKg * 1000) {
      const bulk = bulkPart(rates, input);
      if (bulk === null) return refuse();
      status = 'BULK';
      parts.bulk = bulk;
    } else {
      const normal = normalPart(rates, input, fuelFactorBp(rates.settings.fuel));
      if (normal === null) return refuse();
      vehicleCode = normal.vehicleCode;
      Object.assign(parts, normal.parts);
    }
  }
  let coldVehicleCode: string | null = null;
  if (input.cold.grams > 0) {
    const cold = coldPart(rates, input);
    if (cold === null) return refuse();
    coldVehicleCode = cold.vehicleCode;
    parts.cold = cold.total;
  }
  const goods = Object.values(parts).reduce<number>((n, p: number) => n + p, 0);
  parts.outOfRoute = goods > 0 ? input.outOfRoutePaise : 0;
  const calculatedPaise = toRupee(goods + parts.outOfRoute);
  const fullFeePaise = calculatedPaise > 0 ? Math.max(minimumPaise, calculatedPaise) : 0;
  return {
    ...base,
    status,
    vehicleCode,
    coldVehicleCode,
    parts,
    calculatedPaise,
    minimumApplied: fullFeePaise > calculatedPaise,
    fullFeePaise,
  };
}

export interface BenefitCandidate {
  source: 'PROMOTION' | 'MEMBERSHIP';
  /** Promotion id or tier code. */
  ref: string;
  savingPaise: number;
}

/**
 * Best single saving (PDF "more than one benefit"): the largest wins; on a tie the earlier
 * candidate (callers list the admin promotion first). A result between ₹0 and the minimum is
 * raised to the minimum; free stays ₹0. Savings are compared after that raise: two offers that
 * leave the buyer the same fee are a tie.
 */
export function applyDeliveryBenefit(
  fullFeePaise: number,
  candidates: readonly BenefitCandidate[],
  minimumPaise: number,
): { benefit: BenefitCandidate | null; savingPaise: number; payablePaise: number } {
  let best: BenefitCandidate | null = null;
  for (const c of candidates) {
    let payable = Math.max(0, fullFeePaise - c.savingPaise);
    if (payable > 0 && payable < minimumPaise) payable = Math.min(minimumPaise, fullFeePaise);
    const savingPaise = fullFeePaise - payable;
    if (savingPaise > (best?.savingPaise ?? 0)) best = { ...c, savingPaise };
  }
  const savingPaise = best?.savingPaise ?? 0;
  return { benefit: best, savingPaise, payablePaise: fullFeePaise - savingPaise };
}

/**
 * FarmX's cost of one shipment (internal; never shown to buyers). Vehicle: the day's fixed pay
 * shared by drops or by load, plus the running cost of this drop's share of the route:
 *   (driver + helper + tolls) × max(1 / drops, kg / max kg) + km × cost per km × route share.
 * Courier: the courier cost. null = no cost row / not carried.
 */
export function shipmentCost(
  rates: DeliveryRates,
  warehouseId: string,
  vehicleCode: string,
  km: number,
  grams: number,
  kind: RateCard['kind'] = 'NORMAL',
): number | null {
  const v = rates.vehicleTypes.find((t) => t.code === vehicleCode);
  if (v === undefined) return null;
  if (v.isCourier) return courierRate(rates.courier, km, grams)?.costPaise ?? null;
  const cost = pick(rates.costs, warehouseId, (c) => c.vehicleCode === vehicleCode);
  const card = pick(
    rates.cards,
    warehouseId,
    (c) => c.vehicleCode === vehicleCode && c.kind === kind,
  );
  if (cost === undefined || card === undefined || cost.drops <= 0 || v.maxGrams <= 0) return null;
  const fixed = cost.driverPaise + cost.helperPaise + cost.tollsPaise;
  const share = Math.max(1 / cost.drops, grams / v.maxGrams);
  return Math.round(fixed * share + (km * cost.perKmPaise * card.routeShareBp) / 10_000);
}

/**
 * The cheapest way to send one shipment from a warehouse (internal). A load heavier than every
 * vehicle is costed as several runs of one (the load share grows past 1). null = no cost rows.
 */
export function cheapestShipment(
  rates: DeliveryRates,
  warehouseId: string,
  km: number,
  grams: number,
  kind: RateCard['kind'],
): { vehicleCode: string; costPaise: number } | null {
  const usable = rates.vehicleTypes.filter(
    (v) => servesFrom(v, warehouseId) && (kind === 'NORMAL' || v.coldCapable),
  );
  const fitting = usable.filter((v) => fits(v, km, grams));
  let best: { vehicleCode: string; costPaise: number } | null = null;
  for (const v of fitting.length > 0 ? fitting : usable) {
    const costPaise = shipmentCost(rates, warehouseId, v.code, km, grams, kind);
    if (costPaise !== null && (best === null || costPaise < best.costPaise))
      best = { vehicleCode: v.code, costPaise };
  }
  return best;
}

/** Cost per drop for the admin screen: (route km × cost per km + driver + helper + tolls) ÷ drops. */
export const costPerDrop = (c: VehicleCost): number =>
  c.drops <= 0
    ? 0
    : Math.round(
        (c.routeKm * c.perKmPaise + c.driverPaise + c.helperPaise + c.tollsPaise) / c.drops,
      );

/** Default delivery days for a lane from its road km. */
export const laneDays = (
  settings: Pick<DeliverySettings, 'baseDeliveryDays' | 'kmPerExtraDay'>,
  km: number,
) =>
  settings.baseDeliveryDays +
  (settings.kmPerExtraDay > 0 ? Math.floor(km / settings.kmPerExtraDay) : 0);
