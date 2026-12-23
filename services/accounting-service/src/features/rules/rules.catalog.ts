/**
 * Accounting choices that belong to the CA. Each has a safe value today; a change is dated, so
 * entries before its first day keep the old rule. Rates are basis points (10 = 0.1 %).
 */
export type RuleValue = boolean | number | string;

export interface RuleDef {
  key: string;
  group: 'Losses' | 'TDS' | 'GST' | 'Points';
  label: string;
  help: string;
  value: RuleValue;
  options?: readonly string[];
  /** Highest whole number allowed. */
  max?: number;
}

export const RULES = [
  {
    key: 'loss.gst_reversed',
    group: 'Losses',
    label: 'Input GST on lost or damaged goods is lost',
    help: 'On: the GST is part of the loss and GSTR-3B shows it as reversed (section 17(5)(h)). Off: it stays claimable.',
    value: true,
  },
  {
    key: 'tds.vendor_enabled',
    group: 'TDS',
    label: 'Deduct TDS from vendors',
    help: 'TDS on goods, once what we bought from a vendor in the financial year is above the limit.',
    value: false,
  },
  {
    key: 'tds.vendor_bps',
    group: 'TDS',
    label: 'TDS rate on goods',
    help: 'In basis points: 10 = 0.1 %.',
    value: 10,
    max: 2_000,
  },
  {
    key: 'tds.vendor_limit_paise',
    group: 'TDS',
    label: 'Yearly purchases without TDS',
    help: 'TDS is taken only on the value above this (₹50 lakh).',
    value: 500_000_000,
    max: 100_000_000_000,
  },
  {
    key: 'tds.professional_bps',
    group: 'TDS',
    label: 'TDS rate on vets and labs',
    help: 'Professional fees: 1000 = 10 %.',
    value: 1_000,
    max: 3_000,
  },
  {
    key: 'tds.professional_limit_paise',
    group: 'TDS',
    label: 'Yearly professional fees without TDS',
    help: 'Once a vet or lab earns more than this in the year, TDS is taken on the whole amount (₹50,000).',
    value: 5_000_000,
    max: 100_000_000_000,
  },
  {
    key: 'gst.reverse_charge',
    group: 'GST',
    label: 'Reverse charge on expense bills',
    help: 'On: a bill marked "reverse charge" books GST we pay ourselves. Off: the mark is refused.',
    value: false,
  },
  {
    key: 'gst.tcs_bps',
    group: 'GST',
    label: 'GST TCS rate',
    help: '0 = off. FarmX sells in its own name, so no TCS applies until the CA says so.',
    value: 0,
    max: 200,
  },
  {
    key: 'gst.vendor_charges_bps',
    group: 'GST',
    label: 'GST on charges to vendors',
    help: 'GST inside storage, freight and other charges taken from vendors: 1800 = 18 %. 0 = none.',
    value: 0,
    max: 2_800,
  },
  {
    key: 'points.liability',
    group: 'Points',
    label: 'Earned points are a liability',
    help: 'On: points are booked when a customer earns them. Off: only when they become wallet money.',
    value: false,
  },
] as const satisfies readonly RuleDef[];

export type RuleKey = (typeof RULES)[number]['key'];
