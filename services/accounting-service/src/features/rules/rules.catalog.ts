/**
 * Accounting choices that belong to the CA. Each has a safe value today; a change is dated, so
 * entries before its first day keep the old rule. Stored in basis points and paise; people read and
 * type them as a percentage or rupees.
 */
export type RuleValue = boolean | number;

export interface RuleDef {
  key: string;
  group: 'Losses' | 'TDS' | 'GST' | 'Points' | 'Services';
  label: string;
  help: string;
  unit: 'YES_NO' | 'PERCENT' | 'RUPEES';
  value: RuleValue;
  /** Highest value allowed (basis points or paise). */
  max?: number;
}

export const RULES = [
  {
    key: 'loss.gst_reversed',
    group: 'Losses',
    label: 'Input GST on lost or damaged goods is lost',
    help: 'On: the GST is part of the loss and GSTR-3B shows it as reversed (section 17(5)(h)). Off: it stays claimable.',
    unit: 'YES_NO',
    value: true,
  },
  {
    key: 'tds.vendor_enabled',
    group: 'TDS',
    label: 'Deduct TDS from vendors',
    help: 'TDS on goods, once what we bought from a vendor in the financial year is above the limit.',
    unit: 'YES_NO',
    value: false,
  },
  {
    key: 'tds.vendor_bps',
    group: 'TDS',
    label: 'TDS rate on goods',
    help: 'On the value above the yearly limit.',
    unit: 'PERCENT',
    value: 10,
    max: 2_000,
  },
  {
    key: 'tds.vendor_limit_paise',
    group: 'TDS',
    label: 'Yearly purchases without TDS',
    help: 'TDS is taken only on the value above this (₹50 lakh).',
    unit: 'RUPEES',
    value: 500_000_000,
    max: 100_000_000_000,
  },
  {
    key: 'tds.vendor_at_dispatch',
    group: 'TDS',
    label: 'Deduct vendor TDS when the goods leave',
    help: 'On: at the purchase (dispatch). Off: when the vendor is paid.',
    unit: 'YES_NO',
    value: false,
  },
  {
    key: 'tds.professional_bps',
    group: 'TDS',
    label: 'TDS rate on vets and labs',
    help: 'Professional fees.',
    unit: 'PERCENT',
    value: 1_000,
    max: 3_000,
  },
  {
    key: 'tds.professional_limit_paise',
    group: 'TDS',
    label: 'Yearly professional fees without TDS',
    help: 'Once a vet or lab earns more than this in the year, TDS is taken on the whole amount (₹50,000).',
    unit: 'RUPEES',
    value: 5_000_000,
    max: 100_000_000_000,
  },
  {
    key: 'gst.reverse_charge',
    group: 'GST',
    label: 'Reverse charge on expense bills',
    help: 'On: a bill marked "reverse charge" books GST we pay ourselves. Off: the mark is refused.',
    unit: 'YES_NO',
    value: false,
  },
  {
    key: 'gst.tcs_bps',
    group: 'GST',
    label: 'GST TCS rate',
    help: '0 = off. FarmX sells in its own name, so no TCS applies until the CA says so.',
    unit: 'PERCENT',
    value: 0,
    max: 200,
  },
  {
    key: 'gst.vendor_charges_bps',
    group: 'GST',
    label: 'GST on charges to vendors',
    help: 'GST inside storage, freight and other charges taken from vendors. 0 = none.',
    unit: 'PERCENT',
    value: 0,
    max: 2_800,
  },
  {
    key: 'gst.vet_bps',
    group: 'GST',
    label: 'GST on vet consultations',
    help: 'Inside the fee the farmer pays. 0 = none: the farmer gets a bill of supply.',
    unit: 'PERCENT',
    value: 0,
    max: 2_800,
  },
  {
    key: 'gst.lab_bps',
    group: 'GST',
    label: 'GST on lab tests',
    help: 'Inside the fee the farmer pays. 0 = none: the farmer gets a bill of supply.',
    unit: 'PERCENT',
    value: 0,
    max: 2_800,
  },
  {
    key: 'share.vet_bps',
    group: 'Services',
    label: "Vet's part of the consultation fee",
    help: 'What we owe an outside vet for a finished consultation. FarmX vets get a salary: nothing is booked.',
    unit: 'PERCENT',
    value: 10_000,
    max: 10_000,
  },
  {
    key: 'share.lab_bps',
    group: 'Services',
    label: "Lab's part of the test fee",
    help: 'What we owe a lab for a finished test.',
    unit: 'PERCENT',
    value: 10_000,
    max: 10_000,
  },
  {
    key: 'points.liability',
    group: 'Points',
    label: 'Earned points are a liability',
    help: 'On: at each month end the points customers hold are booked at their value. Off: only when they become wallet money.',
    unit: 'YES_NO',
    value: false,
  },
] as const satisfies readonly RuleDef[];

export type RuleKey = (typeof RULES)[number]['key'];

/** As a person reads it: Yes, 0.1 %, ₹50,00,000. */
export const ruleText = (r: Pick<RuleDef, 'unit'>, value: RuleValue): string =>
  typeof value === 'boolean'
    ? value
      ? 'Yes'
      : 'No'
    : r.unit === 'PERCENT'
      ? `${String(value / 100)} %`
      : `₹${(value / 100).toLocaleString('en-IN')}`;

/** What a person typed, as it is stored; null = not a value of this rule. */
export const parseRule = (r: Pick<RuleDef, 'unit'>, text: string): RuleValue | null => {
  const t = text.trim().toLowerCase();
  if (r.unit === 'YES_NO') return t === 'yes' ? true : t === 'no' ? false : null;
  const n = t.replace(/[₹%,\s]/g, '');
  return /^\d+(\.\d{1,2})?$/.test(n) ? Math.round(Number(n) * 100) : null;
};
