import type { DeliveryRates, DeliverySettings } from '@farmx/infra/delivery';

import type {
  BulkRow,
  CardRow,
  CostRow,
  CourierRow,
  SettingsRow,
  VehicleTypeRow,
} from './deliveryrates.types.js';

export interface DraftRows {
  settings: SettingsRow;
  minimums: readonly { warehouseId: string; minFeePaise: number }[];
  fuelPaise: number | null;
  vehicleTypes: readonly VehicleTypeRow[];
  costs: readonly CostRow[];
  cards: readonly CardRow[];
  courier: readonly CourierRow[];
  bulk: readonly BulkRow[];
}

export const settingsOf = (
  s: SettingsRow,
  minimums: DraftRows['minimums'],
  fuelPaise: number | null,
): DeliverySettings => ({
  minFeePaise: s.minFeePaise,
  warehouseMinFeePaise: Object.fromEntries(minimums.map((m) => [m.warehouseId, m.minFeePaise])),
  volumetricDivisor: s.volumetricDivisor,
  bulkKg: s.bulkKg,
  defaultGrams: s.defaultGrams,
  defaultGramsByCategory: s.defaultGramsByCategory,
  fuel: {
    basePaise: s.fuelBasePaise,
    stepPaise: s.fuelStepPaise,
    stepBp: s.fuelStepBp,
    currentPaise: fuelPaise,
  },
  failedDeliveryBp: s.failedDeliveryBp,
  handlingPaise: s.handlingPaise,
  latePenaltyPaise: s.latePenaltyPaise,
  roadFactorBp: s.roadFactorBp,
  baseDeliveryDays: s.baseDeliveryDays,
  kmPerExtraDay: s.kmPerExtraDay,
});

const nullsLast = (a: number | null, b: number | null) =>
  (a ?? Number.MAX_SAFE_INTEGER) - (b ?? Number.MAX_SAFE_INTEGER);

/**
 * D-80: the draft tables → one `DeliveryRates` snapshot (pure). Paused types and the rows of
 * paused types are left out. `issues` = reasons the snapshot cannot be published.
 */
export function buildSnapshot(
  rows: DraftRows,
  version: number,
): { rates: DeliveryRates; issues: { path: string; message: string }[] } {
  const active = rows.vehicleTypes.filter((t) => t.status === 'ACTIVE');
  const codes = new Map(active.map((t) => [t.id, t.code]));
  const withCode = <T extends { vehicleTypeId: string }>(list: readonly T[]) =>
    list.flatMap((row) => {
      const vehicleCode = codes.get(row.vehicleTypeId);
      return vehicleCode === undefined ? [] : [{ ...row, vehicleCode }];
    });
  const issues: { path: string; message: string }[] = [];
  if (active.length === 0)
    issues.push({ path: 'vehicleTypes', message: 'At least one ACTIVE vehicle type is needed' });
  const cards = withCode(rows.cards);
  for (const t of active) {
    if (t.isCourier) continue;
    if (!cards.some((c) => c.vehicleTypeId === t.id))
      issues.push({ path: `cards.${t.code}`, message: `${t.code} has no rate card` });
    if (!rows.costs.some((c) => c.vehicleTypeId === t.id))
      issues.push({ path: `costs.${t.code}`, message: `${t.code} has no running cost` });
  }
  if (active.some((t) => t.isCourier) && rows.courier.length === 0)
    issues.push({
      path: 'courier',
      message: 'A courier type is ACTIVE but no courier zone exists',
    });
  if (!cards.some((c) => c.kind === 'NORMAL'))
    issues.push({ path: 'cards', message: 'No NORMAL rate card for an ACTIVE vehicle type' });
  const rates: DeliveryRates = {
    version,
    settings: settingsOf(rows.settings, rows.minimums, rows.fuelPaise),
    vehicleTypes: active.map((t) => ({
      code: t.code,
      name: t.name,
      maxGrams: t.maxGrams,
      maxKm: t.maxKm,
      coldCapable: t.coldCapable,
      isCourier: t.isCourier,
      warehouseIds: t.warehouseIds.length === 0 ? null : [...t.warehouseIds],
      minDrops: t.minDrops,
    })),
    cards: cards.map((c) => ({
      vehicleCode: c.vehicleCode,
      warehouseId: c.warehouseId,
      kind: c.kind,
      basePaise: c.basePaise,
      includedGrams: c.includedGrams,
      perKmPaise: c.perKmPaise,
      routeShareBp: c.routeShareBp,
      perExtraKgPaise: c.perExtraKgPaise,
      distanceBands: [...c.distanceBands].sort((a, b) => a.overKm - b.overKm),
    })),
    courier: [...rows.courier]
      .sort((a, b) => nullsLast(a.upToKm, b.upToKm))
      .map((z) => ({
        upToKm: z.upToKm,
        bands: [...z.bands].sort((a, b) => a.upToGrams - b.upToGrams),
        extraPer10Kg: { chargePaise: z.extraChargePaise, costPaise: z.extraCostPaise },
      })),
    bulk: [...rows.bulk]
      .sort((a, b) => nullsLast(a.upToKm, b.upToKm))
      .map((b) => ({
        warehouseId: b.warehouseId,
        upToKm: b.upToKm,
        perTonnePaise: b.perTonnePaise,
        minPaise: b.minPaise,
      })),
    costs: withCode(rows.costs).map((c) => ({
      vehicleCode: c.vehicleCode,
      warehouseId: c.warehouseId,
      perKmPaise: c.perKmPaise,
      driverPaise: c.driverPaise,
      helperPaise: c.helperPaise,
      tollsPaise: c.tollsPaise,
      routeKm: c.routeKm,
      drops: c.drops,
    })),
  };
  return { rates, issues };
}
