import { ConflictError, NotFoundError, UnauthorizedError, ValidationError } from '@farmx/common/errors';
import { isUniqueViolation, type Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import { type Paging, decodeCursor, toPageResult } from '../../middleware/paging.js';
import type { Actor } from '../audit/index.js';
import type { ColdchainRepository, DeviceRow, Inserted } from './coldchain.repository.js';
import { keyMatches, mkt, newGatewayKey, parseKey } from './coldchain.rules.js';

type Deps = Pick<
  Cradle,
  | 'coldchainRepository'
  | 'coldExcursions'
  | 'storageRepository'
  | 'stockRepository'
  | 'quarantineRepository'
  | 'fulfilmentReadRepository'
  | 'warehousesService'
  | 'auditService'
  | 'runInTransaction'
>;
export interface ReadingIn {
  sensor: string;
  at: string;
  tempC: number;
  humidity?: number | null;
}

const actorOf = (c: Caller): Actor => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
const conflict = (message: string, reason: string, extra: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...extra } });
const WINDOWS = { '6h': 6, '24h': 24, '7d': 168 } as const;
const PRE_DISPATCH = ['ALLOCATED', 'ASSIGNED', 'PICKING', 'PACKING', 'QC', 'READY_TO_DISPATCH'];
/** Readings older than this, or more than 5 minutes ahead, are refused by the ingest. */
const MAX_AGE_MS = 30 * 86_400_000;
const MAX_AHEAD_MS = 5 * 60_000;
const MAX_RANGE_MS = 92 * 86_400_000;

/**
 * D-77 W10.01/.02/.06/.08 cold rooms: sensors and gateways, IoT ingest (`/iot/coldchain/readings`,
 * device key, ≤ 500 readings, replay-safe), manual readings (logger failure), dashboard, room
 * charts (raw 6 h; hourly rollup 24 h / 7 d), reports with MKT and the CSV export.
 */
export class ColdchainService {
  constructor(private readonly deps: Deps) {}

  private get repo(): ColdchainRepository {
    return this.deps.coldchainRepository;
  }

  // ── devices ──

  async devices(caller: Caller, q: { warehouseId?: string; zoneId?: string; kind?: string; status?: string }, p: Paging) {
    if (q.warehouseId !== undefined) caller.access.require('cold_chain.view', q.warehouseId);
    const after = decodeCursor(p.cursor)?.[0];
    const rows = await this.repo.devices(caller.access.scope('cold_chain.view'), {
      ...q,
      ...(typeof after === 'string' ? { cursor: after } : {}),
      limit: p.limit,
    });
    const page = toPageResult(rows, { limit: p.limit }, (d) => [d.id]);
    return { ...page, items: page.items.map((d) => this.deviceView(d)) };
  }

  async device(caller: Caller, id: string) {
    const d = await this.visible(caller, id);
    const keys = d.kind === 'GATEWAY' ? await this.repo.keys(d.id) : [];
    return { ...this.deviceView(d), keys };
  }

  async createDevice(
    caller: Caller,
    input: { warehouseId: string; kind: 'SENSOR' | 'GATEWAY'; code: string; name: string; zoneId?: string | null; gatewayId?: string | null; model?: string | null; serialNo?: string | null; intervalSeconds?: number },
  ) {
    await this.deps.warehousesService.requireVisible(caller, input.warehouseId, 'cold_chain.manage');
    await this.checkLinks(input.warehouseId, input.kind, input.zoneId ?? null, input.gatewayId ?? null);
    const id = uuidv7();
    await this.deps
      .runInTransaction(async (tx) => {
        const d = await this.repo.createDevice(tx, {
          id,
          warehouseId: input.warehouseId,
          kind: input.kind,
          code: input.code,
          name: input.name,
          zoneId: input.kind === 'SENSOR' ? (input.zoneId ?? null) : null,
          gatewayId: input.kind === 'SENSOR' ? (input.gatewayId ?? null) : null,
          model: input.model ?? null,
          serialNo: input.serialNo ?? null,
          intervalSeconds: input.intervalSeconds ?? 300,
          createdBy: caller.userId,
        });
        await this.audit(tx, actorOf(caller), 'cold_device.created', d.id, { code: d.code, kind: d.kind }, null);
      })
      .catch((e: unknown) => {
        if (isUniqueViolation(e)) throw conflict('A device with this code exists in this warehouse', 'CODE_TAKEN');
        throw e;
      });
    return this.device(caller, id);
  }

  async updateDevice(
    caller: Caller,
    id: string,
    input: { expectedVersion: number; name?: string; zoneId?: string | null; gatewayId?: string | null; model?: string | null; serialNo?: string | null; intervalSeconds?: number },
  ) {
    const pre = await this.visible(caller, id);
    caller.access.require('cold_chain.manage', pre.warehouseId);
    if (pre.kind === 'SENSOR') await this.checkLinks(pre.warehouseId, 'SENSOR', input.zoneId === undefined ? pre.zoneId : input.zoneId, input.gatewayId === undefined ? pre.gatewayId : input.gatewayId);
    const { expectedVersion, ...rest } = input;
    await this.deps.runInTransaction(async (tx) => {
      const d = await this.lockActive(tx, id, expectedVersion);
      await this.repo.updateDevice(tx, d.id, d.kind === 'SENSOR' ? rest : { ...rest, zoneId: null, gatewayId: null });
      await this.audit(tx, actorOf(caller), 'cold_device.updated', d.id, rest, null);
    });
    return this.device(caller, id);
  }

  async retireDevice(caller: Caller, id: string, input: { expectedVersion: number; reason: string }) {
    const pre = await this.visible(caller, id);
    caller.access.require('cold_chain.manage', pre.warehouseId);
    await this.deps.runInTransaction(async (tx) => {
      const d = await this.lockActive(tx, id, input.expectedVersion);
      if ((await this.repo.lockOpen(tx, d.id)) !== null) throw conflict('Close the open excursion of this sensor first', 'EXCURSION_OPEN');
      await this.repo.updateDevice(tx, d.id, { status: 'RETIRED' });
      if (d.kind === 'GATEWAY') for (const k of await this.repo.keys(d.id)) await this.repo.revokeKey(tx, k.kid, caller.userId);
      await this.audit(tx, actorOf(caller), 'cold_device.retired', d.id, null, input.reason);
    });
    return this.device(caller, id);
  }

  /** A gateway key `kid.secret`: the secret is returned ONCE (only its SHA-256 is stored). */
  async createKey(caller: Caller, gatewayId: string) {
    const g = await this.visible(caller, gatewayId);
    caller.access.require('cold_chain.manage', g.warehouseId);
    if (g.kind !== 'GATEWAY' || g.status !== 'ACTIVE') throw conflict('Keys are issued to active gateways only', 'NOT_A_GATEWAY');
    const k = newGatewayKey();
    await this.deps.runInTransaction(async (tx) => {
      await this.repo.createKey(tx, { id: uuidv7(), gatewayId: g.id, kid: k.kid, keyHash: k.hash, createdBy: caller.userId });
      await this.audit(tx, actorOf(caller), 'cold_device.key_issued', g.id, { kid: k.kid }, null);
    });
    return { gatewayId: g.id, kid: k.kid, key: k.key, header: 'X-Device-Key', shownOnce: true };
  }

  async revokeKey(caller: Caller, kid: string, input: { reason: string }) {
    const key = await this.repo.keyByKid(kid);
    const g = key === null ? null : await this.repo.device(key.gatewayId);
    if (key === null || g === null || !caller.access.can('cold_chain.view', g.warehouseId)) throw new NotFoundError('Key');
    caller.access.require('cold_chain.manage', g.warehouseId);
    await this.deps.runInTransaction(async (tx) => {
      if ((await this.repo.revokeKey(tx, kid, caller.userId)).count === 0) throw conflict('This key is already revoked', 'ALREADY_REVOKED');
      await this.audit(tx, actorOf(caller), 'cold_device.key_revoked', g.id, { kid }, input.reason);
    });
    return { kid, revoked: true };
  }

  // ── readings ──

  /**
   * Gateway batch (no JWT): key check (constant time), sensors of THIS gateway only, then one tx:
   * insert (replays skipped) + rollup + excursion evaluation per device (sorted: no deadlocks).
   */
  async ingest(rawKey: string | undefined, readings: readonly ReadingIn[]) {
    const parsed = parseKey(rawKey);
    const key = parsed === null ? null : await this.repo.keyByKid(parsed.kid);
    if (parsed === null || key?.revokedAt !== null || !keyMatches(parsed.secret, key.keyHash))
      throw new UnauthorizedError('Invalid device key');
    const gateway = await this.repo.device(key.gatewayId);
    if (gateway?.status !== 'ACTIVE') throw new UnauthorizedError('Invalid device key');
    const sensors = new Map(
      (await this.repo.gatewaySensors(gateway.id, [...new Set(readings.map((r) => r.sensor))])).map((s) => [s.code, s.id]),
    );
    const now = Date.now();
    const rejected: { index: number; reason: string }[] = [];
    const rows: { deviceId: string; at: string; tempC: number; humidity: number | null }[] = [];
    readings.forEach((r, index) => {
      const deviceId = sensors.get(r.sensor);
      const t = Date.parse(r.at);
      if (deviceId === undefined) rejected.push({ index, reason: 'UNKNOWN_SENSOR' });
      else if (t > now + MAX_AHEAD_MS || t < now - MAX_AGE_MS) rejected.push({ index, reason: 'TIME_OUT_OF_RANGE' });
      else rows.push({ deviceId, at: new Date(t).toISOString(), tempC: r.tempC, humidity: r.humidity ?? null });
    });
    const accepted = await this.store(rows, 'GATEWAY', { userId: null, reason: null });
    void this.repo.touchKey(key.kid).catch(() => undefined);
    return { accepted, duplicates: rows.length - accepted, rejected };
  }

  /** W10.08 manual reading (logger down, §22.1 fallback): reason required, evaluated like a gateway's. */
  async manualReading(caller: Caller, deviceId: string, input: { at: string; tempC: number; humidity?: number | null; reason: string }) {
    const d = await this.visible(caller, deviceId);
    caller.access.require('cold_chain.manage', d.warehouseId);
    if (d.kind !== 'SENSOR' || d.status !== 'ACTIVE') throw conflict('Readings are recorded on active sensors', 'NOT_A_SENSOR');
    const t = Date.parse(input.at);
    if (t > Date.now() + MAX_AHEAD_MS) throw new ValidationError([{ path: 'body.at', message: 'cannot be in the future' }]);
    const accepted = await this.store(
      [{ deviceId: d.id, at: new Date(t).toISOString(), tempC: input.tempC, humidity: input.humidity ?? null }],
      'MANUAL',
      { userId: caller.userId, reason: input.reason },
    );
    if (accepted === 0) throw conflict('A reading at this time already exists', 'DUPLICATE_READING');
    return { deviceId: d.id, at: new Date(t).toISOString(), tempC: input.tempC, source: 'MANUAL' };
  }

  private async store(
    rows: { deviceId: string; at: string; tempC: number; humidity: number | null }[],
    source: 'GATEWAY' | 'MANUAL',
    by: { userId: string | null; reason: string | null },
  ): Promise<number> {
    if (rows.length === 0) return 0;
    rows.sort((a, b) => (a.deviceId === b.deviceId ? (a.at < b.at ? -1 : 1) : a.deviceId < b.deviceId ? -1 : 1));
    const { count, next } = await this.deps.runInTransaction(async (tx) => {
      const inserted = await this.repo.ingest(rows, source, by, tx);
      const byDevice = new Map<string, Inserted[]>();
      for (const r of inserted) byDevice.set(r.deviceId, [...(byDevice.get(r.deviceId) ?? []), r]);
      const all = [];
      for (const [deviceId, list] of [...byDevice].sort(([a], [b]) => (a < b ? -1 : 1)))
        all.push(...(await this.deps.coldExcursions.evaluate(tx, deviceId, list)));
      return { count: inserted.length, next: all };
    });
    await this.deps.coldExcursions.schedule(next);
    return count;
  }

  async readings(caller: Caller, q: { deviceId?: string; zoneId?: string; warehouseId: string; from: string; to: string }, p: Paging) {
    caller.access.require('cold_chain.view', q.warehouseId);
    const { from, to } = this.range(q.from, q.to);
    const ids = await this.deviceIdsOf(q.warehouseId, q.zoneId, q.deviceId);
    const [at, dev] = decodeCursor(p.cursor) ?? [];
    const cursor = typeof at === 'string' && typeof dev === 'string' ? { at: new Date(at), deviceId: dev } : null;
    const rows = await this.repo.readings(ids, from, to, cursor, p.limit);
    const page = toPageResult(rows, { limit: p.limit }, (r) => [r.at.toISOString(), r.deviceId]);
    return {
      ...page,
      items: page.items.map((r) => ({
        deviceId: r.deviceId,
        at: r.at,
        tempC: Number(r.tempC),
        humidity: r.humidity === null ? null : Number(r.humidity),
        source: r.source,
        reason: r.reason,
      })),
    };
  }

  // ── W10.01 dashboard + W10.02 room ──

  /** D-78 C22: mean of the sensors' newest humidity (last 24 h), capacity and occupancy in units. */
  private roomFacts(
    deviceIds: readonly string[],
    zoneId: string,
    humidity: ReadonlyMap<string, number>,
    capacity: ReadonlyMap<string, number>,
    units: ReadonlyMap<string, number>,
  ) {
    const hs = deviceIds.flatMap((d) => (humidity.has(d) ? [humidity.get(d) ?? 0] : []));
    const cap = capacity.get(zoneId) ?? 0;
    const used = units.get(zoneId) ?? 0;
    return {
      humidityPct: hs.length === 0 ? null : Math.round((hs.reduce((a, b) => a + b, 0) / hs.length) * 10) / 10,
      capacity: { units: cap },
      occupancy: { units: used, pct: cap === 0 ? null : Math.round((used / cap) * 1000) / 10 },
    };
  }

  async dashboard(caller: Caller, warehouseId: string) {
    caller.access.require('cold_chain.view', warehouseId);
    const end = new Date(Date.now() + 86_400_000);
    const [zones, sensors, open, counts, holds, queue] = await Promise.all([
      this.deps.storageRepository.zones(warehouseId),
      this.repo.sensors([warehouseId]),
      this.repo.openExcursions([warehouseId]),
      this.repo.counts('ALL', warehouseId),
      this.deps.quarantineRepository.excursionHoldCount(warehouseId),
      this.deps.fulfilmentReadRepository.queueCounts([warehouseId], warehouseId, end),
    ]);
    const soon = Date.now() + 30 * 86_400_000;
    const coldZones = zones.filter((z) => sensors.some((s) => s.zoneId === z.id)).map((z) => z.id);
    const [humidity, capacity, units] = await Promise.all([
      this.repo.latestHumidity(sensors.map((s) => s.id), new Date(Date.now() - 86_400_000)),
      this.deps.storageRepository.zoneCapacities(coldZones),
      this.deps.stockRepository.zoneUnits(coldZones),
    ]);
    const rooms = zones
      .filter((z) => sensors.some((s) => s.zoneId === z.id))
      .map((z) => {
        const ds = sensors.filter((s) => s.zoneId === z.id);
        const exc = open.find((e) => e.zoneId === z.id) ?? null;
        const online = ds.filter((s) => s.offlineSince === null && s.lastReadingAt !== null);
        const temps = online.map((s) => Number(s.lastTempC));
        return {
          zoneId: z.id,
          code: z.code,
          name: z.name,
          temperatureClass: z.temperatureClass,
          minC: z.minTempC === null ? null : Number(z.minTempC),
          maxC: z.maxTempC === null ? null : Number(z.maxTempC),
          tempC: temps.length === 0 ? null : Math.round((temps.reduce((a, b) => a + b, 0) / temps.length) * 100) / 100,
          state: exc !== null ? 'EXCURSION' : online.length === 0 ? 'OFFLINE' : 'OK',
          openExcursion: exc === null ? null : { id: exc.id, excNo: exc.excNo, level: exc.level, startedAt: exc.startedAt },
          sensors: ds.length,
          sensorsOffline: ds.length - online.length,
          ...this.roomFacts(ds.map((s) => s.id), z.id, humidity, capacity, units),
        };
      });
    return {
      warehouseId,
      rooms,
      excursions: counts,
      activeHolds: holds,
      coldOrdersQueue: queue.filter((r) => PRE_DISPATCH.includes(r.status)).reduce((n, r) => n + r.cold, 0),
      deviceHealth: {
        sensors: sensors.length,
        online: sensors.filter((s) => s.offlineSince === null && s.lastReadingAt !== null).length,
        offline: sensors.filter((s) => s.offlineSince !== null).length,
        neverReported: sensors.filter((s) => s.lastReadingAt === null).length,
        calibrationDue30d: sensors.filter((s) => s.calibratedUntil === null || s.calibratedUntil.getTime() < soon).length,
      },
      asOf: new Date().toISOString(),
    };
  }

  async room(caller: Caller, warehouseId: string, zoneId: string, window: keyof typeof WINDOWS) {
    caller.access.require('cold_chain.view', warehouseId);
    const zone = await this.deps.storageRepository.zone(warehouseId, zoneId);
    if (zone === null) throw new NotFoundError('Room');
    const ds = (await this.repo.sensors([warehouseId])).filter((s) => s.zoneId === zoneId);
    const ids = ds.map((d) => d.id);
    const from = new Date(Date.now() - WINDOWS[window] * 3_600_000);
    const [limits, stock, excursions, humidity, capacity] = await Promise.all([
      ds[0] === undefined ? null : this.deps.coldExcursions.limits(ds[0]),
      this.deps.stockRepository.zoneStock(zoneId),
      this.repo.excursionsIn(ids, from, new Date()),
      this.repo.latestHumidity(ids, new Date(Date.now() - 86_400_000)),
      this.deps.storageRepository.zoneCapacities([zoneId]),
    ]);
    const series =
      window === '6h'
        ? (await this.repo.series(ids, from)).map((r) => ({
            deviceId: r.deviceId,
            at: r.at,
            tempC: Number(r.tempC),
            humidityPct: r.humidity === null ? null : Number(r.humidity),
          }))
        : (await this.repo.hours(ids, from, new Date())).map((h) => ({
            deviceId: h.deviceId,
            at: h.hour,
            tempC: Math.round((Number(h.sumC) / h.count) * 100) / 100,
            minC: Number(h.minC),
            maxC: Number(h.maxC),
          }));
    const bins = new Map<string, { units: number; batches: number }>();
    for (const s of stock) {
      const b = bins.get(s.binId) ?? { units: 0, batches: 0 };
      bins.set(s.binId, { units: b.units + s.onHand, batches: b.batches + 1 });
    }
    const codes = new Map((await this.deps.storageRepository.binLocations([...bins.keys()])).map((b) => [b.id, b.code]));
    return {
      zoneId,
      code: zone.code,
      name: zone.name,
      temperatureClass: zone.temperatureClass,
      ...this.roomFacts(ids, zoneId, humidity, capacity, new Map([[zoneId, stock.reduce((n, s) => n + s.onHand, 0)]])),
      limits,
      window,
      sensors: ds.map((d) => this.deviceView(d)),
      series,
      bays: [...bins].map(([binId, v]) => ({ binId, code: codes.get(binId) ?? null, ...v })),
      excursions: excursions.map((e) => this.deps.coldExcursions.view(e)),
    };
  }

  // ── W10.06 reports ──

  async report(caller: Caller, q: { warehouseId: string; zoneId?: string; deviceId?: string; from: string; to: string }) {
    caller.access.require('cold_chain.view', q.warehouseId);
    const { from, to } = this.range(q.from, q.to);
    const ds = (await this.repo.sensors([q.warehouseId])).filter(
      (d) => (q.zoneId === undefined || d.zoneId === q.zoneId) && (q.deviceId === undefined || d.id === q.deviceId),
    );
    const ids = ds.map((d) => d.id);
    const [hours, excursions] = await Promise.all([this.repo.hours(ids, from, to), this.repo.excursionsIn(ids, from, to)]);
    const devices = ds.map((d) => {
      const hs = hours.filter((h) => h.deviceId === d.id);
      const count = hs.reduce((s, h) => s + h.count, 0);
      const expected = Math.max(1, Math.floor((to.getTime() - from.getTime()) / (d.intervalSeconds * 1000)));
      const min = hs.reduce<(typeof hs)[number] | null>((m, h) => (m === null || Number(h.minC) < Number(m.minC) ? h : m), null);
      const max = hs.reduce<(typeof hs)[number] | null>((m, h) => (m === null || Number(h.maxC) > Number(m.maxC) ? h : m), null);
      return {
        deviceId: d.id,
        code: d.code,
        name: d.name,
        zoneId: d.zoneId,
        readings: count,
        expected,
        syncPct: Math.min(100, Math.round((count / expected) * 1000) / 10),
        minC: min === null ? null : Number(min.minC),
        minAtHour: min?.hour ?? null,
        maxC: max === null ? null : Number(max.maxC),
        maxAtHour: max?.hour ?? null,
        avgC: count === 0 ? null : Math.round((hs.reduce((s, h) => s + Number(h.sumC), 0) / count) * 100) / 100,
        mktC: mkt(hs.reduce((s, h) => s + h.arrSum, 0), count),
        excursions: excursions.filter((e) => e.deviceId === d.id).length,
        calibratedUntil: d.calibratedUntil,
      };
    });
    return { warehouseId: q.warehouseId, from, to, devices };
  }

  /** Raw readings of the window as CSV, read in batches of 5,000 (≤ 92 days, ≤ 500,000 rows). */
  async *exportCsv(caller: Caller, q: { warehouseId: string; zoneId?: string; deviceId?: string; from: string; to: string }) {
    caller.access.require('cold_chain.view', q.warehouseId);
    const { from, to } = this.range(q.from, q.to);
    const ids = await this.deviceIdsOf(q.warehouseId, q.zoneId, q.deviceId);
    yield 'deviceId,at,tempC,humidity,source\n';
    let after: { at: Date; deviceId: string } | null = null;
    for (let total = 0; total < 500_000; ) {
      const rows = await this.repo.exportBatch(ids, from, to, after, 5_000);
      if (rows.length === 0) return;
      yield rows
        .map((r) => `${r.deviceId},${r.at.toISOString()},${r.tempC.toString()},${r.humidity?.toString() ?? ''},${r.source}\n`)
        .join('');
      total += rows.length;
      const last = rows.at(-1);
      after = last === undefined ? null : { at: last.at, deviceId: last.deviceId };
      if (rows.length < 5_000) return;
    }
  }

  // ── helpers ──

  /** A date-only `to` (panel date picker) includes that whole day. */
  private range(f: string, t: string) {
    const from = new Date(f);
    const to = new Date(t.length === 10 ? Date.parse(t) + 86_400_000 : t);
    if (!(from < to)) throw new ValidationError([{ path: 'querystring.to', message: 'must be after from' }]);
    if (to.getTime() - from.getTime() > MAX_RANGE_MS) throw new ValidationError([{ path: 'querystring.from', message: 'range is at most 92 days' }]);
    return { from, to };
  }

  private async deviceIdsOf(warehouseId: string, zoneId?: string, deviceId?: string) {
    const ds = (await this.repo.sensors([warehouseId])).filter(
      (d) => (zoneId === undefined || d.zoneId === zoneId) && (deviceId === undefined || d.id === deviceId),
    );
    return ds.map((d) => d.id);
  }

  private async checkLinks(warehouseId: string, kind: string, zoneId: string | null, gatewayId: string | null) {
    if (kind !== 'SENSOR') return;
    if (zoneId !== null && (await this.deps.storageRepository.zone(warehouseId, zoneId)) === null)
      throw new ValidationError([{ path: 'body.zoneId', message: 'is not a zone of this warehouse' }]);
    if (gatewayId !== null) {
      const g = await this.repo.device(gatewayId);
      if (g?.kind !== 'GATEWAY' || g.warehouseId !== warehouseId)
        throw new ValidationError([{ path: 'body.gatewayId', message: 'is not a gateway of this warehouse' }]);
    }
  }

  private async visible(caller: Caller, id: string): Promise<DeviceRow> {
    const d = await this.repo.device(id);
    if (d === null || !caller.access.can('cold_chain.view', d.warehouseId)) throw new NotFoundError('Device');
    return d;
  }

  private async lockActive(tx: Tx, id: string, expectedVersion: number): Promise<DeviceRow> {
    const d = await this.repo.lockDevice(tx, id);
    if (d === null) throw new NotFoundError('Device');
    if (d.status !== 'ACTIVE') throw conflict('The device is retired', 'INVALID_STATE');
    if (d.version !== expectedVersion) throw conflict('This record changed meanwhile; reload', 'VERSION_CONFLICT', { currentVersion: d.version });
    return d;
  }

  private audit(tx: Tx, actor: Actor, action: string, id: string, after: object | null, reason: string | null) {
    return this.deps.auditService.record(tx, actor, { action, targetType: 'cold_device', targetId: id, after, reason });
  }

  deviceView(d: DeviceRow) {
    return {
      id: d.id,
      warehouseId: d.warehouseId,
      zoneId: d.zoneId,
      kind: d.kind,
      code: d.code,
      name: d.name,
      gatewayId: d.gatewayId,
      model: d.model,
      serialNo: d.serialNo,
      intervalSeconds: d.intervalSeconds,
      calibratedUntil: d.calibratedUntil,
      status: d.status,
      lastReadingAt: d.lastReadingAt,
      lastTempC: d.lastTempC === null ? null : Number(d.lastTempC),
      online: d.lastReadingAt !== null && d.offlineSince === null,
      offlineSince: d.offlineSince,
      version: d.version,
    };
  }
}
