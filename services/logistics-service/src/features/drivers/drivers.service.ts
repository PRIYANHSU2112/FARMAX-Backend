import { AppError, ErrorCode, NotFoundError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import type { RunInTransaction, Tx } from '@farmx/database';
import type { DispatchDriverChangedV1, DispatchVehicleChangedV1 } from '@farmx/infra/events';
import { type Redis, logisticsKeys } from '@farmx/infra/redis';

import { emitLogisticsEvent } from '../../adapters/events.js';
import type { MediaClient } from '../../adapters/media-client.js';
import type { WarehouseClient } from '../../adapters/warehouse-client.js';
import { type Caller, type Driver, driverActorOf } from '../../middleware/guards.js';
import { ymd } from '../../middleware/http.js';
import { listWhere, requireAt } from '../../middleware/scope.js';
import { type AuditService, SYSTEM } from '../audit/index.js';
import type { SettingsService } from '../settings/index.js';
import type {
  DriversRepository,
  Eligibility,
  LockedSubject,
  ProfileRow,
  VehicleRow,
} from './drivers.repository.js';

interface Deps {
  driversRepository: DriversRepository;
  auditService: AuditService;
  settingsService: SettingsService;
  runInTransaction: RunInTransaction;
  redis: Redis;
  mediaClient: MediaClient;
  warehouseClient: WarehouseClient;
  logger: Logger;
}

export type SubjectType = 'DRIVER' | 'VEHICLE';
export interface Subject {
  warehouseId: string | null;
  userId: string | null;
  regNo: string | null;
  deleted: boolean;
}
type Me = Omit<Driver, 'requestId'>;

const GUARD_CACHE_SECONDS = 60;
const NO_URLS: Record<string, string> = {};

const sameEligibility = (cur: LockedSubject, e: Eligibility) =>
  cur.eligible === e.eligible &&
  cur.coldEligible === e.coldEligible &&
  cur.eligibilityReasons.join() === e.reasons.join() &&
  ymd(cur.eligibilityValidUntil) === ymd(e.validUntil);

const eligibilityView = (r: ProfileRow | VehicleRow) => ({
  eligible: r.eligible,
  coldEligible: r.coldEligible,
  reasons: r.eligibilityReasons,
  validUntil: ymd(r.eligibilityValidUntil),
});

const vehicleView = (v: VehicleRow) => ({
  vehicleId: v.vehicleId,
  regNo: v.regNo,
  vehicleClass: v.vehicleClass,
  refrigerated: v.refrigerated,
  warehouseId: v.warehouseId,
  fleetStatus: v.fleetStatus,
  eligibility: eligibilityView(v),
});

/**
 * Driver profiles and vehicle compliance (D-67): the projection of the warehouse fleet master,
 * the driver's own app data (consent, photo, PAN / Aadhaar copies) and the eligibility that gates
 * trips in warehouse-service (`logistics.eligibility_changed.v1`, highest version wins).
 */
export class DriversService {
  constructor(private readonly deps: Deps) {}

  // ── driver guard ──

  /** The ACTIVE, live profile linked to this login (positive answers cached 60 s). */
  async activeDriverOf(userId: string): Promise<Me | null> {
    const key = logisticsKeys.driverOf(userId);
    try {
      const raw = await this.deps.redis.get(key);
      if (raw !== null) return JSON.parse(raw) as Me;
    } catch (err) {
      this.deps.logger.warn({ err }, 'driver cache unavailable; reading the database');
    }
    const row = await this.deps.driversRepository.activeByUser(userId);
    if (row?.fleetStatus !== 'ACTIVE' || row.deletedAt !== null) return null;
    const me: Me = {
      driverId: row.driverId,
      userId,
      warehouseId: row.warehouseId,
      defaultVehicleId: row.defaultVehicleId,
    };
    await this.deps.redis
      .set(key, JSON.stringify(me), 'EX', GUARD_CACHE_SECONDS)
      .catch(() => undefined);
    return me;
  }

  private async forget(userId: string | null | undefined): Promise<void> {
    if (userId == null) return;
    await this.deps.redis.del(logisticsKeys.driverOf(userId)).catch(() => undefined);
  }

  // ── projection (events + resync) ──

  /** Applies a warehouse driver snapshot; false when an equal or newer one was applied. */
  async applyDriverSnapshot(tx: Tx, s: DispatchDriverChangedV1): Promise<boolean> {
    const prev = await this.deps.driversRepository.applyDriver(tx, s);
    if (prev === undefined) return false;
    await this.forget(prev?.userId);
    await this.forget(s.userId);
    return true;
  }

  async applyVehicleSnapshot(tx: Tx, s: DispatchVehicleChangedV1): Promise<boolean> {
    return (await this.deps.driversRepository.applyVehicle(tx, s)) !== undefined;
  }

  /**
   * Recomputes one subject's eligibility under a row lock: `compute` gets the subject facts and
   * returns the new eligibility; a change is stored (version + 1) and published to warehouse.
   */
  async updateEligibility(
    tx: Tx,
    type: SubjectType,
    id: string,
    compute: (s: { refrigerated: boolean; deleted: boolean }) => Promise<Eligibility>,
    correlationId: string,
  ): Promise<void> {
    const repo = this.deps.driversRepository;
    const cur = await repo.lockSubject(tx, type, id);
    if (cur === null) return;
    const e = await compute({ refrigerated: cur.refrigerated, deleted: cur.deletedAt !== null });
    if (sameEligibility(cur, e)) return;
    const version =
      type === 'DRIVER'
        ? await repo.saveDriverEligibility(tx, id, e)
        : await repo.saveVehicleEligibility(tx, id, e);
    await emitLogisticsEvent(
      tx,
      'logistics.eligibility_changed.v1',
      {
        subjectType: type,
        subjectId: id,
        eligible: e.eligible,
        coldEligible: e.coldEligible,
        reasons: e.reasons,
        validUntil: ymd(e.validUntil),
        version,
      },
      correlationId,
    );
  }

  /** Bulk recompute: id pages of every driver / vehicle. */
  idPage(type: SubjectType, after: string | null, take: number): Promise<string[]> {
    return type === 'DRIVER'
      ? this.deps.driversRepository.driverIds(after, take)
      : this.deps.driversRepository.vehicleIds(after, take);
  }

  // ── facts other features need ──

  /** A document owner: home warehouse (null = pool), app login (drivers), reg. no. (vehicles). */
  async subjectOf(type: SubjectType, id: string, tx?: Tx): Promise<Subject | null> {
    const repo = this.deps.driversRepository;
    if (type === 'DRIVER') {
      const p = await repo.profile(id, tx);
      return p === null
        ? null
        : {
            warehouseId: p.warehouseId,
            userId: p.userId,
            regNo: null,
            deleted: p.deletedAt !== null,
          };
    }
    const v = await repo.vehicle(id, tx);
    return v === null
      ? null
      : { warehouseId: v.warehouseId, userId: null, regNo: v.regNo, deleted: false };
  }

  /** Shift start: the driver's eligibility, consent and default vehicle. */
  async facts(driverId: string) {
    const p = await this.deps.driversRepository.profile(driverId);
    if (p === null) throw new NotFoundError('Driver');
    return {
      driverId: p.driverId,
      warehouseId: p.warehouseId,
      driverType: p.driverType,
      defaultVehicleId: p.defaultVehicleId,
      photoKey: p.photoKey,
      locationConsentVersion: p.locationConsentVersion,
      eligible: p.eligible,
      coldEligible: p.coldEligible,
      reasons: p.eligibilityReasons,
    };
  }

  /** Vehicles with their eligibility (shift start, panels). */
  async vehicleFacts(ids: readonly string[]) {
    if (ids.length === 0) return [];
    const rows = await this.deps.driversRepository.vehiclesFacts(ids);
    return rows.map((v) => ({
      vehicleId: v.vehicleId,
      regNo: v.regNo,
      vehicleClass: v.vehicleClass,
      refrigerated: v.refrigerated,
      fleetStatus: v.fleetStatus,
      eligible: v.eligible,
      coldEligible: v.coldEligible,
      reasons: v.eligibilityReasons,
    }));
  }

  /** Statements (TDS): PAN verified (copied from an approved PAN document) and the 194C(6) flag. */
  async taxFacts(driverId: string, tx?: Tx) {
    const p = await this.deps.driversRepository.profile(driverId, tx);
    if (p === null) throw new NotFoundError('Driver');
    return { panVerified: p.panHash !== null, panMasked: p.panMasked, exempt: p.tdsExempt };
  }

  /** Serialises TDS for one driver (approve): the FY totals are read under this lock. */
  async lockProfile(tx: Tx, driverId: string): Promise<void> {
    await tx.$queryRaw`SELECT 1 FROM "logistics_driver_profiles" WHERE "driverId" = ${driverId}::uuid FOR UPDATE`;
  }

  async setTdsExempt(tx: Tx, driverId: string, tdsExempt: boolean): Promise<void> {
    await this.deps.driversRepository.updateProfile(tx, driverId, { tdsExempt });
  }

  /** Registration numbers of vehicles (review queue labels). */
  async regNos(ids: readonly string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await this.deps.driversRepository.vehiclesByIds(ids);
    return new Map(rows.map((v) => [v.vehicleId, v.regNo] as const));
  }

  /** App login of a driver for notifications (null: no app login or deleted). */
  async userIdOf(driverId: string, tx?: Tx): Promise<string | null> {
    const p = await this.deps.driversRepository.profile(driverId, tx);
    return p?.deletedAt === null ? p.userId : null;
  }

  /** Driver id of an app login, deleted profiles included (user.deleted.v1). */
  async driverIdOfUser(tx: Tx, userId: string): Promise<string | null> {
    return (await this.deps.driversRepository.profileByUser(tx, userId))?.driverId ?? null;
  }

  /** Copies an approved PAN / Aadhaar onto the profile (PAN unique among live profiles). */
  async setIdentity(
    tx: Tx,
    driverId: string,
    data:
      | { pan: { cipher: Uint8Array<ArrayBuffer>; keyId: number; hash: string; masked: string } }
      | { aadhaarLast4: string },
  ): Promise<void> {
    await this.deps.driversRepository.updateProfile(
      tx,
      driverId,
      'pan' in data
        ? {
            panCipher: data.pan.cipher,
            panKeyId: data.pan.keyId,
            panHash: data.pan.hash,
            panMasked: data.pan.masked,
          }
        : { aadhaarLast4: data.aadhaarLast4 },
    );
  }

  panTaken(panHash: string, exceptDriverId: string, tx?: Tx): Promise<boolean> {
    return this.deps.driversRepository.panTaken(panHash, exceptDriverId, tx);
  }

  /**
   * DPDP (user.deleted.v1): forget the identity and app data; statements (later phases) stay.
   * The photo is deleted first (idempotent; a failure retries the whole event).
   */
  async forgetUser(tx: Tx, userId: string): Promise<void> {
    const p = await this.deps.driversRepository.profileByUser(tx, userId);
    if (p?.deletedAt !== null) return;
    if (p.photoKey !== null) await this.deps.mediaClient.remove([p.photoKey]);
    await this.deps.driversRepository.updateProfile(tx, p.driverId, {
      photoKey: null,
      panCipher: null,
      panKeyId: null,
      panHash: null,
      panMasked: null,
      aadhaarLast4: null,
      locationConsentVersion: null,
      locationConsentAt: null,
      deletedAt: new Date(),
    });
    await this.deps.auditService.record(tx, SYSTEM, {
      action: 'driver.anonymised',
      targetType: 'driver',
      targetId: p.driverId,
      warehouseId: p.warehouseId,
      reason: 'Account deleted (user.deleted.v1)',
    });
    await this.forget(userId);
  }

  // ── driver app ──

  /** Profile screen: identity (from warehouse), photo, vehicle, consent, eligibility. */
  async me(d: Driver) {
    const repo = this.deps.driversRepository;
    const [p, contacts, consent] = await Promise.all([
      repo.profile(d.driverId),
      this.deps.warehouseClient.drivers([d.driverId]),
      this.deps.settingsService.get('consent'),
    ]);
    if (p === null) throw new NotFoundError('Driver');
    const [vehicle, urls] = await Promise.all([
      p.defaultVehicleId === null ? null : repo.vehicle(p.defaultVehicleId),
      p.photoKey === null ? NO_URLS : this.deps.mediaClient.signRead([p.photoKey]),
    ]);
    const contact = contacts.get(d.driverId);
    return {
      driverId: p.driverId,
      name: contact?.name ?? null,
      phone: contact?.phone ?? null,
      photoUrl: p.photoKey === null ? null : (urls[p.photoKey] ?? null),
      driverType: p.driverType,
      warehouse: contact?.warehouse ?? null,
      vehicle:
        vehicle === null
          ? null
          : {
              vehicleId: vehicle.vehicleId,
              regNo: vehicle.regNo,
              vehicleClass: vehicle.vehicleClass,
              refrigerated: vehicle.refrigerated,
            },
      consent: {
        location: {
          requiredVersion: consent.locationVersion,
          acceptedVersion: p.locationConsentVersion,
          acceptedAt: p.locationConsentAt?.toISOString() ?? null,
          required: p.locationConsentVersion !== consent.locationVersion,
        },
      },
      pan: p.panMasked,
      aadhaarLast4: p.aadhaarLast4,
      eligibility: eligibilityView(p),
    };
  }

  /** Location-tracking consent (must be the current version from settings). */
  async acceptConsent(d: Driver, input: { type: 'LOCATION_TRACKING'; version: number }) {
    const consent = await this.deps.settingsService.get('consent');
    if (input.version !== consent.locationVersion)
      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        'A newer consent text exists; show it again and accept the current version',
        422,
        {
          details: { reason: 'CONSENT_VERSION_OUTDATED', currentVersion: consent.locationVersion },
        },
      );
    const at = new Date();
    await this.deps.runInTransaction(async (tx) => {
      await this.deps.driversRepository.updateProfile(tx, d.driverId, {
        locationConsentVersion: input.version,
        locationConsentAt: at,
      });
      await this.deps.auditService.record(tx, driverActorOf(d), {
        action: 'driver.consent_accepted',
        targetType: 'driver',
        targetId: d.driverId,
        warehouseId: d.warehouseId,
        after: input,
      });
    });
    return { type: input.type, version: input.version, acceptedAt: at.toISOString() };
  }

  /** New profile photo (private image receipt); the old file is deleted after commit. */
  async setPhoto(d: Driver, receipt: string) {
    const file = this.deps.mediaClient.verify(
      receipt,
      d.userId,
      'body.photoReceipt',
      'driver_document',
      true,
    );
    const old = await this.deps.runInTransaction(async (tx) => {
      const p = await this.deps.driversRepository.profile(d.driverId, tx);
      await this.deps.driversRepository.updateProfile(tx, d.driverId, { photoKey: file.key });
      await this.deps.auditService.record(tx, driverActorOf(d), {
        action: 'driver.photo_changed',
        targetType: 'driver',
        targetId: d.driverId,
        warehouseId: d.warehouseId,
      });
      return p?.photoKey ?? null;
    });
    if (old !== null && old !== file.key)
      await this.deps.mediaClient.remove([old]).catch((err: unknown) => {
        this.deps.logger.warn({ err }, 'old driver photo not deleted (media sweep keeps it)');
      });
    return this.me(d);
  }

  // ── panels ──

  /** Driver compliance list (home warehouses in scope; pool drivers GLOBAL only). */
  async list(
    caller: Caller,
    q: { warehouseId?: string; eligible?: boolean; app?: boolean; cursor?: string; limit: number },
  ) {
    const rows = await this.deps.driversRepository.listProfiles(
      {
        ...listWhere(caller, 'drivers.view', q.warehouseId),
        ...(q.eligible === undefined ? {} : { eligible: q.eligible }),
        ...(q.app === undefined ? {} : { userId: q.app ? { not: null } : null }),
      },
      q.cursor,
      q.limit + 1,
    );
    const page = rows.slice(0, q.limit);
    const contacts = await this.deps.warehouseClient.drivers(page.map((r) => r.driverId));
    return {
      items: page.map((p) => ({
        driverId: p.driverId,
        name: contacts.get(p.driverId)?.name ?? null,
        phone: contacts.get(p.driverId)?.phone ?? null,
        driverType: p.driverType,
        warehouseId: p.warehouseId,
        app: p.userId !== null,
        fleetStatus: p.fleetStatus,
        deleted: p.deletedAt !== null,
        consentAccepted: p.locationConsentVersion !== null,
        eligibility: eligibilityView(p),
      })),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.driverId ?? null) : null,
      limit: q.limit,
    };
  }

  async detail(caller: Caller, driverId: string) {
    const p = await this.deps.driversRepository.profile(driverId);
    if (p === null) throw new NotFoundError('Driver');
    requireAt(caller, 'drivers.view', p.warehouseId, 'Driver');
    const [contacts, vehicle, urls] = await Promise.all([
      this.deps.warehouseClient.drivers([driverId]),
      p.defaultVehicleId === null ? null : this.deps.driversRepository.vehicle(p.defaultVehicleId),
      p.photoKey === null ? NO_URLS : this.deps.mediaClient.signRead([p.photoKey]),
    ]);
    const contact = contacts.get(driverId);
    return {
      driverId: p.driverId,
      name: contact?.name ?? null,
      phone: contact?.phone ?? null,
      licenceNo: contact?.licenceNo ?? null,
      photoUrl: p.photoKey === null ? null : (urls[p.photoKey] ?? null),
      driverType: p.driverType,
      warehouse: contact?.warehouse ?? null,
      carrierId: p.carrierId,
      app: p.userId !== null,
      fleetStatus: p.fleetStatus,
      deletedAt: p.deletedAt?.toISOString() ?? null,
      vehicle: vehicle === null ? null : vehicleView(vehicle),
      consent: {
        locationVersion: p.locationConsentVersion,
        acceptedAt: p.locationConsentAt?.toISOString() ?? null,
      },
      pan: p.panMasked,
      aadhaarLast4: p.aadhaarLast4,
      eligibility: eligibilityView(p),
      version: p.version,
    };
  }

  async listVehicles(
    caller: Caller,
    q: {
      warehouseId?: string;
      eligible?: boolean;
      refrigerated?: boolean;
      cursor?: string;
      limit: number;
    },
  ) {
    const rows = await this.deps.driversRepository.listVehicles(
      {
        ...listWhere(caller, 'drivers.view', q.warehouseId),
        ...(q.eligible === undefined ? {} : { eligible: q.eligible }),
        ...(q.refrigerated === undefined ? {} : { refrigerated: q.refrigerated }),
      },
      q.cursor,
      q.limit + 1,
    );
    const page = rows.slice(0, q.limit);
    return {
      items: page.map(vehicleView),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.vehicleId ?? null) : null,
      limit: q.limit,
    };
  }

  async vehicleDetail(caller: Caller, vehicleId: string) {
    const v = await this.deps.driversRepository.vehicle(vehicleId);
    if (v === null) throw new NotFoundError('Vehicle');
    requireAt(caller, 'drivers.view', v.warehouseId, 'Vehicle');
    return { ...vehicleView(v), carrierId: v.carrierId, version: v.version };
  }
}
