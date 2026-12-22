import type { FarmView } from '../../adapters/farm-client.js';
import type { ClinicalFacts } from '../../adapters/product-client.js';

import type {
  AppCall,
  AppChatMessage,
  AppConsult,
  AppDay,
  AppEventType,
  AppFarm,
  AppFlock,
  AppLabBooking,
  AppLabResult,
  AppLabStatus,
  AppMedicine,
  AppMode,
  AppNotes,
  AppPrescription,
  BirdType,
} from './vetapp.types.js';

/**
 * Pure server row → vet app shape mappers (D-81, unit-tested). Inputs are structural, so a
 * feature's rows fit without importing its models.
 */

const BIRD_TYPES: ReadonlySet<string> = new Set([
  'LAYER',
  'BROILER',
  'BREEDER',
  'PULLET',
  'COCKEREL',
]);
const iso = (d: Date | null | undefined): string | undefined => d?.toISOString();
const num = (d: { toString(): string } | null | undefined): number | undefined =>
  d === null || d === undefined ? undefined : Number(d.toString());
const str = (v: unknown): string =>
  typeof v === 'string' || typeof v === 'number' ? String(v) : '';
/** Drops `undefined` values so optional app fields are absent, never null. */
const def = <T extends object>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

// ── farms and flocks ──

/** farm-service production types → bird types (hatchery, feed mill and backyard have none). */
export const birdTypesOf = (types: readonly string[] = []): BirdType[] => [
  ...new Set(
    types
      .map((t) => (t.endsWith('_BREEDER') ? 'BREEDER' : t))
      .filter((t): t is BirdType => BIRD_TYPES.has(t)),
  ),
];

export const farmOf = (id: string, v: FarmView | undefined): AppFarm => ({
  id,
  code: v?.farmCode ?? '',
  name: v?.name ?? '',
  farmerName: v?.owner.fullName ?? '',
  village: v?.location?.village ?? '',
  district: v?.location?.districtName ?? '',
  /** Future: farm-service's internal view has no state yet. */
  state: '',
  productionTypes: birdTypesOf(v?.productionTypes),
});

export interface FlockViewIn {
  id: string;
  farmId: string;
  shedName: string;
  birdType: string;
  ageDays: number;
  initialStrength: number;
  currentCount: number;
  avgWeightKg: string | null;
}

export const flockOf = (f: FlockViewIn, trend: AppDay[] = []): AppFlock => ({
  id: f.id,
  farmId: f.farmId,
  shed: f.shedName,
  birdType: f.birdType as BirdType,
  ageDays: f.ageDays,
  startCount: f.initialStrength,
  count: f.currentCount,
  avgWeightKg: f.avgWeightKg === null ? 0 : Number(f.avgWeightKg),
  trend,
});

/** A consult whose flock row is gone (or none): the snapshot taken at booking. */
export const snapshotFlock = (c: {
  flockId: string | null;
  farmId: string;
  flockSnapshot: unknown;
}): AppFlock => {
  const s = (c.flockSnapshot ?? {}) as {
    shedName?: string;
    birdType?: string;
    currentCount?: number;
    ageDays?: number;
  };
  return {
    id: c.flockId ?? '',
    farmId: c.farmId,
    shed: s.shedName ?? '',
    birdType: (s.birdType ?? 'BROILER') as BirdType,
    ageDays: s.ageDays ?? 0,
    startCount: s.currentCount ?? 0,
    count: s.currentCount ?? 0,
    avgWeightKg: 0,
    trend: [],
  };
};

const rate = (days: readonly AppDay[]) =>
  days.reduce((s, d) => s + (d.birds > 0 ? d.deaths / d.birds : 0), 0) / Math.max(days.length, 1);

/** The app's `mortality()`: daily % over the last 3 days, and whether it rose against the week before. */
export const mortalityOf = (trend: readonly AppDay[]) => {
  const last = rate(trend.slice(-3)) * 100;
  const before = rate(trend.slice(-10, -3)) * 100;
  return { last, rising: last > 0.1 && last > before * 1.5 };
};

// ── consults ──

const STATUS_EVENT: Partial<Record<string, AppEventType>> = {
  ASSIGNED: 'ASSIGNED',
  IN_PROGRESS: 'STARTED',
  COMPLETED: 'COMPLETED',
  CANCELLED_BY_FARMER: 'CANCELLED',
  CANCELLED_BY_VET: 'CANCELLED',
  NO_SHOW_FARMER: 'MISSED',
  NO_SHOW_VET: 'MISSED',
  TIMED_OUT: 'MISSED',
};

/** Server events → the app timeline (+ derived RX / notes / lab events), oldest first. */
export const eventsOf = (
  rows: readonly { type: string; toStatus: string | null; createdAt: Date }[],
  extra: readonly { type: AppEventType; at: string }[] = [],
) =>
  rows
    .flatMap((e) => {
      const type =
        e.type === 'CREATED'
          ? 'CREATED'
          : e.type === 'STATUS_CHANGED' && e.toStatus !== null
            ? STATUS_EVENT[e.toStatus]
            : undefined;
      return type === undefined ? [] : [{ type, at: e.createdAt.toISOString() }];
    })
    .concat(extra)
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));

/** Masked phone calls (D-63) and in-app calls (D-81 P4: ENDED, MISSED, DECLINED). A cancelled ring is not history. */
const CALL_OUTCOME: Partial<Record<string, AppCall['outcome']>> = {
  COMPLETED: 'COMPLETED',
  ENDED: 'COMPLETED',
  NO_ANSWER: 'NO_ANSWER',
  MISSED: 'NO_ANSWER',
  DECLINED: 'DECLINED',
  BUSY: 'BUSY',
  FAILED: 'FAILED',
};

export interface CallIn {
  id: string;
  status: string;
  connectedSec: number;
  createdAt: Date;
  /** In-app calls only; masked phone calls are VOICE. */
  mode?: 'VOICE' | 'VIDEO';
}

/** Ended calls only (a ringing / live call is not history yet), oldest first. */
export const callsOf = (rows: readonly CallIn[]): AppCall[] =>
  [...rows]
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .flatMap((c) => {
      const outcome = CALL_OUTCOME[c.status];
      return outcome === undefined
        ? []
        : [
            {
              id: c.id,
              mode: c.mode ?? 'VOICE',
              at: c.createdAt.toISOString(),
              seconds: c.connectedSec,
              outcome,
            },
          ];
    });

export interface NoteIn {
  history: string | null;
  observations: string | null;
  provisionalDiagnosis: string | null;
  differentials: string[];
  advice: string | null;
  finalizedAt: Date | null;
  updatedAt: Date;
}

export const notesOf = (
  n: NoteIn | undefined,
  addenda: readonly { id: string; text: string; createdAt: Date }[],
): AppNotes =>
  def({
    history: n?.history ?? '',
    observations: n?.observations ?? '',
    provisionalDiagnosis: n?.provisionalDiagnosis ?? '',
    differentials: n?.differentials ?? [],
    advice: n?.advice ?? '',
    savedAt: iso(n?.updatedAt),
    finalizedAt: iso(n?.finalizedAt),
    addenda: addenda.map((a) => ({ id: a.id, text: a.text, at: a.createdAt.toISOString() })),
  });

export interface ConsultIn {
  id: string;
  consultNo: string;
  status: string;
  bookingType: string;
  mode: string;
  farmId: string;
  flockId: string | null;
  slotStart: Date | null;
  slotEnd: Date | null;
  firstQueuedAt: Date | null;
  assignedAt: Date | null;
  startedAt: Date | null;
  endedAt: Date | null;
  createdAt: Date;
  fee: { toString(): string };
  observation: string | null;
}

export interface ConsultExtrasIn {
  events: readonly { type: string; toStatus: string | null; createdAt: Date }[];
  derived?: readonly { type: AppEventType; at: string }[];
  attachments: readonly { id: string; kind: string; fileName: string | null; url: string | null }[];
  consents: readonly { type: string; granted: boolean }[];
  note?: NoteIn;
  addenda: readonly { id: string; text: string; createdAt: Date }[];
  followUps: readonly {
    id: string;
    type: string;
    status: string;
    dueDate: Date | null;
    condition: string | null;
    note: string | null;
  }[];
  calls: readonly { id: string; status: string; connectedSec: number; createdAt: Date }[];
  review?: { rating: number; tags: string[]; comment: string | null; createdAt: Date };
}

/** The latest consent of a type wins (rows oldest first). */
const consentOf = (rows: ConsultExtrasIn['consents'], type: string) =>
  rows.filter((r) => r.type === type).at(-1)?.granted ?? false;

export const consultOf = (c: ConsultIn, x: ConsultExtrasIn): AppConsult =>
  def({
    id: c.id,
    no: c.consultNo,
    status: c.status,
    booking: c.bookingType,
    mode: c.mode as AppMode,
    farmId: c.farmId,
    flockId: c.flockId ?? '',
    slotStart: iso(c.slotStart),
    slotEnd: iso(c.slotEnd),
    queuedAt: iso(c.firstQueuedAt),
    acceptedAt: iso(c.assignedAt),
    startedAt: iso(c.startedAt),
    endedAt: iso(c.endedAt),
    createdAt: c.createdAt.toISOString(),
    fee: Number(c.fee.toString()),
    question: c.observation ?? '',
    attachments: x.attachments.map((a) =>
      def({
        id: a.id,
        kind: a.kind as 'IMAGE' | 'VIDEO' | 'PDF',
        name: a.fileName ?? a.kind.toLowerCase(),
        uri: a.url ?? undefined,
      }),
    ),
    share: {
      purchases: consentOf(x.consents, 'PURCHASES_AND_RX'),
      rxHistory: consentOf(x.consents, 'RX_HISTORY'),
    },
    events: eventsOf(x.events, [
      ...(x.derived ?? []),
      ...(x.note?.finalizedAt
        ? [{ type: 'NOTES_FINAL' as const, at: x.note.finalizedAt.toISOString() }]
        : []),
    ]),
    notes: notesOf(x.note, x.addenda),
    followUps: x.followUps.map((f) =>
      def({
        id: f.id,
        type: f.type,
        status: f.status,
        dueDate: iso(f.dueDate),
        condition: f.condition ?? undefined,
        note: f.note ?? undefined,
      }),
    ),
    calls: callsOf(x.calls),
    review:
      x.review === undefined
        ? undefined
        : def({
            stars: x.review.rating,
            tags: x.review.tags,
            text: x.review.comment ?? undefined,
            at: x.review.createdAt.toISOString(),
          }),
  });

/** IST calendar day of an instant. */
export const istDay = (t: string | number | Date) =>
  new Date(new Date(t).getTime() + 330 * 60_000).toISOString().slice(0, 10);

/** The app's `whenOf`. */
export const whenOf = (c: Pick<AppConsult, 'slotStart' | 'startedAt' | 'queuedAt' | 'createdAt'>) =>
  c.slotStart ?? c.startedAt ?? c.queuedAt ?? c.createdAt;

/** Completed with notes not final: whole hours since the end (the app's `notesDueHours`). */
export const notesDueHours = (c: AppConsult, now: number): number | null =>
  c.status === 'COMPLETED' && c.endedAt !== undefined && c.notes.finalizedAt === undefined
    ? Math.floor((now - Date.parse(c.endedAt)) / 3_600_000)
    : null;

// ── prescriptions ──

export interface RxIn {
  id: string;
  rxNo: string | null;
  farmId: string;
  consultationId: string | null;
  outsideRxId: string | null;
  supersedesId: string | null;
  supersededById: string | null;
  provisionalDiagnosis: string;
  validDays: number;
  notes: string | null;
  repeatConfig: unknown;
  status: string;
  statusReason: string | null;
  isAntimicrobial: boolean;
  createdAt: Date;
  issuedAt: Date | null;
  validTill: Date | null;
  source: string;
}
export interface RxItemIn {
  lineNo: number;
  variantId: string;
  dose: { toString(): string };
  doseUnit: string;
  route: string;
  frequency: string;
  durationDays: number;
  calcInputs: unknown;
  withdrawalEggDays: number;
  withdrawalMeatDays: number;
  instructions: string | null;
}
export interface RxOutcomeIn {
  recoveryRatePct: { toString(): string } | null;
  mortalityStoppedDay: number | null;
  waterIntakePct: { toString(): string } | null;
  notes: string | null;
  clearanceCertifiedOn: Date | null;
}

export const rxItemOf = (i: RxItemIn) => {
  const calc = (i.calcInputs ?? {}) as Record<string, unknown>;
  const n = (k: string) =>
    typeof calc[k] === 'number'
      ? calc[k]
      : typeof calc[k] === 'string'
        ? Number(calc[k])
        : undefined;
  return def({
    medicineId: i.variantId,
    dose: Number(i.dose.toString()),
    doseUnit: i.doseUnit,
    route: i.route,
    frequency: i.frequency,
    days: i.durationDays,
    avgWeightKg: n('avgWeightKg'),
    waterLitresPerDay: n('waterLitresPerDay'),
    feedKgPerDay: n('feedKgPerDay'),
    eggDays: i.withdrawalEggDays,
    meatDays: i.withdrawalMeatDays,
    instructions: i.instructions ?? undefined,
  });
};

/** `repeatConfig` {everyDays, cycles} → the app's repeat (absent unless both are numbers). */
const repeatOf = (raw: unknown): { everyDays: number; cycles: number } | undefined => {
  const c = (raw ?? {}) as Record<string, unknown>;
  return typeof c.everyDays === 'number' && typeof c.cycles === 'number'
    ? { everyDays: c.everyDays, cycles: c.cycles }
    : undefined;
};

export const rxOf = (
  r: RxIn,
  items: readonly RxItemIn[],
  flocks: readonly { flockId: string; affectedCount: number }[],
  outcome: RxOutcomeIn | undefined,
): AppPrescription => {
  return def({
    id: r.id,
    no: r.rxNo ?? '',
    farmId: r.farmId,
    consultId: r.consultationId ?? undefined,
    outsideId: r.outsideRxId ?? undefined,
    supersedesId: r.supersedesId ?? undefined,
    diagnosis: r.provisionalDiagnosis,
    flocks: flocks.map((f) => ({ flockId: f.flockId, affected: f.affectedCount })),
    validDays: r.validDays,
    items: [...items].sort((a, b) => a.lineNo - b.lineNo).map(rxItemOf),
    notes: r.notes ?? undefined,
    repeat: repeatOf(r.repeatConfig),
    /** The quote recomputes warnings; reasons are given again when a draft is issued. */
    reasons: {},
    status: r.status,
    antimicrobial: r.isAntimicrobial,
    createdAt: r.createdAt.toISOString(),
    issuedAt: iso(r.issuedAt),
    validTill: iso(r.validTill),
    cancelReason: r.status === 'CANCELLED' ? (r.statusReason ?? undefined) : undefined,
    supersededById: r.supersededById ?? undefined,
    source: r.source === 'OUTSIDE_COUNTERSIGNED' ? 'OUTSIDE_COUNTERSIGNED' : 'PANEL',
    outcome:
      outcome === undefined
        ? undefined
        : def({
            recoveryPct: num(outcome.recoveryRatePct),
            mortalityStoppedDay: outcome.mortalityStoppedDay ?? undefined,
            waterIntakePct: num(outcome.waterIntakePct),
            notes: outcome.notes ?? undefined,
            clearedOn: iso(outcome.clearanceCertifiedOn),
          }),
  });
};

// ── labs ──

const LAB_STATUS: Record<string, AppLabStatus> = {
  AWAITING_FARMER_CONSENT: 'AWAITING_FARMER_CONSENT',
  PENDING_PAYMENT: 'PENDING_PAYMENT',
  PICKUP_SCHEDULED: 'PICKUP_SCHEDULED',
  SAMPLE_COLLECTED: 'AT_LAB',
  AT_LAB: 'AT_LAB',
  TESTING: 'TESTING',
  RESULT_READY: 'RESULT_READY',
  COMPLETED: 'RESULT_READY',
  DECLINED: 'DECLINED',
  PAYMENT_FAILED: 'DECLINED',
  CANCELLED: 'DECLINED',
  SAMPLE_REJECTED: 'SAMPLE_REJECTED',
};

/** A released result → the app's titre / AST / table view. */
export const labResultOf = (template: string, testName: string, data: unknown): AppLabResult => {
  const d = (data ?? {}) as Record<string, unknown>;
  switch (template) {
    case 'TITRE_DISTRIBUTION': {
      const bins = (d.bins ?? []) as { titre: number; count: number }[];
      const first = bins.length === 0 ? 0 : Math.min(...bins.map((b) => b.titre));
      const last = bins.length === 0 ? -1 : Math.max(...bins.map((b) => b.titre));
      const buckets = Array.from({ length: last - first + 1 }, (_, i) =>
        bins.filter((b) => b.titre === first + i).reduce((s, b) => s + b.count, 0),
      );
      return {
        titre: {
          buckets,
          firstLog2: first,
          mean: Number(d.mean ?? 0),
          cv: Number(d.cvPct ?? 0),
          target: Number(d.target ?? 0),
        },
      };
    }
    case 'AST_TABLE':
      return {
        ast: {
          /** Future: the lab enters no organism yet. */
          organism: '',
          rows: ((d.rows ?? []) as { antibiotic: string; result: 'S' | 'I' | 'R' }[]).map((r) => ({
            drug: r.antibiotic,
            result: r.result,
          })),
        },
      };
    case 'LIMIT_PASS_FAIL':
      return {
        table: [
          {
            label: testName,
            value: `${str(d.value)} ${str(d.unit)}`.trim(),
            range: `≤ ${str(d.limit)} ${str(d.unit)}`.trim(),
            ok: d.passed === true,
          },
        ],
      };
    default:
      return { table: [{ label: testName, value: str(d.text), range: '', ok: true }] };
  }
};

export interface LabBookingIn {
  id: string;
  bookingNo: string;
  farmId: string;
  flockId: string;
  consultationId: string | null;
  status: string;
  note: string | null;
  createdAt: Date;
  consentExpiresAt: Date | null;
  pickupSlotId: string;
  vetSeenAt: Date | null;
}
export interface LabItemIn {
  id: string;
  bookingId: string;
  testId: string;
  testName: string;
  sampleType: string;
  price: { toString(): string };
  resultTemplate: string;
}

/**
 * One app booking per test (the app books one test each). The first test keeps the booking id;
 * the others are `{bookingId}#{n}` (the app strips `#…` to mark the booking seen).
 */
export const labBookingsOf = (
  b: LabBookingIn,
  items: readonly LabItemIn[],
  results: readonly { itemId: string; data: unknown }[],
  pickupAt: Date | undefined,
) =>
  items.map((it, n) => {
    const result = results.find((r) => r.itemId === it.id);
    const lab: AppLabBooking = def({
      id: n === 0 ? b.id : `${b.id}#${String(n)}`,
      no: b.bookingNo,
      farmId: b.farmId,
      flockId: b.flockId,
      consultId: b.consultationId ?? undefined,
      testId: it.testId,
      status: result === undefined ? (LAB_STATUS[b.status] ?? 'DECLINED') : 'RESULT_READY',
      requestedAt: b.createdAt.toISOString(),
      consentBy: (b.consentExpiresAt ?? b.createdAt).toISOString(),
      pickupAt: (pickupAt ?? b.createdAt).toISOString(),
      note: b.note ?? undefined,
      seen: b.vetSeenAt !== null,
      result:
        result === undefined ? undefined : labResultOf(it.resultTemplate, it.testName, result.data),
    });
    return {
      lab,
      test: {
        id: it.testId,
        name: it.testName,
        sample: it.sampleType,
        price: Number(it.price.toString()),
      },
    };
  });

// ── chat ──

export interface MessageIn {
  messageId: string;
  seq: number;
  kind: string;
  sender: { role: string | null } | null;
  body: string | null;
  card: Record<string, unknown> | null;
  attachments: readonly { id: string; kind: string; fileName: string | null; url: string | null }[];
  createdAt: string;
}

export const messageOf = (m: MessageIn): AppChatMessage => {
  const from =
    m.kind === 'SYSTEM_CARD' || m.sender?.role == null
      ? 'SYSTEM'
      : m.sender.role === 'VET'
        ? 'VET'
        : 'FARMER';
  const a = m.attachments[0];
  const c = m.card;
  return def({
    id: m.messageId,
    seq: m.seq,
    from,
    at: m.createdAt,
    text: m.body ?? undefined,
    attachment:
      a === undefined
        ? undefined
        : def({
            id: a.id,
            kind: a.kind as 'IMAGE' | 'VIDEO' | 'PDF',
            name: a.fileName ?? a.kind.toLowerCase(),
            uri: a.url ?? undefined,
          }),
    card:
      c === null
        ? undefined
        : def({
            type: String(c.type),
            refId: (c.rxId ?? c.consultationId ?? c.bookingId) as string | undefined,
            no: (c.rxNo ?? c.consultNo ?? c.bookingNo) as string | undefined,
            seconds: typeof c.connectedSec === 'number' ? c.connectedSec : undefined,
            mode: typeof c.mode === 'string' ? (c.mode as AppMode) : undefined,
          }),
    state: from === 'VET' ? 'sent' : undefined,
  });
};

/** A conversation list preview → the app's `last` message (previews carry no id: `seq-{n}`). */
export const previewOf = (
  p: { seq: number; kind: string; text: string; senderRole: string | null; at: string } | null,
) =>
  p === null
    ? undefined
    : def<AppChatMessage>({
        id: `seq-${String(p.seq)}`,
        seq: p.seq,
        from:
          p.kind === 'SYSTEM_CARD' || p.senderRole === null
            ? 'SYSTEM'
            : p.senderRole === 'VET'
              ? 'VET'
              : 'FARMER',
        at: p.at,
        text: p.text === '' ? undefined : p.text,
      });

// ── medicines ──

const MG: Record<string, number> = { G: 1000, GM: 1000, MG: 1, MCG: 0.001, UG: 0.001 };
const PER: Record<string, { per: 'ML' | 'G'; x: number }> = {
  ML: { per: 'ML', x: 1 },
  L: { per: 'ML', x: 1000 },
  G: { per: 'G', x: 1 },
  GM: { per: 'G', x: 1 },
  KG: { per: 'G', x: 1000 },
};
const PACK: Record<string, { unit: 'ML' | 'G' | 'DOSE'; x: number }> = {
  ML: { unit: 'ML', x: 1 },
  L: { unit: 'ML', x: 1000 },
  G: { unit: 'G', x: 1 },
  GM: { unit: 'G', x: 1 },
  KG: { unit: 'G', x: 1000 },
  DOSE: { unit: 'DOSE', x: 1 },
  DOSES: { unit: 'DOSE', x: 1 },
};

const routeOf = (routes: readonly string[]): string => {
  const r = routes.join(' ').toUpperCase();
  if (r.includes('WATER')) return 'WATER';
  if (r.includes('FEED')) return 'FEED';
  if (r.includes('INJ')) return 'INJECTION';
  if (r.includes('SPRAY')) return 'SPRAY';
  if (r.includes('EYE') || r.includes('OCUL')) return 'EYE_DROP';
  if (r.includes('TOPICAL') || r.includes('SKIN')) return 'TOPICAL';
  return 'ORAL';
};

/** Starting values the vet edits in the Rx builder (never a dosing recommendation). */
const defaultsOf = (route: string, per: 'ML' | 'G' | undefined, packUnit: string) => {
  if (packUnit === 'DOSE')
    return { dose: 1, doseUnit: 'DOSE_PER_BIRD', route, frequency: 'ONCE', days: 1 };
  if (route === 'WATER')
    return {
      dose: 1,
      doseUnit: per === 'G' ? 'G_PER_L_WATER' : 'ML_PER_L_WATER',
      route,
      frequency: 'DAILY',
      days: 5,
    };
  if (route === 'FEED')
    return { dose: 1, doseUnit: 'G_PER_KG_FEED', route, frequency: 'DAILY', days: 5 };
  if (route === 'INJECTION')
    return { dose: 10, doseUnit: 'MG_PER_KG_PER_DOSE', route, frequency: 'ONCE', days: 1 };
  return { dose: 10, doseUnit: 'MG_PER_KG_PER_DAY', route, frequency: 'DAILY', days: 5 };
};

export const medicineOf = (
  f: ClinicalFacts,
  speciesFor: Readonly<Record<string, readonly string[]>>,
): AppMedicine => {
  const first = f.ingredients[0];
  const mg = first === undefined ? undefined : MG[first.unit.toUpperCase()];
  const per =
    first?.perUnit === null || first?.perUnit === undefined
      ? undefined
      : PER[first.perUnit.toUpperCase()];
  const perQty = Number(first?.perQuantity ?? 1) || 1;
  const strength =
    first === undefined || mg === undefined || per === undefined
      ? undefined
      : {
          mg: Math.round(((Number(first.strength) * mg) / (perQty * per.x)) * 1000) / 1000,
          per: per.per,
        };
  const pack = PACK[f.packUnit.toUpperCase()] ?? { unit: 'DOSE' as const, x: 1 };
  const species = new Set(f.species.map((s) => s.toUpperCase()));
  const route = routeOf(f.routes);
  return def({
    id: f.variantId,
    name: f.productName,
    molecule: f.genericName ?? f.ingredients.map((i) => i.name).join(' + '),
    strength,
    strengthLabel: f.ingredients
      .map(
        (i) =>
          `${i.name} ${i.strength} ${i.unit}${i.perQuantity === null ? '' : `/${i.perQuantity} ${i.perUnit ?? ''}`.trimEnd()}`,
      )
      .join(' + '),
    pack: { size: Number(f.packSize) * pack.x, unit: pack.unit },
    /** Future: stock availability is not looked up yet (inventory-service has no such read). */
    inStock: true,
    antimicrobial: f.isAntimicrobial,
    birdTypes:
      species.size === 0
        ? [...BIRD_TYPES].map((b) => b as BirdType)
        : [...BIRD_TYPES]
            .filter((b) => (speciesFor[b] ?? []).some((s) => species.has(s)))
            .map((b) => b as BirdType),
    eggDays: f.withdrawalEggDays,
    meatDays: f.withdrawalMeatDays,
    defaults: defaultsOf(route, strength?.per, pack.unit),
  });
};
