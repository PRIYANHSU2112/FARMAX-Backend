/** Value list of the Prisma enum `VetOptionKind` (drift-tested). */
export const OPTION_KINDS = ['SPECIALITY', 'LANGUAGE', 'DISEASE_TAG', 'REVIEW_TAG'] as const;
export type OptionKind = (typeof OPTION_KINDS)[number];

/** farm-service production types a SPECIALITY can match (vet ↔ farm matching). */
export const FARM_PRODUCTION_TYPES = [
  'LAYER',
  'BROILER',
  'BROILER_BREEDER',
  'LAYER_BREEDER',
  'HATCHERY',
  'FEED_MILL',
  'BACKYARD',
] as const;

export interface OptionMeta {
  productionTypes?: string[];
}

export interface OptionInput {
  kind: OptionKind;
  code: string;
  label: string;
  sortOrder?: number;
  meta?: OptionMeta;
}

export interface OptionUpdate {
  label?: string;
  sortOrder?: number;
  active?: boolean;
  meta?: OptionMeta;
}

/** What other features read: every option (active or not, so old codes still get a label). */
export interface OptionEntry {
  code: string;
  label: string;
  active: boolean;
  sortOrder: number;
  meta: OptionMeta;
}

export type OptionSnapshot = Record<OptionKind, OptionEntry[]>;
