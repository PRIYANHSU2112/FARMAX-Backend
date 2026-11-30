import type { ClinicalFacts } from '../../adapters/product-client.js';
import { addDays } from '../../middleware/http.js';
import type { DoseUnit, RxFrequency, RxRoute, RxWarningType } from './prescriptions.types.js';

/**
 * Pure prescription rules (no I/O; unit-tested): the quantity formulas (#13), withdrawal limits,
 * warnings, the signed payload (#52) and safe dates.
 */

// ── dosing ──

export const timesPerDayOf = (f: RxFrequency): number =>
  f === 'TWICE_DAILY' ? 2 : f === 'THRICE_DAILY' ? 3 : 1;

/** Days on which a dose is given within the course. */
export const dosingDaysOf = (f: RxFrequency, durationDays: number): number =>
  f === 'ONCE'
    ? 1
    : f === 'ALTERNATE_DAYS'
      ? Math.ceil(durationDays / 2)
      : f === 'WEEKLY'
        ? Math.ceil(durationDays / 7)
        : durationDays;

/** Unit → base (mg for mass, ml for volume, 1 for counts). */
const UNITS: Record<string, { dim: 'MASS' | 'VOLUME' | 'COUNT'; factor: number }> = {
  MCG: { dim: 'MASS', factor: 0.001 },
  MG: { dim: 'MASS', factor: 1 },
  G: { dim: 'MASS', factor: 1000 },
  GM: { dim: 'MASS', factor: 1000 },
  KG: { dim: 'MASS', factor: 1_000_000 },
  ML: { dim: 'VOLUME', factor: 1 },
  L: { dim: 'VOLUME', factor: 1000 },
  LTR: { dim: 'VOLUME', factor: 1000 },
  DOSE: { dim: 'COUNT', factor: 1 },
  DOSES: { dim: 'COUNT', factor: 1 },
  DS: { dim: 'COUNT', factor: 1 },
};
const unitOf = (code: string | null) => (code === null ? undefined : UNITS[code.toUpperCase()]);

const fmt = (n: number, digits = 3) =>
  n.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: 0 });

/** Round UP to 3 decimals (never prescribe less than computed) → fixed-scale string. */
export const ceil3 = (n: number): string => (Math.ceil(n * 1000 - 1e-6) / 1000).toFixed(3);

export interface QuantityInput {
  doseUnit: DoseUnit;
  dose: number;
  frequency: RxFrequency;
  durationDays: number;
  treatedBirds: number;
  avgWeightKg: number | null;
  waterLitresPerDay: number | null;
  feedKgPerDay: number | null;
  product: Pick<ClinicalFacts, 'packUnit' | 'ingredients'>;
}

export type QuantityResult =
  | { ok: true; qty: string; formula: string; calc: Record<string, number | string | null> }
  | { ok: false; field: string; message: string };

/**
 * The quantity of product (in the pack's base unit) for the whole course (#13): the base is Σ
 * affected birds of all linked flocks. mg/kg doses need the bird weight and a mass/volume
 * concentration of the primary active; water / feed doses need the daily water / feed. When the
 * unit cannot convert to the pack unit the vet must state the quantity (quantityOverride).
 */
export const computeQuantity = (q: QuantityInput): QuantityResult => {
  const times = timesPerDayOf(q.frequency);
  const days = dosingDaysOf(q.frequency, q.durationDays);
  const pack = unitOf(q.product.packUnit);
  const toPack = (amountBase: number, dim: 'MASS' | 'VOLUME' | 'COUNT'): QuantityResult | number =>
    pack?.dim !== dim
      ? {
          ok: false,
          field: 'quantityOverride',
          message: `cannot convert to the pack unit ${q.product.packUnit}; state the quantity`,
        }
      : amountBase / pack.factor;
  const calc = { treatedBirds: q.treatedBirds, timesPerDay: times, dosingDays: days };

  if (q.doseUnit === 'MG_PER_KG_PER_DAY' || q.doseUnit === 'MG_PER_KG_PER_DOSE') {
    if (q.avgWeightKg === null || q.avgWeightKg <= 0)
      return {
        ok: false,
        field: 'avgWeightKg',
        message: 'is needed for a mg/kg dose (no weight on record)',
      };
    const active = q.product.ingredients[0];
    const strengthUnit = unitOf(active?.unit ?? null);
    const perUnit = unitOf(active?.perUnit ?? null);
    if (
      active === undefined ||
      strengthUnit?.dim !== 'MASS' ||
      perUnit === undefined ||
      perUnit.dim === 'COUNT'
    )
      return {
        ok: false,
        field: 'quantityOverride',
        message: 'the product has no mass concentration of its active; state the quantity',
      };
    const perDose = q.doseUnit === 'MG_PER_KG_PER_DOSE' ? times : 1;
    const activeMg = q.dose * q.avgWeightKg * q.treatedBirds * perDose * days;
    const concMgPerBase =
      (Number(active.strength) * strengthUnit.factor) /
      (Number(active.perQuantity ?? '1') * perUnit.factor);
    const productBase = activeMg / concMgPerBase;
    const amount = toPack(productBase, perUnit.dim);
    if (typeof amount !== 'number') return amount;
    const qty = ceil3(amount);
    const per = Number(active.perQuantity ?? '1');
    const conc = `${fmt(Number(active.strength))} ${active.unit.toLowerCase()}/${per === 1 ? '' : fmt(per)}${(active.perUnit ?? '').toLowerCase()}`;
    return {
      ok: true,
      qty,
      formula: `${fmt(q.dose)} mg/kg × ${fmt(q.avgWeightKg)} kg × ${fmt(q.treatedBirds, 0)} birds${perDose > 1 ? ` × ${String(perDose)} doses/day` : ''} × ${String(days)} days = ${fmt(activeMg, 0)} mg ÷ ${conc} = ${qty} ${q.product.packUnit.toLowerCase()}`,
      calc: { ...calc, avgWeightKg: q.avgWeightKg, activeMg, concentration: conc },
    };
  }
  if (q.doseUnit === 'ML_PER_L_WATER' || q.doseUnit === 'G_PER_L_WATER') {
    if (q.waterLitresPerDay === null || q.waterLitresPerDay <= 0)
      return { ok: false, field: 'waterLitresPerDay', message: 'is needed for a water dose' };
    const ml = q.doseUnit === 'ML_PER_L_WATER';
    const base = q.dose * q.waterLitresPerDay * days * (ml ? 1 : 1000);
    const amount = toPack(base, ml ? 'VOLUME' : 'MASS');
    if (typeof amount !== 'number') return amount;
    const qty = ceil3(amount);
    return {
      ok: true,
      qty,
      formula: `${fmt(q.dose)} ${ml ? 'ml' : 'g'}/L × ${fmt(q.waterLitresPerDay)} L/day × ${String(days)} days = ${qty} ${q.product.packUnit.toLowerCase()}`,
      calc: { ...calc, waterLitresPerDay: q.waterLitresPerDay },
    };
  }
  if (q.doseUnit === 'G_PER_KG_FEED') {
    if (q.feedKgPerDay === null || q.feedKgPerDay <= 0)
      return { ok: false, field: 'feedKgPerDay', message: 'is needed for a feed dose' };
    const amount = toPack(q.dose * q.feedKgPerDay * days * 1000, 'MASS');
    if (typeof amount !== 'number') return amount;
    const qty = ceil3(amount);
    return {
      ok: true,
      qty,
      formula: `${fmt(q.dose)} g/kg feed × ${fmt(q.feedKgPerDay)} kg/day × ${String(days)} days = ${qty} ${q.product.packUnit.toLowerCase()}`,
      calc: { ...calc, feedKgPerDay: q.feedKgPerDay },
    };
  }
  // DOSE_PER_BIRD (vaccines, tablets): doses = dose × birds × times/day × dosing days.
  const doses = q.dose * q.treatedBirds * times * days;
  const amount = toPack(doses, 'COUNT');
  if (typeof amount !== 'number') return amount;
  const qty = ceil3(amount);
  return {
    ok: true,
    qty,
    formula: `${fmt(q.dose)} dose/bird × ${fmt(q.treatedBirds, 0)} birds${times > 1 ? ` × ${String(times)}/day` : ''} × ${String(days)} = ${qty} ${q.product.packUnit.toLowerCase()}`,
    calc,
  };
};

/**
 * Withdrawal days of a line: the label value or ABOVE it (422 below); a label that does not state
 * it needs the vet's value (null is never treated as 0).
 */
export const withdrawalOf = (
  label: number | null,
  given: number | undefined,
): { ok: true; days: number } | { ok: false; message: string } => {
  if (given === undefined)
    return label === null
      ? { ok: false, message: 'the label does not state it; enter the withdrawal days' }
      : { ok: true, days: label };
  if (label !== null && given < label)
    return {
      ok: false,
      message: `can only be raised above the label value (${String(label)} days)`,
    };
  return { ok: true, days: given };
};

// ── warnings ──

export interface WarningOut {
  type: RxWarningType;
  lineNo: number | null;
  message: string;
  relatedRxId: string | null;
}

/** Molecule key: lower-case ingredient name without salt words ("enrofloxacin hcl" → "enrofloxacin"). */
export const moleculeOf = (name: string): string =>
  name
    .toLowerCase()
    .replace(
      /\b(hcl|hydrochloride|sodium|potassium|sulphate|sulfate|phosphate|tartrate|base)\b/g,
      '',
    )
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/**
 * DUPLICATE_THERAPY (the same molecule in an Rx in force on one of these flocks), INTERACTION
 * (a configured molecule pair, here or with an Rx in force), OFF_LABEL (species / route not on
 * the label). Every warning must be acknowledged with a reason at issue.
 */
export const warningsFor = (input: {
  lines: {
    lineNo: number;
    molecules: string[];
    route: RxRoute;
    product: ClinicalFacts;
    birdTypes: string[];
  }[];
  liveRx: { rxId: string; rxNo: string | null; molecules: string[] }[];
  interactions: readonly { a: string; b: string; note: string }[];
  speciesFor: Readonly<Record<string, readonly string[]>>;
}): WarningOut[] => {
  const out: WarningOut[] = [];
  for (const line of input.lines) {
    for (const rx of input.liveRx) {
      const same = line.molecules.find((m) => rx.molecules.includes(m));
      if (same !== undefined)
        out.push({
          type: 'DUPLICATE_THERAPY',
          lineNo: line.lineNo,
          message: `${same} is already prescribed for this flock (${rx.rxNo ?? 'another Rx'})`,
          relatedRxId: rx.rxId,
        });
    }
    if (line.product.species.length > 0) {
      const wanted = new Set(
        line.birdTypes.flatMap((b) => input.speciesFor[b] ?? []).map((s) => s.toUpperCase()),
      );
      if (!line.product.species.some((s) => wanted.has(s.toUpperCase())))
        out.push({
          type: 'OFF_LABEL',
          lineNo: line.lineNo,
          message: `${line.product.productName} is not labelled for ${line.birdTypes.join(', ')}`,
          relatedRxId: null,
        });
    }
    if (
      line.product.routes.length > 0 &&
      !line.product.routes.map((r) => r.toUpperCase()).includes(line.route)
    )
      out.push({
        type: 'OFF_LABEL',
        lineNo: line.lineNo,
        message: `${line.product.productName} is not labelled for route ${line.route}`,
        relatedRxId: null,
      });
  }
  const here = input.lines.map((l) => ({ lineNo: l.lineNo, molecules: l.molecules }));
  for (const pair of input.interactions) {
    const a = moleculeOf(pair.a);
    const b = moleculeOf(pair.b);
    const lineA = here.find((l) => l.molecules.includes(a));
    const lineB = here.find((l) => l.molecules.includes(b));
    const rxB = input.liveRx.find((r) => r.molecules.includes(b));
    const rxA = input.liveRx.find((r) => r.molecules.includes(a));
    if (lineA !== undefined && (lineB !== undefined || rxB !== undefined))
      out.push({
        type: 'INTERACTION',
        lineNo: lineA.lineNo,
        message: `${a} + ${b}: ${pair.note}`,
        relatedRxId: rxB?.rxId ?? null,
      });
    else if (lineB !== undefined && rxA !== undefined)
      out.push({
        type: 'INTERACTION',
        lineNo: lineB.lineNo,
        message: `${b} + ${a}: ${pair.note}`,
        relatedRxId: rxA.rxId,
      });
  }
  return out;
};

/** Every warning needs an acknowledgement (type + line) with a reason; returns the missing ones. */
export const unacknowledged = (
  warnings: readonly WarningOut[],
  acks: readonly { type: string; lineNo?: number; overrideReason: string }[],
): WarningOut[] =>
  warnings.filter(
    (w) =>
      !acks.some(
        (a) =>
          a.type === w.type &&
          (a.lineNo ?? null) === w.lineNo &&
          a.overrideReason.trim().length >= 5,
      ),
  );

// ── dates ──

/** Last planned dose day and the egg / meat safe days (IST dates; safe = last dose + days). */
export const safeDates = (
  startDate: string,
  items: readonly { durationDays: number; withdrawalEggDays: number; withdrawalMeatDays: number }[],
) => {
  const lastDose = addDays(startDate, Math.max(1, ...items.map((i) => i.durationDays)) - 1);
  return {
    lastDoseOn: lastDose,
    eggsSafeOn: addDays(lastDose, Math.max(0, ...items.map((i) => i.withdrawalEggDays))),
    meatSafeOn: addDays(lastDose, Math.max(0, ...items.map((i) => i.withdrawalMeatDays))),
  };
};

// ── signing ──

/**
 * The signed fields of an issued prescription (#52): every decimal is a fixed-scale string, every
 * date a `YYYY-MM-DD` string and the issue time RFC 3339 UTC with ms; only small integers stay
 * numbers. Key order does not matter (canonical JSON sorts keys).
 */
export const signedPayloadOf = (input: {
  rxNo: string;
  farmId: string;
  vetId: string;
  vetRegistration: { council: string; no: string };
  consultationId: string | null;
  issuedAt: Date;
  validTill: string;
  provisionalDiagnosis: string;
  isAntimicrobial: boolean;
  flocks: {
    flockId: string;
    shedName: string;
    birdType: string;
    strengthSnapshot: number;
    affectedCount: number;
  }[];
  items: {
    lineNo: number;
    variantId: string;
    productName: string;
    activeText: string;
    dose: string;
    doseUnit: string;
    route: string;
    frequency: string;
    durationDays: number;
    prescribedQty: string;
    packUnit: string;
    withdrawalEggDays: number;
    withdrawalMeatDays: number;
  }[];
}) => ({
  v: 1,
  rxNo: input.rxNo,
  farmId: input.farmId,
  vetId: input.vetId,
  vetRegistration: input.vetRegistration,
  consultationId: input.consultationId,
  issuedAt: input.issuedAt.toISOString(),
  validTill: input.validTill,
  provisionalDiagnosis: input.provisionalDiagnosis,
  isAntimicrobial: input.isAntimicrobial,
  flocks: [...input.flocks].sort((a, b) => (a.flockId < b.flockId ? -1 : 1)),
  items: [...input.items].sort((a, b) => a.lineNo - b.lineNo),
});

/** "f9a87d…8f2c" (the screen shows the first / last characters). */
export const shortHash = (hash: string): string => `${hash.slice(0, 6)}…${hash.slice(-4)}`;
