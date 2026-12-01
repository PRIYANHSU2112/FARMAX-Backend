import { NotFoundError } from '@farmx/common/errors';
import { type Cache, vetKeys } from '@farmx/infra/redis';

import type { FarmAccess, FarmRef } from '../../adapters/farm-access.js';
import { type ConsultMode, modeViews } from '../../adapters/modes.js';
import type { PoolVersion, Presence } from '../../adapters/pool.js';
import type { VetConfig } from '../../config/index.js';
import type { Farmer } from '../../middleware/guards.js';
import { addDays, conflict, invalid, todayIst, ymd } from '../../middleware/http.js';
import type { AvailabilityService, Slot } from '../availability/index.js';
import { daySlots, istDateOf, nextSlot, slotDays } from '../availability/index.js';
import type { ConsultationsService } from '../consultations/index.js';
import type { PrescriptionsService } from '../prescriptions/index.js';
import type { OptionsService } from '../options/index.js';
import type { ReviewsService } from '../reviews/index.js';
import type { SettingsService } from '../settings/index.js';
import { experienceYears } from '../vets/index.js';
import type { VetsService } from '../vets/index.js';
import type { DirectoryRepository } from './directory.repository.js';
import {
  type BusyMap,
  type ListFilters,
  type Pool,
  type PoolVet,
  cardOf,
  decodeCursor,
  encodeCursor,
  rankedCards,
  slotContextOf,
} from './directory.rules.js';

const POOL_TTL_SECONDS = 60;
const HOME_CARDS = 5;

/**
 * What farmers browse (D-63 phase 2, Figma C-21a / C-21b): home, options, the ranked vet list,
 * vet details, slots and favourites. Reads come from ONE pool snapshot (bookable vets, rules,
 * time off, holidays, labels, thresholds) cached in Redis under the pool version (bumped by every
 * writer after commit; TTL 60 s; stampede-protected; Redis down → Postgres). Slots and next slots
 * are computed per request from the snapshot, so they are never older than "now".
 */
export class DirectoryService {
  constructor(
    private readonly deps: {
      directoryRepository: DirectoryRepository;
      vetsService: VetsService;
      reviewsService: ReviewsService;
      availabilityService: AvailabilityService;
      optionsService: OptionsService;
      settingsService: SettingsService;
      farmAccess: FarmAccess;
      poolVersion: PoolVersion;
      presence: Presence;
      cache: Cache;
      config: Readonly<VetConfig>;
      consultationsService: ConsultationsService;
      prescriptionsService: PrescriptionsService;
    },
  ) {}

  /** C-21a FarmX Vet home: hero, prescriptions entry, book-for-later, recent consult. */
  async home(farmer: Farmer, farmId: string) {
    const farm = await this.deps.farmAccess.require(farmer.userId, farmId);
    const [pool, online] = await Promise.all([this.pool(), this.deps.presence.onlineIds()]);
    const now = new Date();
    const [busy, recentConsult, wait, activeRx] = await Promise.all([
      this.busyOf(
        pool,
        pool.vets.map((v) => v.id),
        now,
      ),
      this.deps.consultationsService.recentForFarm(farmer.userId, farmId),
      this.deps.consultationsService.waitEstimate(online === null ? null : online.size),
      this.deps.prescriptionsService.activeCount(farmId),
    ]);
    const onlineVets = online === null ? null : pool.vets.filter((v) => online.has(v.id));
    const languages =
      onlineVets === null
        ? null
        : [...new Set(onlineVets.flatMap((v) => v.languages))].map((code) => ({
            code,
            label: pool.options.LANGUAGE.find((o) => o.code === code)?.label ?? code,
          }));
    return {
      farm: { farmId: farm.farmId, farmCode: farm.farmCode, name: farm.name },
      hero: {
        onlineVets: onlineVets?.length ?? null,
        languages,
        /** Instant queue estimate: (requests waiting + 1) ÷ vets online × session length. */
        waitMinutes: wait,
        modes: modeViews(this.deps.config),
      },
      /** "See your all medical prescription" card: prescriptions in force. */
      prescriptions: { activeCount: activeRx },
      bookForLater: rankedCards(pool, farm, {}, online, now, busy)
        .slice(0, HOME_CARDS)
        .map((r) => r.card),
      /** The latest consult of this farm (rxNo / summary are phase 5 → null / false). */
      recentConsult,
    };
  }

  /** Filter chips and booking options. */
  async options() {
    const [options, settings] = await Promise.all([
      this.deps.optionsService.snapshot(),
      this.deps.settingsService.snapshot(),
    ]);
    const active = (kind: keyof typeof options) =>
      options[kind].filter((o) => o.active).map((o) => ({ code: o.code, label: o.label }));
    return {
      languages: active('LANGUAGE'),
      specialities: active('SPECIALITY'),
      reviewTags: active('REVIEW_TAG'),
      modes: modeViews(this.deps.config),
      defaultFee: settings.defaultFee,
      bookingHorizonDays: settings.bookingHorizonDays,
    };
  }

  /** C-21b vet list: filters + best match for the farm; keyset over (score, vetId). */
  async list(farmer: Farmer, q: ListFilters & { farmId: string; cursor?: string; limit: number }) {
    const farm = await this.deps.farmAccess.require(farmer.userId, q.farmId);
    const [pool, online] = await Promise.all([this.pool(), this.deps.presence.onlineIds()]);
    const now = new Date();
    const busy = await this.busyOf(
      pool,
      pool.vets.map((v) => v.id),
      now,
    );
    const ranked = rankedCards(pool, farm, q, online, now, busy);
    const after = q.cursor === undefined ? null : decodeCursor(q.cursor);
    if (q.cursor !== undefined && after === null) throw invalid('query.cursor', 'is not valid');
    const rest =
      after === null
        ? ranked
        : ranked.filter(
            (r) => r.score < after[0] || (r.score === after[0] && r.card.vetId > after[1]),
          );
    const page = rest.slice(0, q.limit);
    const last = page.at(-1);
    return {
      items: page.map((r) => r.card),
      nextCursor:
        rest.length > q.limit && last !== undefined
          ? encodeCursor(last.score, last.card.vetId)
          : null,
      limit: q.limit,
    };
  }

  /** C-21a Vet Details. */
  async detail(farmer: Farmer, vetId: string) {
    const [pool, profile, online, isFavorite] = await Promise.all([
      this.pool(),
      this.deps.vetsService.publicProfile(vetId),
      this.deps.presence.onlineIds(),
      this.deps.directoryRepository.isFavorite(farmer.userId, vetId),
    ]);
    if (profile === null) throw new NotFoundError('Vet');
    const vet = this.pooled(pool, vetId) ?? toPoolVet(profile.vet);
    const now = new Date();
    const busy = await this.busyOf(pool, [vet.id], now);
    const card = cardOf(
      pool,
      vet,
      online,
      now,
      nextSlot(slotContextOf(pool, vet, now, undefined, busy)),
    );
    const label = (code: string) =>
      pool.options.SPECIALITY.find((o) => o.code === code)?.label ?? code;
    return {
      ...card,
      about: profile.vet.about,
      experienceYears: experienceYears(profile.vet.practiceSince, istDateOf(now)),
      clinic: { name: profile.vet.clinicName, address: profile.vet.clinicAddress },
      reviewsPreview: await this.deps.reviewsService.preview(vet.id, 5),
      certifications: profile.documents
        .filter((d) => d.type === 'CERTIFICATE')
        .map((d) => ({ id: d.id, title: d.title, imageUrl: d.url })),
      education: profile.documents
        .filter((d) => d.type === 'EDUCATION')
        .map((d) => ({
          id: d.id,
          title: d.title,
          specialities: d.specialities.map((code) => ({ code, label: label(code) })),
        })),
      bookableModes: modeViews(this.deps.config).filter((m) => vet.modes.includes(m.mode)),
      isFavorite,
    };
  }

  /** C-21a / C-21b date strip + time chips (IST). */
  async slots(vetId: string, q: { from?: string; days: number; mode?: ConsultMode }) {
    const pool = await this.pool();
    const vet = this.pooled(pool, vetId);
    if (vet === null) throw new NotFoundError('Vet');
    const today = todayIst();
    const from = q.from ?? today;
    if (from < today) throw invalid('query.from', 'cannot be in the past');
    if (from > addDays(today, pool.settings.bookingHorizonDays - 1))
      throw invalid(
        'query.from',
        `is beyond the ${pool.settings.bookingHorizonDays}-day booking window`,
      );
    const now = new Date();
    const busy = await this.busyOf(pool, [vet.id], now);
    const ctx = slotContextOf(pool, vet, now, q.mode, busy);
    return { vetId, timeZone: 'Asia/Kolkata', from, days: slotDays(ctx, from, q.days) };
  }

  async addFavorite(farmer: Farmer, vetId: string) {
    if ((await this.deps.vetsService.publicProfile(vetId)) === null) throw new NotFoundError('Vet');
    await this.deps.directoryRepository.addFavorite(farmer.userId, vetId);
    return { vetId, isFavorite: true };
  }

  async removeFavorite(farmer: Farmer, vetId: string) {
    await this.deps.directoryRepository.removeFavorite(farmer.userId, vetId);
    return { vetId, isFavorite: false };
  }

  /** My favourite vets that are still listed (newest first). */
  async favorites(farmer: Farmer) {
    const [rows, pool, online] = await Promise.all([
      this.deps.directoryRepository.favoriteVetIds(farmer.userId),
      this.pool(),
      this.deps.presence.onlineIds(),
    ]);
    const now = new Date();
    const vets = rows
      .map((r) => this.pooled(pool, r.vetId))
      .filter((v): v is PoolVet => v !== null);
    const busy = await this.busyOf(
      pool,
      vets.map((v) => v.id),
      now,
    );
    return vets.map((v) =>
      cardOf(pool, v, online, now, nextSlot(slotContextOf(pool, v, now, undefined, busy))),
    );
  }

  // ── booking support (consultations, through index.ts) ──

  /**
   * The slot `slotStart` of one vet as the slot engine offers it (rules, time off, holidays,
   * lead time, horizon, mode) — ignoring bookings: the EXCLUDE constraint decides those. 404 for a
   * vet farmers cannot see; 409 SLOT_UNAVAILABLE for a time the vet does not offer.
   */
  async slotOffer(vetId: string, slotStart: Date, mode: ConsultMode) {
    const pool = await this.pool();
    const vet = this.pooled(pool, vetId);
    if (vet === null) throw new NotFoundError('Vet');
    const slot = this.offered(pool, vet, slotStart, mode, new Date());
    if (slot === null)
      throw conflict('SLOT_UNAVAILABLE', 'This vet does not offer that time; pick another slot', {
        vetId,
      });
    return { vet, slot, settings: pool.settings };
  }

  /**
   * "Any vet" (D-63 #57): vets that offer `slotStart` in `mode` and are not known to be busy then,
   * best match for the farm first (language / speciality chips narrow the list), at most `limit`.
   */
  async candidates(
    farm: FarmRef,
    q: { slotStart: Date; mode: ConsultMode; language?: string; speciality?: string },
    limit: number,
  ) {
    const [pool, online] = await Promise.all([this.pool(), this.deps.presence.onlineIds()]);
    const now = new Date();
    const busy = await this.busyOf(
      pool,
      pool.vets.map((v) => v.id),
      now,
    );
    const filters: ListFilters = {
      mode: q.mode,
      ...(q.language === undefined ? {} : { language: q.language }),
      ...(q.speciality === undefined ? {} : { speciality: q.speciality }),
    };
    const out: { vet: PoolVet; slot: Slot }[] = [];
    for (const r of rankedCards(pool, farm, filters, online, now, busy)) {
      const vet = this.pooled(pool, r.card.vetId);
      const slot = vet === null ? null : this.offered(pool, vet, q.slotStart, q.mode, now, busy);
      if (vet !== null && slot !== null) out.push({ vet, slot });
      if (out.length >= limit) break;
    }
    return { candidates: out, settings: pool.settings };
  }

  /** The next free slots of a vet after `after` (409 SLOT_TAKEN alternatives). */
  async alternatives(vetId: string, after: Date, mode: ConsultMode, limit = 3) {
    const pool = await this.pool();
    const vet = this.pooled(pool, vetId);
    if (vet === null) return [];
    const now = new Date();
    const busy = await this.busyOf(pool, [vetId], now);
    const ctx = slotContextOf(pool, vet, now, mode, busy);
    const out: { vetId: string; start: string; time: string; date: string }[] = [];
    const afterIso = after.toISOString();
    const first = istDateOf(after > now ? after : now);
    for (let i = 0; i < pool.settings.bookingHorizonDays && out.length < limit; i += 1) {
      const date = addDays(first, i);
      for (const slot of daySlots(ctx, date))
        if (slot.available && slot.start > afterIso && out.length < limit)
          out.push({ vetId, start: slot.start, time: slot.time, date });
    }
    return out;
  }

  /** The engine slot starting exactly at `slotStart` (available apart from bookings), or null. */
  private offered(
    pool: Pool,
    vet: PoolVet,
    slotStart: Date,
    mode: ConsultMode,
    now: Date,
    busy?: BusyMap,
  ): Slot | null {
    const ctx = slotContextOf(pool, vet, now, mode, busy);
    const iso = slotStart.toISOString();
    return daySlots(ctx, istDateOf(slotStart)).find((x) => x.start === iso && x.available) ?? null;
  }

  /** Blocked time per vet (the start moved back by the buffer: a slot never ends inside one). */
  private busyOf(pool: Pool, vetIds: readonly string[], now: Date): Promise<BusyMap> {
    const until = new Date(now.getTime() + (pool.settings.bookingHorizonDays + 1) * 86_400_000);
    return this.deps.consultationsService.busy(vetIds, now, until);
  }

  /** The cached pool of the current version (Postgres when Redis is down). */
  async pool(): Promise<Pool> {
    const gen = await this.deps.poolVersion.current();
    if (gen === null) return this.loadPool();
    return this.deps.cache.getOrSet(vetKeys.pool(gen), POOL_TTL_SECONDS, () => this.loadPool());
  }

  private pooled(pool: Pool, vetId: string): PoolVet | null {
    return pool.vets.find((v) => v.id === vetId) ?? null;
  }

  private async loadPool(): Promise<Pool> {
    const { vetsService, availabilityService, optionsService, settingsService } = this.deps;
    const vets = await vetsService.bookable();
    const ids = vets.map((v) => v.id);
    const [{ rules, timeOff }, holidays, options, settings] = await Promise.all([
      availabilityService.forVets(ids),
      availabilityService.upcomingHolidays(),
      optionsService.snapshot(),
      settingsService.snapshot(),
    ]);
    return {
      loadedAt: new Date().toISOString(),
      vets: vets.map(toPoolVet),
      rules: Object.fromEntries(rules),
      timeOff: Object.fromEntries(
        [...timeOff].map(([id, list]) => [
          id,
          list.map((t) => ({
            startsAt: t.startsAt.toISOString(),
            endsAt: t.endsAt.toISOString(),
          })),
        ]),
      ),
      holidays,
      options,
      settings,
    };
  }
}

/** A vet row → the JSON pool shape. */
const toPoolVet = (v: Awaited<ReturnType<VetsService['bookable']>>[number]): PoolVet => ({
  id: v.id,
  kind: v.kind,
  nodeId: v.nodeId,
  name: v.name,
  photoUrl: v.photoUrl,
  degrees: v.degrees,
  title: v.title,
  specialities: v.specialities,
  languages: v.languages,
  territoryCodes: v.territoryCodes,
  modes: v.modes,
  registrationNo: v.registrationNo,
  council: v.council,
  registrationValidTill: ymd(v.registrationValidTill),
  fee: v.fee.toFixed(2),
  ratingSum: v.ratingSum,
  ratingCount: v.ratingCount,
  consultCount: v.consultCount,
  version: v.version,
});
