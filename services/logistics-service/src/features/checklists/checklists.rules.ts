/** One start-of-shift check (PRD FR-DRV-001). NUMBER items may carry a range (e.g. reefer 2–8 °C). */
export interface ChecklistItem {
  key: string;
  label: string;
  kind: 'CHECK' | 'NUMBER';
  required: boolean;
  /** A failed blocking item stops the shift (or only cold loads when `coldOnly`). */
  blocking: boolean;
  coldOnly: boolean;
  min?: number;
  max?: number;
  unit?: string;
}

export interface ChecklistAnswer {
  key: string;
  ok: boolean;
  value?: number | null;
}

/** Built-in templates, used while no ACTIVE template of that kind exists. */
export const DEFAULT_TEMPLATES: Record<
  'ALL' | 'REFRIGERATED',
  { code: string; items: ChecklistItem[] }
> = {
  ALL: {
    code: 'DEFAULT_ALL',
    items: [
      {
        key: 'tyres',
        label: 'Tyres and spare in good condition',
        kind: 'CHECK',
        required: true,
        blocking: true,
        coldOnly: false,
      },
      {
        key: 'brakes',
        label: 'Brakes working',
        kind: 'CHECK',
        required: true,
        blocking: true,
        coldOnly: false,
      },
      {
        key: 'lights',
        label: 'Lights, indicators and horn working',
        kind: 'CHECK',
        required: true,
        blocking: true,
        coldOnly: false,
      },
      {
        key: 'documents',
        label: 'RC, insurance, permit and PUC in the vehicle',
        kind: 'CHECK',
        required: true,
        blocking: true,
        coldOnly: false,
      },
      {
        key: 'cargo_clean',
        label: 'Cargo area clean and dry',
        kind: 'CHECK',
        required: true,
        blocking: false,
        coldOnly: false,
      },
      {
        key: 'fuel_pct',
        label: 'Fuel level',
        kind: 'NUMBER',
        required: true,
        blocking: false,
        coldOnly: false,
        min: 0,
        max: 100,
        unit: '%',
      },
    ],
  },
  REFRIGERATED: {
    code: 'DEFAULT_REFRIGERATED',
    items: [
      {
        key: 'reefer_running',
        label: 'Reefer unit running',
        kind: 'CHECK',
        required: true,
        blocking: true,
        coldOnly: true,
      },
      {
        key: 'precool_c',
        label: 'Cargo box pre-cooled',
        kind: 'NUMBER',
        required: true,
        blocking: true,
        coldOnly: true,
        min: 2,
        max: 8,
        unit: '°C',
      },
      {
        key: 'door_seals',
        label: 'Door seals intact',
        kind: 'CHECK',
        required: true,
        blocking: true,
        coldOnly: true,
      },
      {
        key: 'logger_ready',
        label: 'Temperature logger present and charged',
        kind: 'CHECK',
        required: true,
        blocking: true,
        coldOnly: true,
      },
    ],
  },
};

/**
 * Checks the answers: `missing` required keys, `failed` blocking keys (stop the shift) and
 * `coldFailed` blocking cold-only keys (shift opens, cold loads blocked). A NUMBER outside its
 * range counts as not OK.
 */
export function evaluate(items: readonly ChecklistItem[], answers: readonly ChecklistAnswer[]) {
  const byKey = new Map(answers.map((a) => [a.key, a] as const));
  const missing: string[] = [];
  const failed: string[] = [];
  const coldFailed: string[] = [];
  for (const item of items) {
    const a = byKey.get(item.key);
    if (
      a === undefined ||
      (item.kind === 'NUMBER' && (a.value === undefined || a.value === null))
    ) {
      if (item.required) missing.push(item.key);
      continue;
    }
    const v = a.value ?? null;
    const inRange =
      item.kind !== 'NUMBER' ||
      (v !== null &&
        (item.min === undefined || v >= item.min) &&
        (item.max === undefined || v <= item.max));
    if ((a.ok && inRange) || !item.blocking) continue;
    (item.coldOnly ? coldFailed : failed).push(item.key);
  }
  return { missing, failed, coldFailed };
}
