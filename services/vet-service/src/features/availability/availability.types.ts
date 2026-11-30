import type { ConsultMode } from '../../adapters/modes.js';

/** One weekly window as the API sends it ("08:00"–"17:00", IST). */
export interface RuleInput {
  /** 1 = Monday … 7 = Sunday */
  weekday: number;
  start: string;
  end: string;
  slotMinutes: number;
  modes: ConsultMode[];
  validFrom?: string | null;
  validTo?: string | null;
}

export interface TimeOffInput {
  /** ISO instants. */
  startsAt: string;
  endsAt: string;
  reason?: string;
}

export interface HolidayInput {
  /** `YYYY-MM-DD` (IST) */
  date: string;
  name: string;
  /** null = every vet; else the vets of this warehouse. */
  nodeId?: string | null;
}
