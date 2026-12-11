import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** MKT activation energy over the gas constant (ΔH = 83.144 kJ/mol, R = 8.3144 J/mol·K). */
export const DH_OVER_R = 10_000;

/** One reading's MKT term: exp(−ΔH / R·T), T in kelvin. */
export const arrTerm = (tempC: number): number => Math.exp(-DH_OVER_R / (tempC + 273.15));

/** Mean kinetic temperature (°C, 2 dp) from Σ terms and the count; null without readings. */
export const mkt = (arrSum: number, count: number): number | null => {
  if (count <= 0 || arrSum <= 0) return null;
  return Math.round((DH_OVER_R / -Math.log(arrSum / count) - 273.15) * 100) / 100;
};

/** Escalation levels of an excursion. */
export const LEVEL = { ALERT: 0, WARNING: 1, CRITICAL: 2, HOLD: 3 } as const;
export const LEVEL_LABEL = ['Alert', 'Warning', 'Critical', 'Stock on hold'] as const;

/** Policy values the evaluation needs (numbers). */
export interface Limits {
  policyId: string | null;
  minC: number;
  maxC: number;
  hardMinC: number;
  hardMaxC: number;
  warnAfterMin: number;
  criticalAfterMin: number;
  holdAfterMin: number;
  spikeDeltaC: number | null;
  spikeWithinSec: number | null;
  offlineAfterMin: number;
}

/**
 * No ACTIVE policy for the room: the room's own range (2–8 °C for a CC_REF room without one), ±3 °C
 * hard limits, 15 / 30 / 60 minutes. A room with no range at all is not watched.
 */
export const defaultLimits = (zone: { minTempC: number | null; maxTempC: number | null; temperatureClass: string }): Limits | null => {
  const fallback: Record<string, [number, number]> = { CC_REF: [2, 8], CC_FRZ: [-30, -15], AMB_CTL: [15, 25] };
  const f = fallback[zone.temperatureClass];
  const minC = zone.minTempC ?? f?.[0];
  const maxC = zone.maxTempC ?? f?.[1];
  if (minC === undefined || maxC === undefined) return null;
  return {
    policyId: null,
    minC,
    maxC,
    hardMinC: minC - 3,
    hardMaxC: maxC + 3,
    warnAfterMin: 15,
    criticalAfterMin: 30,
    holdAfterMin: 60,
    spikeDeltaC: null,
    spikeWithinSec: null,
    offlineAfterMin: 30,
  };
};

/** HIGH / LOW outside [minC, maxC]; null = in range. */
export const outOfRange = (t: number, l: Limits): 'HIGH' | 'LOW' | null => (t > l.maxC ? 'HIGH' : t < l.minC ? 'LOW' : null);

/** Beyond the hard limits, or a rise of spikeDeltaC within spikeWithinSec: straight to hold. */
export const isSpike = (t: number, prev: { tempC: number; at: Date } | null, at: Date, l: Limits): boolean =>
  t > l.hardMaxC ||
  t < l.hardMinC ||
  (l.spikeDeltaC !== null &&
    l.spikeWithinSec !== null &&
    prev !== null &&
    t - prev.tempC >= l.spikeDeltaC &&
    at.getTime() - prev.at.getTime() <= l.spikeWithinSec * 1000);

/** Level due `minutes` after the start (timed escalation). */
export const levelDue = (minutes: number, l: Limits): number =>
  minutes >= l.holdAfterMin ? LEVEL.HOLD : minutes >= l.criticalAfterMin ? LEVEL.CRITICAL : minutes >= l.warnAfterMin ? LEVEL.WARNING : LEVEL.ALERT;

/** Minutes after the start at which `level` is due. */
export const minutesFor = (level: number, l: Limits): number =>
  level >= LEVEL.HOLD ? l.holdAfterMin : level === LEVEL.CRITICAL ? l.criticalAfterMin : l.warnAfterMin;

// ── gateway keys: `kid.secret`, sha256(secret) stored ──

export const newGatewayKey = () => {
  const kid = `gk_${randomBytes(8).toString('hex')}`;
  const secret = randomBytes(24).toString('base64url');
  return { kid, secret, key: `${kid}.${secret}`, hash: sha256(secret) };
};

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Constant-time compare of a presented secret with the stored hash. */
export const keyMatches = (secret: string, hash: string): boolean => {
  const a = Buffer.from(sha256(secret), 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
};

/** `kid.secret` → parts, or null when malformed. */
export const parseKey = (raw: string | undefined): { kid: string; secret: string } | null => {
  const m = /^(gk_[0-9a-f]{16})\.([A-Za-z0-9_-]{20,64})$/.exec(raw ?? '');
  return m === null ? null : { kid: m[1] ?? '', secret: m[2] ?? '' };
};

/** Coolant packs older than this since conditioning are refused at packing. */
export const COOLANT_VALID_HOURS = 24;
