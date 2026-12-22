/**
 * D-81: the FarmX Vet app's own shapes (`farmX-Vet/src/domain/types.ts`). The vet app reads these
 * composite views as they are, so its screens never change. Optional fields are left out (never
 * null) where the app type is optional.
 */
export type ISO = string;
export type AppMode = 'CHAT' | 'VOICE' | 'VIDEO';
export type BirdType = 'LAYER' | 'BROILER' | 'BREEDER' | 'PULLET' | 'COCKEREL';

export interface AppFarm {
  id: string;
  code: string;
  name: string;
  farmerName: string;
  village: string;
  district: string;
  state: string;
  productionTypes: BirdType[];
}

export interface AppDay {
  date: string;
  deaths: number;
  /** Birds alive at the start of the day. */
  birds: number;
  eggs?: number;
}

export interface AppFlock {
  id: string;
  farmId: string;
  shed: string;
  birdType: BirdType;
  ageDays: number;
  startCount: number;
  count: number;
  avgWeightKg: number;
  trend: AppDay[];
}

export interface AppAttachment {
  id: string;
  kind: 'IMAGE' | 'VIDEO' | 'PDF';
  name: string;
  uri?: string;
}

export type AppEventType =
  | 'CREATED'
  | 'ASSIGNED'
  | 'STARTED'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'MISSED'
  | 'RX_ISSUED'
  | 'NOTES_FINAL'
  | 'LAB_REQUESTED';

export interface AppNotes {
  history: string;
  observations: string;
  provisionalDiagnosis: string;
  differentials: string[];
  advice: string;
  savedAt?: ISO;
  finalizedAt?: ISO;
  addenda: { id: string; text: string; at: ISO }[];
}

export interface AppFollowUp {
  id: string;
  type: string;
  status: string;
  dueDate?: ISO;
  condition?: string;
  note?: string;
}

export interface AppCall {
  id: string;
  mode: 'VOICE' | 'VIDEO';
  at: ISO;
  seconds: number;
  outcome: 'COMPLETED' | 'NO_ANSWER' | 'BUSY' | 'FAILED' | 'DECLINED';
}

export interface AppConsult {
  id: string;
  no: string;
  status: string;
  booking: string;
  mode: AppMode;
  farmId: string;
  flockId: string;
  slotStart?: ISO;
  slotEnd?: ISO;
  queuedAt?: ISO;
  acceptedAt?: ISO;
  startedAt?: ISO;
  endedAt?: ISO;
  createdAt: ISO;
  fee: number;
  question: string;
  attachments: AppAttachment[];
  share: { purchases: boolean; rxHistory: boolean };
  events: { type: AppEventType; at: ISO }[];
  notes: AppNotes;
  followUps: AppFollowUp[];
  calls: AppCall[];
  review?: { stars: number; tags: string[]; text?: string; at: ISO };
}

export interface AppConsultRow {
  consult: AppConsult;
  farm: AppFarm;
  flock: AppFlock;
}

export interface AppQueueItem {
  consultId: string;
  no: string;
  mode: AppMode;
  queuedAt: ISO;
  birdType: BirdType;
  birds: number;
  ageDays: number;
  question: string;
  hasOrder: boolean;
}

export interface AppRxItem {
  medicineId: string;
  dose: number;
  doseUnit: string;
  route: string;
  frequency: string;
  days: number;
  avgWeightKg?: number;
  waterLitresPerDay?: number;
  feedKgPerDay?: number;
  eggDays?: number;
  meatDays?: number;
  instructions?: string;
}

export interface AppPrescription {
  id: string;
  no: string;
  farmId: string;
  consultId?: string;
  outsideId?: string;
  supersedesId?: string;
  diagnosis: string;
  flocks: { flockId: string; affected: number }[];
  validDays: number;
  items: AppRxItem[];
  notes?: string;
  repeat?: { everyDays: number; cycles: number };
  reasons: Record<string, string>;
  status: string;
  antimicrobial: boolean;
  createdAt: ISO;
  issuedAt?: ISO;
  validTill?: ISO;
  cancelReason?: string;
  supersededById?: string;
  source: 'PANEL' | 'OUTSIDE_COUNTERSIGNED';
  outcome?: {
    recoveryPct?: number;
    mortalityStoppedDay?: number;
    waterIntakePct?: number;
    notes?: string;
    clearedOn?: ISO;
  };
}

export type AppLabStatus =
  | 'AWAITING_FARMER_CONSENT'
  | 'PENDING_PAYMENT'
  | 'PICKUP_SCHEDULED'
  | 'AT_LAB'
  | 'TESTING'
  | 'RESULT_READY'
  | 'DECLINED'
  | 'SAMPLE_REJECTED';

export interface AppLabResult {
  titre?: { buckets: number[]; firstLog2: number; mean: number; cv: number; target: number };
  ast?: { organism: string; rows: { drug: string; result: 'S' | 'I' | 'R' }[] };
  table?: { label: string; value: string; range: string; ok: boolean }[];
}

export interface AppLabBooking {
  id: string;
  no: string;
  farmId: string;
  flockId: string;
  consultId?: string;
  testId: string;
  status: AppLabStatus;
  requestedAt: ISO;
  consentBy: ISO;
  pickupAt: ISO;
  note?: string;
  seen: boolean;
  result?: AppLabResult;
}

export interface AppLabTest {
  id: string;
  name: string;
  sample: string;
  price: number;
}

export interface AppMedicine {
  id: string;
  name: string;
  molecule: string;
  strength?: { mg: number; per: 'ML' | 'G' };
  strengthLabel: string;
  pack: { size: number; unit: 'ML' | 'G' | 'DOSE' };
  inStock: boolean;
  antimicrobial: boolean;
  birdTypes: BirdType[];
  eggDays: number | null;
  meatDays: number | null;
  defaults: { dose: number; doseUnit: string; route: string; frequency: string; days: number };
}

export interface AppChatMessage {
  id: string;
  seq: number;
  from: 'VET' | 'FARMER' | 'SYSTEM';
  at: ISO;
  text?: string;
  attachment?: AppAttachment;
  card?: { type: string; refId?: string; no?: string; seconds?: number; mode?: AppMode };
  state?: 'sent';
}

export interface QuickReply {
  id: string;
  en: string;
  hi: string;
}
