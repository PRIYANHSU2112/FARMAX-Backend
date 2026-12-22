import { NotFoundError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { type Cache, type Redis, vetKeys } from '@farmx/infra/redis';

import type { FarmClient } from '../../adapters/farm-client.js';
import { modeViews } from '../../adapters/modes.js';
import type { ClinicalFacts, ProductClient } from '../../adapters/product-client.js';
import type { RtcProvider } from '../../adapters/rtc.js';
import type { VetConfig } from '../../config/index.js';
import type { Staff } from '../../middleware/guards.js';
import { invalid, versionConflict } from '../../middleware/http.js';
import type { CallsService } from '../calls/index.js';
import type { RtcService } from '../rtc/index.js';
import type { ChatService } from '../chat/index.js';
import type { ClinicalService } from '../clinical/index.js';
import { START_EARLY_MINUTES, type ConsultationsService } from '../consultations/index.js';
import type { FlocksService } from '../flocks/index.js';
import type { LabsService } from '../labs/index.js';
import type { PrescriptionsService } from '../prescriptions/index.js';
import type { ReviewsService } from '../reviews/index.js';
import type { SettingsService } from '../settings/index.js';
import type { VetRow, VetsService } from '../vets/index.js';

import { analyse, type Period, startOfIstDay } from './vetapp.analytics.js';
import {
  type CallIn,
  type ConsultIn,
  consultOf,
  farmOf,
  flockOf,
  labBookingsOf,
  medicineOf,
  messageOf,
  mortalityOf,
  notesDueHours,
  previewOf,
  rxOf,
  snapshotFlock,
} from './vetapp.mappers.js';
import type { VetappRepository } from './vetapp.repository.js';
import type {
  AppConsultRow,
  AppDay,
  AppEventType,
  AppFarm,
  AppFlock,
  AppQueueItem,
  BirdType,
  QuickReply,
} from './vetapp.types.js';

const DAY = 86_400_000;
const TREND_DAYS = 14;
/** The consults list covers Schedule (ahead) and History / Earnings (back). */
const LIST_DAYS_BACK = 120;
const LIST_DAYS_AHEAD = 60;
const LIST_MAX = 500;
/** Matches the clinical notes reminder's admin-alert stage (24 h after the end). */
const NOTES_OVERDUE_HOURS = 24;
const LIVE: ReadonlySet<string> = new Set(['ASSIGNED', 'IN_PROGRESS']);
const UNANSWERED: ReadonlySet<string> = new Set(['NO_ANSWER', 'BUSY', 'FAILED']);
/** ≤ 2 000 medicines (10 pages of 200); more is logged. */
const CATALOGUE_PAGES = 10;

type Derived = Map<string, { type: AppEventType; at: string }[]>;

const groupBy = <T, K>(xs: readonly T[], key: (x: T) => K) => {
  const m = new Map<K, T[]>();
  for (const x of xs) {
    const k = key(x);
    const list = m.get(k);
    if (list === undefined) m.set(k, [x]);
    else list.push(x);
  }
  return m;
};

/**
 * D-81 FarmX Vet app composite reads (`/vet/doctor/app/*`): each answers one screen in the app's
 * own shapes, in batched reads (no N+1). Every id comes from the vet's own rows.
 */
export class VetappService {
  constructor(
    private readonly deps: {
      config: Readonly<VetConfig>;
      logger: Logger;
      redis: Redis;
      cache: Cache;
      farmClient: FarmClient;
      productClient: ProductClient;
      vetsService: VetsService;
      settingsService: SettingsService;
      consultationsService: ConsultationsService;
      clinicalService: ClinicalService;
      callsService: CallsService;
      rtcService: RtcService;
      rtc: RtcProvider | null;
      reviewsService: ReviewsService;
      flocksService: FlocksService;
      prescriptionsService: PrescriptionsService;
      labsService: LabsService;
      chatService: ChatService;
      vetappRepository: VetappRepository;
    },
  ) {}

  // ── home, badges, config, analytics ──

  /** GET /app/home (`dashboard()` without `vet` and the bell count: the app reads those itself). */
  async home(staff: Staff) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const now = Date.now();
    const dayStart = startOfIstDay(now);
    const [live, next, queue, today, slow] = await Promise.all([
      this.deps.consultationsService.liveForVet(vet.id),
      this.deps.consultationsService.nextForVet(vet.id, new Date(now)),
      this.queue(staff, vet),
      this.deps.consultationsService.appRowsForVet(
        vet.id,
        new Date(dayStart),
        new Date(dayStart + DAY),
        200,
      ),
      this.deps.cache.getOrSet(vetKeys.appHome(vet.id), 15, () => this.homeSlow(staff, vet, now)),
    ]);
    const rows = await this.consultRows([
      ...(live === null ? [] : [live]),
      ...(next === null ? [] : [next]),
    ]);
    return {
      live: live === null ? null : (rows[0] ?? null),
      next: next === null ? null : (rows.at(-1) ?? null),
      queue,
      today: {
        done: today.filter((c) => c.status === 'COMPLETED').length,
        left: today.filter((c) => c.status === 'BOOKED').length,
        waiting: queue.length,
        rating: vet.ratingCount > 0 ? vet.ratingSum / vet.ratingCount : null,
      },
      ...slow,
    };
  }

  /** The slower home parts (cached 15 s): to-do lists, this week, critical patients. */
  private async homeSlow(staff: Staff, vet: VetRow, now: number) {
    const [recent, drafts, outside, chats, labs, week, patients] = await Promise.all([
      this.deps.consultationsService.appRowsForVet(
        vet.id,
        new Date(now - 30 * DAY),
        new Date(now),
        300,
      ),
      this.rxRows(vet.id, { take: 20, status: 'DRAFT' }),
      this.outside(staff, 'UNDER_REVIEW'),
      this.chats(staff),
      this.labRows(vet.id),
      this.analyticsOf(vet.id, 7, now),
      this.patients(staff),
    ]);
    const done = recent.filter((c) => c.status === 'COMPLETED');
    const { notes } = await this.deps.clinicalService.appClinical(done.map((c) => c.id));
    const final = new Set(notes.filter((n) => n.finalizedAt !== null).map((n) => n.consultationId));
    const pending = await this.consultRows(done.filter((c) => !final.has(c.id)));
    return {
      todo: {
        notes: pending
          .map((row) => ({ row, hours: notesDueHours(row.consult, now) ?? 0 }))
          .sort((a, b) => b.hours - a.hours),
        drafts,
        outside,
        chats: chats.filter((c) => c.unread > 0),
        labs: labs.filter((l) => l.lab.status === 'RESULT_READY' && !l.lab.seen),
      },
      week,
      critical: patients.filter((p) => p.rising),
    };
  }

  /** GET /app/badges: the live consult and unread chat messages (tab bar). */
  async badges(staff: Staff) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const [live, chats] = await Promise.all([
      this.deps.consultationsService.liveForVet(vet.id),
      this.deps.chatService.conversations({ userId: staff.userId, role: 'VET' }),
    ]);
    const rows = live === null ? [] : await this.consultRows([live]);
    return { live: rows[0] ?? null, unread: chats.reduce((s, c) => s + c.unread, 0) };
  }

  /** GET /app/config: the app's LIMITS, modes, help desk and minimum version. */
  async appConfig() {
    const s = await this.deps.settingsService.snapshot();
    const modes = modeViews(this.deps.config);
    return {
      limits: {
        startEarlyMinutes: START_EARLY_MINUTES,
        noShowGraceMinutes: s.noShowGraceMinutes,
        assignStartMinutes: s.assignStartMinutes,
        instantMaxWaitMinutes: s.instantMaxWaitMinutes,
        instantSlotMinutes: s.instantSlotMinutes,
        dmWindowDays: s.dmWindowDays,
        patientWindowDays: s.patientWindowDays,
        maxCallAttempts: s.maxCallAttempts,
        notesOverdueHours: NOTES_OVERDUE_HOURS,
        labConsentHours: s.labConsentHours,
      },
      modes,
      features: {
        voice: modes.some((m) => m.mode === 'VOICE' && m.available),
        video: modes.some((m) => m.mode === 'VIDEO' && m.available),
      },
      /** In-app calls (D-81 P4): `agora`, `mock` (dev) or `none` (masked phone calls only). */
      rtcProvider: this.deps.rtc?.name ?? ('none' as const),
      desk: s.vetDeskContact,
      minAppVersion: s.vetAppMinVersion,
    };
  }

  /** GET /app/analytics?days (cached 60 s per vet and period). */
  async analytics(staff: Staff, days: Period) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    return this.analyticsOf(vet.id, days, Date.now());
  }

  private analyticsOf(vetId: string, days: Period, now: number) {
    return this.deps.cache.getOrSet(vetKeys.appAnalytics(vetId, days), 60, async () => {
      const end = startOfIstDay(now) + DAY;
      const from = new Date(end - 2 * days * DAY);
      const [rows, rx] = await Promise.all([
        this.deps.consultationsService.appRowsForVet(vetId, from, new Date(end), 5_000),
        this.deps.prescriptionsService.issuedOfVet(vetId, from),
      ]);
      const done = rows.filter((c) => c.status === 'COMPLETED').map((c) => c.id);
      const [reviews, clinical] = await Promise.all([
        this.deps.reviewsService.ofConsults(done),
        this.deps.clinicalService.appClinical(done),
      ]);
      const stars = new Map(reviews.map((r) => [r.consultationId, r.rating]));
      const diagnosis = new Map(
        clinical.notes.map((n) => [n.consultationId, n.provisionalDiagnosis ?? '']),
      );
      const consults = rows.map((c) => ({
        status: c.status,
        mode: c.mode,
        fee: Number(c.fee.toString()),
        ...(c.slotStart === null ? {} : { slotStart: c.slotStart.toISOString() }),
        ...(c.startedAt === null ? {} : { startedAt: c.startedAt.toISOString() }),
        ...(c.firstQueuedAt === null ? {} : { queuedAt: c.firstQueuedAt.toISOString() }),
        createdAt: c.createdAt.toISOString(),
        ...(stars.has(c.id) ? { stars: stars.get(c.id) } : {}),
        diagnosis: diagnosis.get(c.id) ?? '',
      }));
      return analyse(consults, rx, days, now);
    });
  }

  // ── queue ──

  /** GET /app/queue: waiting requests in the vet's modes, minus the ones the vet hid. */
  async queue(staff: Staff, known?: VetRow): Promise<AppQueueItem[]> {
    const vet = known ?? (await this.deps.vetsService.vetOfUser(staff.userId));
    const [items, hidden] = await Promise.all([
      this.deps.consultationsService.queue(staff),
      this.deps.redis.smembers(vetKeys.queueHidden(vet.id)),
    ]);
    const hide = new Set(hidden);
    return items
      .filter((q) => !hide.has(q.consultationId))
      .map((q) => {
        const f = q.flock as { birdType?: string; currentCount?: number; ageDays?: number } | null;
        return {
          consultId: q.consultationId,
          no: q.consultNo,
          mode: q.mode,
          queuedAt: q.waitingSince ?? new Date().toISOString(),
          birdType: (f?.birdType ?? 'BROILER') as BirdType,
          birds: f?.currentCount ?? 0,
          ageDays: f?.ageDays ?? 0,
          question: q.question ?? '',
          hasOrder: q.hasOrderContext,
        };
      });
  }

  /** POST /queue/{id}/hide: "Not for me" (an hour; a request waits at most 30 min). */
  async hide(staff: Staff, consultId: string): Promise<{ hidden: true }> {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const key = vetKeys.queueHidden(vet.id);
    await this.deps.redis.multi().sadd(key, consultId).expire(key, 3_600).exec();
    return { hidden: true };
  }

  // ── consults ──

  /** GET /app/consults: Schedule (60 days ahead), History and Earnings (120 days back). */
  async consults(staff: Staff) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const now = Date.now();
    const rows = await this.deps.consultationsService.appRowsForVet(
      vet.id,
      new Date(now - LIST_DAYS_BACK * DAY),
      new Date(now + LIST_DAYS_AHEAD * DAY),
      LIST_MAX,
    );
    return this.consultRows(rows);
  }

  /** GET /app/consults/{id}: one own consult with its Rx / lab events. */
  async consult(staff: Staff, id: string): Promise<AppConsultRow> {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const row = await this.deps.consultationsService.ownForVetUser(staff.userId, id);
    const [rx, labs] = await Promise.all([
      this.rxRows(vet.id, { take: 50, farmId: row.farmId }),
      this.labRows(vet.id, row.farmId),
    ]);
    const [one] = await this.consultRows([row], this.derived(rx, labs));
    if (one === undefined) throw new NotFoundError('Consultation');
    return one;
  }

  /** GET /app/consults/{id}/workspace: the consultation room. */
  async workspace(staff: Staff, id: string) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const row = await this.deps.consultationsService.ownForVetUser(staff.userId, id);
    const [past, rx, labs] = await Promise.all([
      this.deps.consultationsService.appRowsOfFarm(vet.id, row.farmId, 21),
      this.rxRows(vet.id, { take: 50, farmId: row.farmId }),
      this.labRows(vet.id, row.farmId),
    ]);
    const rows = await this.consultRows(
      [row, ...past.filter((p) => p.id !== id).slice(0, 20)],
      this.derived(rx, labs),
    );
    const [current, ...others] = rows;
    if (current === undefined) throw new NotFoundError('Consultation');
    // D-81 decision 11: per mode, per caller; masked phone calls count as VOICE.
    const [left, pstn] = await Promise.all([
      this.deps.rtcService.attemptsLeft(id, staff.userId),
      this.deps.callsService.ofConsults([id]),
    ]);
    const pstnUnanswered = pstn.filter((c) => UNANSWERED.has(c.status)).length;
    return {
      ...current,
      past: others.map((r) => r.consult),
      prescriptions: rx.map((r) => r.rx),
      labs: labs.map((l) => l.lab),
      attemptsLeft: { VOICE: Math.max(0, left.VOICE - pstnUnanswered), VIDEO: left.VIDEO },
    };
  }

  // ── patients ──

  /** GET /app/patients: farms within the patient window, newest consult first. */
  async patients(staff: Staff) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const s = await this.deps.settingsService.snapshot();
    const refs = await this.deps.consultationsService.patientsOf(
      vet.id,
      new Date(Date.now() - s.patientWindowDays * DAY),
    );
    const farmIds = refs.map((r) => r.farmId);
    const [farms, views] = await Promise.all([
      this.deps.farmClient.batch(farmIds),
      this.deps.flocksService.activeViewsOfFarms(farmIds),
    ]);
    const trends = await this.deps.flocksService.appTrends(
      views.map((f) => f.id),
      TREND_DAYS,
    );
    const byFarm = groupBy(views, (f) => f.farmId);
    return refs
      .map((r) => {
        const flocks = (byFarm.get(r.farmId) ?? []).map((f) => flockOf(f, trends.get(f.id)));
        const m = flocks.map((f) => mortalityOf(f.trend));
        return {
          farm: farmOf(r.farmId, farms.get(r.farmId)),
          flocks,
          lastConsultAt: (r.slotStart ?? r.createdAt).toISOString(),
          rising: m.some((x) => x.rising),
          mortality: Math.max(0, ...m.map((x) => x.last)),
        };
      })
      .sort((a, b) => Date.parse(b.lastConsultAt) - Date.parse(a.lastConsultAt));
  }

  /** GET /app/patients/{farmId}: the patient record (404 outside the patient window). */
  async patient(staff: Staff, farmId: string) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    await this.deps.clinicalService.requirePatient(vet.id, farmId);
    const [farms, views, consultRows, rx, labs, s] = await Promise.all([
      this.deps.farmClient.batch([farmId]),
      this.deps.flocksService.activeViewsOfFarm(farmId),
      this.deps.consultationsService.appRowsOfFarm(vet.id, farmId, 30),
      this.rxRows(vet.id, { take: 50, farmId }),
      this.labRows(vet.id, farmId),
      this.deps.settingsService.snapshot(),
    ]);
    const [trends, consults] = await Promise.all([
      this.deps.flocksService.appTrends(
        views.map((f) => f.id),
        TREND_DAYS,
      ),
      this.consultRows(consultRows, this.derived(rx, labs)),
    ]);
    const flocks = views.map((f) => flockOf(f, trends.get(f.id)));
    const m = flocks.map((f) => mortalityOf(f.trend));
    const anchors = consultRows
      .filter(
        (c) => c.status === 'COMPLETED' || c.status === 'IN_PROGRESS' || c.status === 'ASSIGNED',
      )
      .map((c) => (c.endedAt ?? c.slotStart ?? c.createdAt).getTime());
    const last = anchors.length === 0 ? 0 : Math.max(...anchors);
    return {
      farm: farmOf(farmId, farms.get(farmId)),
      flocks,
      lastConsultAt: new Date(last === 0 ? Date.now() : last).toISOString(),
      rising: m.some((x) => x.rising),
      mortality: Math.max(0, ...m.map((x) => x.last)),
      consults: consults.map((r) => r.consult),
      prescriptions: rx.map((r) => r.rx),
      labs: labs.map((l) => l.lab),
      chatOpen: last > 0 && last + s.dmWindowDays * DAY > Date.now(),
    };
  }

  // ── chats ──

  /** GET /app/chats: conversations, live consults first, then the newest message. */
  async chats(staff: Staff) {
    const list = await this.deps.chatService.conversations({ userId: staff.userId, role: 'VET' });
    const farms = await this.deps.farmClient.batch([...new Set(list.map((c) => c.farmId))]);
    return list
      .map((c) => {
        const last = previewOf(c.lastMessage);
        return {
          id: c.conversationId,
          farm: farmOf(c.farmId, farms.get(c.farmId)),
          ...(last === undefined ? {} : { last }),
          unread: c.unread,
          live: c.lastConsult !== null && LIVE.has(c.lastConsult.status),
        };
      })
      .sort(
        (a, b) =>
          Number(b.live) - Number(a.live) ||
          Date.parse(b.last?.at ?? '1970-01-01') - Date.parse(a.last?.at ?? '1970-01-01'),
      );
  }

  /** GET /app/chats/{farmId}: the chat with a farm (latest 100 messages). */
  async chat(staff: Staff, farmId: string) {
    const viewer = { userId: staff.userId, role: 'VET' as const };
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const list = await this.deps.chatService.conversations(viewer);
    const conv = list.find((c) => c.farmId === farmId);
    if (conv === undefined) throw new NotFoundError('Conversation');
    const [header, page, farms, latest] = await Promise.all([
      this.deps.chatService.header(viewer, conv.conversationId),
      this.deps.chatService.history(viewer, conv.conversationId, { limit: 100 }),
      this.deps.farmClient.batch([farmId]),
      this.deps.consultationsService.appRowsOfFarm(vet.id, farmId, 1),
    ]);
    const liveId = header.liveConsult?.consultationId;
    const liveRows =
      liveId === undefined ? [] : await this.deps.consultationsService.rowsByIds([liveId]);
    const rows = await this.consultRows(liveRows.length > 0 ? liveRows : latest);
    return {
      conversation: {
        id: conv.conversationId,
        farmId,
        messages: page.messages.map(messageOf),
        vetReadSeq: header.me.lastReadSeq,
        farmerReadSeq: header.other?.lastReadSeq ?? 0,
        farmerTyping: false,
      },
      farm: farmOf(farmId, farms.get(farmId)),
      flock: rows[0]?.flock ?? snapshotFlock({ flockId: null, farmId, flockSnapshot: null }),
      open: header.canMessage,
      live: liveRows.length > 0 ? (rows[0]?.consult ?? null) : null,
    };
  }

  // ── prescriptions, labs, outside ──

  /** GET /app/prescriptions. */
  prescriptions(staff: Staff) {
    return this.withVet(staff, (vet) => this.rxRows(vet.id, { take: 200 }));
  }

  /** GET /app/prescriptions/{id} (own only). */
  async prescription(staff: Staff, id: string) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const [row] = await this.rxRows(vet.id, { take: 1, ids: [id] });
    if (row === undefined) throw new NotFoundError('Prescription');
    return row;
  }

  /** GET /app/labs: one row per requested test. */
  labs(staff: Staff) {
    return this.withVet(staff, (vet) => this.labRows(vet.id));
  }

  /** GET /app/outside: outside prescriptions assigned to the vet. */
  async outside(staff: Staff, status?: 'UNDER_REVIEW') {
    const page = await this.deps.prescriptionsService.listOutsideForVet(
      staff,
      status,
      undefined,
      100,
    );
    const flockIds = page.items.flatMap((o) => (o.flockId === null ? [] : [o.flockId]));
    const [farms, flocks] = await Promise.all([
      this.deps.farmClient.batch([...new Set(page.items.map((o) => o.farmId))]),
      this.flockMap(flockIds),
    ]);
    return page.items.map((o) => ({
      outside: {
        id: o.outsideRxId,
        farmId: o.farmId,
        flockId: o.flockId ?? '',
        status: o.status,
        uploadedAt: o.createdAt,
        ...(o.note === null ? {} : { note: o.note }),
        /** Future (P13 AI extraction): who wrote it and the medicines on it. */
        issuedBy: '',
        medicines: [] as string[],
        ...(o.rejectReason === null ? {} : { rejectReason: o.rejectReason }),
        ...(o.rxId === null ? {} : { rxId: o.rxId }),
      },
      farm: farmOf(o.farmId, farms.get(o.farmId)),
      flock:
        (o.flockId === null ? undefined : flocks.get(o.flockId)) ??
        snapshotFlock({ flockId: o.flockId, farmId: o.farmId, flockSnapshot: null }),
    }));
  }

  // ── medicines and quick replies ──

  /** GET /medicines: the clinical catalogue (cached 10 min) in the app's Medicine shape. */
  async medicines() {
    const [facts, s] = await Promise.all([
      this.deps.cache.getOrSet(vetKeys.medicines(), 600, () => this.catalogue()),
      this.deps.settingsService.snapshot(),
    ]);
    return facts.map((f) => medicineOf(f, s.speciesForBirdType));
  }

  private async catalogue(): Promise<ClinicalFacts[]> {
    const out: ClinicalFacts[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < CATALOGUE_PAGES; i += 1) {
      const page = await this.deps.productClient.clinicalCatalog(cursor);
      out.push(...page.items);
      if (page.nextCursor === null) return out;
      cursor = page.nextCursor;
    }
    this.deps.logger.warn({ count: out.length }, 'clinical catalogue truncated for the vet app');
    return out;
  }

  /** GET /me/quick-replies: the vet's own list, or the admin default (version 0). */
  async quickReplies(staff: Staff) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const row = await this.deps.vetappRepository.quickReplies(vet.id);
    if (row !== null) return { items: row.items as unknown as QuickReply[], version: row.version };
    const s = await this.deps.settingsService.snapshot();
    return { items: s.defaultQuickReplies.map((q) => ({ ...q })), version: 0 };
  }

  /** PUT /me/quick-replies (If-Match: the version read; 0 = the default list). */
  async saveQuickReplies(staff: Staff, ifMatch: number, items: QuickReply[]) {
    if (new Set(items.map((i) => i.id)).size !== items.length)
      throw invalid('body.items', 'ids must be unique');
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const version = await this.deps.vetappRepository.saveQuickReplies(vet.id, ifMatch, items);
    if (version === null) {
      const row = await this.deps.vetappRepository.quickReplies(vet.id);
      throw versionConflict(row?.version ?? 0);
    }
    return { items, version };
  }

  // ── builders ──

  private async withVet<T>(staff: Staff, fn: (vet: VetRow) => Promise<T>) {
    return fn(await this.deps.vetsService.vetOfUser(staff.userId));
  }

  /** RX_ISSUED / LAB_REQUESTED timeline events per consult. */
  private derived(
    rx: readonly { rx: { consultId?: string; issuedAt?: string } }[],
    labs: readonly { lab: { id: string; consultId?: string; requestedAt: string } }[],
  ): Derived {
    const out: Derived = new Map();
    const add = (id: string | undefined, type: AppEventType, at: string | undefined) => {
      if (id === undefined || at === undefined) return;
      out.set(id, [...(out.get(id) ?? []), { type, at }]);
    };
    for (const r of rx) add(r.rx.consultId, 'RX_ISSUED', r.rx.issuedAt);
    for (const l of labs)
      if (!l.lab.id.includes('#')) add(l.lab.consultId, 'LAB_REQUESTED', l.lab.requestedAt);
    return out;
  }

  /** Full app consult rows for many consults in 8 batched reads. */
  private async consultRows(
    rows: readonly (ConsultIn & { flockSnapshot: unknown })[],
    derived?: Derived,
  ): Promise<AppConsultRow[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const flockIds = rows.flatMap((r) => (r.flockId === null ? [] : [r.flockId]));
    const [extras, clinical, calls, rtcCalls, reviews, farms, flocks] = await Promise.all([
      this.deps.consultationsService.appExtras(ids),
      this.deps.clinicalService.appClinical(ids),
      this.deps.callsService.ofConsults(ids),
      this.deps.rtcService.ofConsults(ids),
      this.deps.reviewsService.ofConsults(ids),
      this.deps.farmClient.batch([...new Set(rows.map((r) => r.farmId))]),
      this.flockMap(flockIds, true),
    ]);
    const by = <T extends { consultationId: string }>(xs: readonly T[]) =>
      groupBy(xs, (x) => x.consultationId);
    const [events, files, consents, addenda, followUps, callsOf] = [
      by(extras.events),
      by(extras.attachments),
      by(extras.consents),
      by(clinical.addenda),
      by(clinical.followUps),
      by<CallIn & { consultationId: string }>([...calls, ...rtcCalls]),
    ];
    const notes = new Map(clinical.notes.map((n) => [n.consultationId, n]));
    const review = new Map(reviews.map((r) => [r.consultationId, r]));
    return rows.map((c) => ({
      consult: consultOf(c, {
        events: events.get(c.id) ?? [],
        derived: derived?.get(c.id) ?? [],
        attachments: files.get(c.id) ?? [],
        consents: consents.get(c.id) ?? [],
        ...(notes.has(c.id) ? { note: notes.get(c.id) } : {}),
        addenda: addenda.get(c.id) ?? [],
        followUps: followUps.get(c.id) ?? [],
        calls: callsOf.get(c.id) ?? [],
        ...(review.has(c.id) ? { review: review.get(c.id) } : {}),
      }),
      farm: farmOf(c.farmId, farms.get(c.farmId)),
      flock: (c.flockId === null ? undefined : flocks.get(c.flockId)) ?? snapshotFlock(c),
    }));
  }

  /** App flocks by id (with the 14-day trend when asked). */
  private async flockMap(ids: readonly string[], trend = false): Promise<Map<string, AppFlock>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const [views, trends] = await Promise.all([
      this.deps.flocksService.viewsFor(unique),
      trend
        ? this.deps.flocksService.appTrends(unique, TREND_DAYS)
        : Promise.resolve(new Map<string, AppDay[]>()),
    ]);
    return new Map(views.map((f) => [f.id, flockOf(f, trends.get(f.id) ?? [])]));
  }

  private async rxRows(
    vetId: string,
    q: { take: number; ids?: readonly string[]; status?: 'DRAFT'; farmId?: string },
  ) {
    const b = await this.deps.prescriptionsService.appBundle(vetId, q);
    const [farms, flocks] = await Promise.all([
      this.deps.farmClient.batch([...new Set(b.rows.map((r) => r.farmId))]),
      this.flockMap(b.flocks.map((f) => f.flockId)),
    ]);
    const items = groupBy(b.items, (i) => i.rxId);
    const rxFlocks = groupBy(b.flocks, (f) => f.rxId);
    const outcomes = new Map(b.outcomes.map((o) => [o.rxId, o]));
    return b.rows.map((r) => {
      const fs = rxFlocks.get(r.id) ?? [];
      return {
        rx: rxOf(r, items.get(r.id) ?? [], fs, outcomes.get(r.id)),
        farm: farmOf(r.farmId, farms.get(r.farmId)),
        flocks: fs.map(
          (f) =>
            flocks.get(f.flockId) ?? {
              id: f.flockId,
              farmId: r.farmId,
              shed: f.shedName,
              birdType: f.birdType as BirdType,
              ageDays: f.ageDays,
              startCount: f.strengthSnapshot,
              count: f.strengthSnapshot,
              avgWeightKg: 0,
              trend: [],
            },
        ),
      };
    });
  }

  private async labRows(vetId: string, farmId?: string) {
    const b = await this.deps.labsService.appForVet(vetId, 200);
    const rows = farmId === undefined ? b.rows : b.rows.filter((r) => r.farmId === farmId);
    const [farms, flocks] = await Promise.all([
      this.deps.farmClient.batch([...new Set(rows.map((r) => r.farmId))]),
      this.flockMap(rows.map((r) => r.flockId)),
    ]);
    const items = groupBy(b.items, (i) => i.bookingId);
    const farmOfRow = new Map<string, AppFarm>();
    return rows.flatMap((r) => {
      const farm = farmOfRow.get(r.farmId) ?? farmOf(r.farmId, farms.get(r.farmId));
      farmOfRow.set(r.farmId, farm);
      const flock =
        flocks.get(r.flockId) ??
        snapshotFlock({
          flockId: r.flockId,
          farmId: r.farmId,
          flockSnapshot: { shedName: r.shedName, birdType: r.birdType },
        });
      return labBookingsOf(r, items.get(r.id) ?? [], b.results, b.slots.get(r.pickupSlotId)).map(
        (l) => ({
          ...l,
          farm,
          flock,
        }),
      );
    });
  }
}
