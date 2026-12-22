import { isSuperAdmin } from '@farmx/common/auth';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '@farmx/common/errors';
import { isUniqueViolation, type Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import { type Paging, csvCell, decodeCursor, toPageResult } from '../../middleware/paging.js';
import type { Actor } from '../audit/index.js';
import { boxRange } from '../fulfilment/index.js';
import type { AlarmPolicyRow, ColdchainRepository, StabilityRow } from './coldchain.repository.js';
import { COOLANT_VALID_HOURS } from './coldchain.rules.js';

type Deps = Pick<
  Cradle,
  | 'coldchainRepository'
  | 'storageRepository'
  | 'assetsRepository'
  | 'fulfilmentRepository'
  | 'fulfilmentPackingRepository'
  | 'fulfilmentSettings'
  | 'stockService'
  | 'mediaClient'
  | 'auditService'
  | 'runInTransaction'
>;

export interface AlarmInput {
  name: string;
  warehouseId?: string | null;
  zoneId?: string | null;
  minC: number;
  maxC: number;
  hardMinC: number;
  hardMaxC: number;
  warnAfterMin: number;
  criticalAfterMin: number;
  holdAfterMin: number;
  spikeDeltaC?: number | null;
  spikeWithinSec?: number | null;
  offlineAfterMin?: number;
  remarks?: string | null;
}
export interface StabilityInput {
  name: string;
  scopeKey: string;
  minC: number;
  maxC: number;
  maxExcursionMinutes: number;
  maxMktC?: number | null;
  requiresLogger?: boolean;
  coolant?: string | null;
  maxTransitHours?: number | null;
}
interface Activate {
  expectedVersion: number;
  reference?: string | null;
  remarks?: string | null;
}

const actorOf = (c: Caller): Actor => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
const conflict = (message: string, reason: string, extra: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...extra } });
const bad = (path: string, message: string) => new ValidationError([{ path, message }]);
const num = (d: { toString(): string } | null) => (d === null ? null : Number(d.toString()));
const ymd = (d: Date | null) => d?.toISOString().slice(0, 10) ?? null;
const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
const TEMP_CLASSES = ['AMBIENT', 'AMB_CTL', 'CC_REF', 'CC_FRZ'];

/** Range and timing rules of an alarm policy (also after a PATCH merge). */
const checkAlarm = (p: { minC: number; maxC: number; hardMinC: number; hardMaxC: number; warnAfterMin: number; criticalAfterMin: number; holdAfterMin: number; spikeDeltaC: number | null; spikeWithinSec: number | null }) => {
  if (!(p.minC < p.maxC)) throw bad('body.maxC', 'must be above minC');
  if (p.hardMinC > p.minC) throw bad('body.hardMinC', 'must be at or below minC');
  if (p.hardMaxC < p.maxC) throw bad('body.hardMaxC', 'must be at or above maxC');
  if (!(p.warnAfterMin <= p.criticalAfterMin && p.criticalAfterMin <= p.holdAfterMin))
    throw bad('body.criticalAfterMin', 'warning ≤ critical ≤ hold minutes');
  if ((p.spikeDeltaC === null) !== (p.spikeWithinSec === null)) throw bad('body.spikeWithinSec', 'spikeDeltaC and spikeWithinSec go together');
};

/**
 * D-77 W10.09 alarm policies, W10.12 stability policies (versions: DRAFT → ACTIVE → SUPERSEDED;
 * activation by another person, GLOBAL key; one ACTIVE per scope — partial unique), W10.10 room
 * qualifications + sensor calibrations + due calendar + register, W10.03 cold packing spec and
 * W10.11 asset KPIs / coolant conditioning.
 */
export class ColdPolicies {
  constructor(private readonly deps: Deps) {}

  private get repo(): ColdchainRepository {
    return this.deps.coldchainRepository;
  }

  // ── W10.09 alarm policies ──

  async alarmPolicies(q: { scopeKey?: string; status?: string }, p: Paging) {
    const after = decodeCursor(p.cursor)?.[0];
    const rows = await this.repo.alarmPolicies({ ...q, ...(typeof after === 'string' ? { cursor: after } : {}), limit: p.limit });
    const page = toPageResult(rows, { limit: p.limit }, (r) => [r.id]);
    return { ...page, items: page.items.map(alarmView) };
  }

  async alarmPolicy(id: string) {
    const p = await this.repo.alarmPolicy(id);
    if (p === null) throw new NotFoundError('Alarm policy');
    return alarmView(p);
  }

  /** Draft for a cold room (`warehouseId` + `zoneId`; key at that warehouse) or the network default 'ALL' (GLOBAL key). */
  async createAlarm(caller: Caller, input: AlarmInput) {
    const scopeKey = await this.alarmScope(caller, input.warehouseId ?? null, input.zoneId ?? null);
    const data = alarmData(input);
    checkAlarm(data);
    const id = uuidv7();
    await this.deps.runInTransaction(async (tx) => {
      await this.repo.createAlarm(tx, { id, name: input.name, scopeKey, ...data, remarks: input.remarks ?? null, createdBy: caller.userId });
      await this.audit(tx, caller, 'cold_policy', 'cold_policy.created', id, { scopeKey, ...data }, null);
    });
    return this.alarmPolicy(id);
  }

  async updateAlarm(caller: Caller, id: string, input: Partial<AlarmInput> & { expectedVersion: number }) {
    await this.deps.runInTransaction(async (tx) => {
      const p = await this.draft(this.repo.lockAlarm(tx, id), input.expectedVersion, 'Alarm policy');
      this.canEdit(caller, p, 'cold_chain.manage');
      const merged = alarmData({ ...alarmInputOf(p), ...input });
      checkAlarm(merged);
      await this.repo.updateAlarm(tx, id, {
        ...merged,
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.remarks === undefined ? {} : { remarks: input.remarks }),
      });
      await this.audit(tx, caller, 'cold_policy', 'cold_policy.updated', id, merged, null);
    });
    return this.alarmPolicy(id);
  }

  async activateAlarm(caller: Caller, id: string, input: Activate) {
    await this.activate(caller, id, input, {
      key: 'cold_chain.manage',
      target: 'cold_policy',
      lock: (tx) => this.repo.lockAlarm(tx, id),
      lockActive: (tx, scope) => this.repo.lockActiveAlarm(tx, scope),
      update: (tx, rowId, data) => this.repo.updateAlarm(tx, rowId, { ...data, ...(rowId === id && input.remarks != null ? { remarks: input.remarks } : {}) }),
    });
    return this.alarmPolicy(id);
  }

  async retireAlarm(caller: Caller, id: string, input: { expectedVersion: number; reason: string }) {
    await this.retire(caller, id, input, 'cold_chain.manage', 'cold_policy', (tx) => this.repo.lockAlarm(tx, id), (tx, data) => this.repo.updateAlarm(tx, id, data));
    return this.alarmPolicy(id);
  }

  // ── W10.12 stability policies (QA: quality.deviation_close) ──

  async stabilityPolicies(q: { scopeKey?: string; status?: string }, p: Paging) {
    const after = decodeCursor(p.cursor)?.[0];
    const rows = await this.repo.stabilityPolicies({ ...q, ...(typeof after === 'string' ? { cursor: after } : {}), limit: p.limit });
    const page = toPageResult(rows, { limit: p.limit }, (r) => [r.id]);
    return { ...page, items: page.items.map(stabilityView) };
  }

  async stabilityPolicy(id: string) {
    const p = await this.repo.stability(id);
    if (p === null) throw new NotFoundError('Stability policy');
    return stabilityView(p);
  }

  /** scopeKey = a variant id or a temperature class. */
  async createStability(caller: Caller, input: StabilityInput) {
    if (!caller.access.isGlobal('quality.deviation_close')) throw new ForbiddenError();
    await this.checkStabilityScope(input.scopeKey);
    if (!(input.minC < input.maxC)) throw bad('body.maxC', 'must be above minC');
    const id = uuidv7();
    await this.deps.runInTransaction(async (tx) => {
      await this.repo.createStability(tx, { id, ...stabilityData(input), createdBy: caller.userId });
      await this.audit(tx, caller, 'stability_policy', 'stability_policy.created', id, input, null);
    });
    return this.stabilityPolicy(id);
  }

  async updateStability(caller: Caller, id: string, input: Partial<StabilityInput> & { expectedVersion: number }) {
    if (!caller.access.isGlobal('quality.deviation_close')) throw new ForbiddenError();
    const { expectedVersion, ...patch } = input;
    await this.deps.runInTransaction(async (tx) => {
      const p = await this.draft(this.repo.lockStability(tx, id), expectedVersion, 'Stability policy');
      const merged = { ...stabilityInputOf(p), ...patch };
      if (patch.scopeKey !== undefined) await this.checkStabilityScope(patch.scopeKey);
      if (!(merged.minC < merged.maxC)) throw bad('body.maxC', 'must be above minC');
      await this.repo.updateStability(tx, id, stabilityData(merged));
      await this.audit(tx, caller, 'stability_policy', 'stability_policy.updated', id, patch, null);
    });
    return this.stabilityPolicy(id);
  }

  async activateStability(caller: Caller, id: string, input: Activate) {
    await this.activate(caller, id, input, {
      key: 'quality.deviation_close',
      target: 'stability_policy',
      lock: (tx) => this.repo.lockStability(tx, id),
      lockActive: (tx, scope) => this.repo.lockActiveStability(tx, scope),
      update: (tx, rowId, data) => this.repo.updateStability(tx, rowId, data),
    });
    return this.stabilityPolicy(id);
  }

  async retireStability(caller: Caller, id: string, input: { expectedVersion: number; reason: string }) {
    await this.retire(caller, id, input, 'quality.deviation_close', 'stability_policy', (tx) => this.repo.lockStability(tx, id), (tx, data) => this.repo.updateStability(tx, id, data));
    return this.stabilityPolicy(id);
  }

  // ── W10.10 qualifications + calibrations ──

  async qualifications(caller: Caller, q: { warehouseId?: string; zoneId?: string }, p: Paging) {
    if (q.warehouseId !== undefined) caller.access.require('cold_chain.view', q.warehouseId);
    const after = decodeCursor(p.cursor)?.[0];
    const rows = await this.repo.qualifications(caller.access.scope('cold_chain.view'), {
      ...q,
      ...(typeof after === 'string' ? { cursor: after } : {}),
      limit: p.limit,
    });
    const page = toPageResult(rows, { limit: p.limit }, (r) => [r.id]);
    return {
      ...page,
      items: page.items.map((r) => ({ ...r, performedAt: ymd(r.performedAt), validUntil: ymd(r.validUntil) })),
    };
  }

  async createQualification(
    caller: Caller,
    input: { warehouseId: string; zoneId: string; kind: string; performedAt: string; validUntil: string; result: string; receipt?: string | null; notes?: string | null },
  ) {
    caller.access.require('cold_chain.manage', input.warehouseId);
    if ((await this.deps.storageRepository.zone(input.warehouseId, input.zoneId)) === null) throw bad('body.zoneId', 'is not a zone of this warehouse');
    if (input.validUntil < input.performedAt) throw bad('body.validUntil', 'is before performedAt');
    const media = input.receipt == null ? null : this.deps.mediaClient.verify(input.receipt, caller.userId, 'body.receipt', 'wms_document');
    const id = uuidv7();
    const row = await this.deps.runInTransaction(async (tx) => {
      const r = await this.repo.createQualification(tx, {
        id,
        warehouseId: input.warehouseId,
        zoneId: input.zoneId,
        kind: input.kind,
        performedAt: day(input.performedAt),
        validUntil: day(input.validUntil),
        result: input.result,
        reportKey: media?.key ?? null,
        notes: input.notes ?? null,
        createdBy: caller.userId,
      });
      await this.audit(tx, caller, 'cold_qualification', 'cold_qualification.recorded', id, { zoneId: input.zoneId, kind: input.kind, result: input.result }, null);
      return r;
    });
    return { ...row, performedAt: ymd(row.performedAt), validUntil: ymd(row.validUntil) };
  }

  async calibrations(caller: Caller, q: { warehouseId: string; deviceId?: string }, p: Paging) {
    caller.access.require('cold_chain.view', q.warehouseId);
    const ids = (await this.repo.devicesOf(q.warehouseId)).map((d) => d.id).filter((x) => q.deviceId === undefined || x === q.deviceId);
    const after = decodeCursor(p.cursor)?.[0];
    const rows = await this.repo.calibrations(ids, { ...(typeof after === 'string' ? { cursor: after } : {}), limit: p.limit });
    const page = toPageResult(rows, { limit: p.limit }, (r) => [r.id]);
    return { ...page, items: page.items.map((r) => ({ ...r, calibratedAt: ymd(r.calibratedAt), validUntil: ymd(r.validUntil) })) };
  }

  /** A sensor's certificate; the device keeps the latest valid-until. */
  async createCalibration(
    caller: Caller,
    input: { deviceId: string; calibratedAt: string; validUntil: string; certificateNo?: string | null; receipt?: string | null },
  ) {
    const d = await this.repo.device(input.deviceId);
    if (d === null || !caller.access.can('cold_chain.view', d.warehouseId)) throw new NotFoundError('Device');
    caller.access.require('cold_chain.manage', d.warehouseId);
    if (d.kind !== 'SENSOR' || d.status !== 'ACTIVE') throw conflict('Calibrations are recorded on active sensors', 'NOT_A_SENSOR');
    if (input.validUntil < input.calibratedAt) throw bad('body.validUntil', 'is before calibratedAt');
    const media = input.receipt == null ? null : this.deps.mediaClient.verify(input.receipt, caller.userId, 'body.receipt', 'wms_document');
    const id = uuidv7();
    const until = day(input.validUntil);
    const row = await this.deps.runInTransaction(async (tx) => {
      const locked = await this.repo.lockDevice(tx, d.id);
      const r = await this.repo.createCalibration(tx, {
        id,
        deviceId: d.id,
        calibratedAt: day(input.calibratedAt),
        validUntil: until,
        certificateNo: input.certificateNo ?? null,
        mediaKey: media?.key ?? null,
        createdBy: caller.userId,
      });
      if (locked !== null && (locked.calibratedUntil === null || locked.calibratedUntil < until))
        await this.repo.updateDevice(tx, d.id, { calibratedUntil: until });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'cold_device.calibrated',
        targetType: 'cold_device',
        targetId: d.id,
        after: { calibrationId: id, validUntil: input.validUntil },
        reason: null,
      });
      return r;
    });
    return { ...row, calibratedAt: ymd(row.calibratedAt), validUntil: ymd(row.validUntil) };
  }

  /** Room qualifications, sensor and logger calibrations whose validity ends in [from, to] (≤ 366 days). */
  async calendar(caller: Caller, q: { warehouseId?: string; from: string; to: string }) {
    if (q.warehouseId !== undefined) caller.access.require('cold_chain.view', q.warehouseId);
    if (q.to < q.from) throw bad('querystring.to', 'is before from');
    if (day(q.to).getTime() - day(q.from).getTime() > 366 * 86_400_000) throw bad('querystring.to', 'range is at most 366 days');
    const scope = caller.access.scope('cold_chain.view');
    const [[quals, sensors], loggers] = await Promise.all([
      this.repo.dueIn(scope, day(q.from), day(q.to), q.warehouseId),
      this.deps.assetsRepository.loggersDue(scope, day(q.from), day(q.to), q.warehouseId),
    ]);
    const today = new Date().toISOString().slice(0, 10);
    const item = (type: string, refId: string, warehouseId: string, label: string, due: Date | null) => {
      const dueOn = ymd(due) ?? '';
      return { type, refId, warehouseId, label, dueOn, state: dueOn < today ? 'OVERDUE' : 'DUE' };
    };
    return [
      ...quals.map((x) => item(`QUALIFICATION_${x.kind}`, x.id, x.warehouseId, `Room ${x.kind}`, x.validUntil)),
      ...sensors.map((x) => item('SENSOR_CALIBRATION', x.id, x.warehouseId, x.code, x.calibratedUntil)),
      ...loggers.map((x) => item('LOGGER_CALIBRATION', x.id, x.warehouseId, x.tag, x.calibratedUntil)),
    ].sort((a, b) => (a.dueOn < b.dueOn ? -1 : a.dueOn > b.dueOn ? 1 : 0));
  }

  /** Calibration register of a warehouse: every in-service sensor and logger with its state. */
  async registerCsv(caller: Caller, warehouseId: string) {
    caller.access.require('cold_chain.view', warehouseId);
    const [devices, loggers] = await Promise.all([this.repo.devicesOf(warehouseId), this.deps.assetsRepository.loggers(warehouseId)]);
    const today = new Date().toISOString().slice(0, 10);
    const soon = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    const state = (until: Date | null) => {
      const u = ymd(until);
      return u === null ? 'NEVER' : u < today ? 'EXPIRED' : u <= soon ? 'DUE_30D' : 'VALID';
    };
    const rows = [
      ['type', 'id', 'code', 'model', 'calibratedUntil', 'state'],
      ...devices.filter((d) => d.status === 'ACTIVE').map((d) => [d.kind, d.id, d.code, d.model, ymd(d.calibratedUntil), state(d.calibratedUntil)]),
      ...loggers.map((l) => ['LOGGER', l.id, l.tag, l.model, ymd(l.calibratedUntil), state(l.calibratedUntil)]),
    ];
    return { fileName: `calibration-register-${today}.csv`, body: `${rows.map((r) => r.map(csvCell).join(',')).join('\n')}\n` };
  }

  // ── W10.03 cold packing spec + W10.11 assets ──

  /** Requirement (box range + stability policies) vs what was packed, box by box. */
  async packingSpec(caller: Caller, shipmentId: string) {
    const s = await this.deps.fulfilmentRepository.shipment(shipmentId);
    if (s === null || !caller.access.can('cold_chain.view', s.warehouseId)) throw new NotFoundError('Shipment');
    const variantIds = [...new Set(s.lines.map((l) => l.variantId))];
    const [variants, settings, pkgs, coolant] = await Promise.all([
      this.deps.stockService.variantRows(variantIds),
      this.deps.fulfilmentSettings.all(s.warehouseId),
      this.deps.fulfilmentPackingRepository.packages(s.id),
      this.deps.assetsRepository.coolantReady(s.warehouseId, new Date(Date.now() - COOLANT_VALID_HOURS * 3_600_000)),
    ]);
    const classes = [...new Set(variants.map((v) => v.temperatureClass))];
    const policies = await this.repo.activeStability([...variantIds, ...classes]);
    const policyOf = (v: { variantId: string; temperatureClass: string }) =>
      policies.find((p) => p.scopeKey === v.variantId) ?? policies.find((p) => p.scopeKey === v.temperatureClass) ?? null;
    const applied = [...new Map(variants.flatMap((v) => { const p = policyOf(v); return p === null ? [] : [[p.id, p] as const]; })).values()];
    const range = boxRange(classes, settings['fulfilment.temperatureRanges']);
    const requiresLogger = s.coldRequired && (applied.length === 0 || applied.some((p) => p.requiresLogger));
    const coolantKind = applied.find((p) => p.coolant !== null)?.coolant ?? null;
    const transits = applied.flatMap((p) => (p.maxTransitHours === null ? [] : [p.maxTransitHours]));
    const boxes = pkgs.map((p) => {
      const missing = [
        ...(s.coldRequired && p.shipperTag === null ? ['SHIPPER'] : []),
        ...(requiresLogger && p.loggerSerial === null ? ['LOGGER'] : []),
        ...(s.coldRequired && p.sealNo === null ? ['SEAL'] : []),
        ...(coolantKind !== null && p.coolantCount === 0 ? ['COOLANT'] : []),
      ];
      return { boxNo: p.boxNo, status: p.status, shipperTag: p.shipperTag, loggerSerial: p.loggerSerial, sealNo: p.sealNo, coolantCount: p.coolantCount, missing, ok: missing.length === 0 };
    });
    return {
      shipmentId: s.id,
      shipmentNo: s.shipmentNo,
      status: s.status,
      coldRequired: s.coldRequired,
      range: range === null ? null : { minC: range.minC, maxC: range.maxC },
      incompatible: range === null,
      requirement: {
        shipper: s.coldRequired,
        logger: requiresLogger,
        seal: s.coldRequired,
        coolant: coolantKind,
        maxTransitHours: transits.length === 0 ? null : Math.min(...transits),
        policies: applied.map((p) => ({ id: p.id, name: p.name, scopeKey: p.scopeKey })),
      },
      boxes,
      coolantStock: { conditioned: coolant.ready, notConditioned: coolant.notReady, validHours: COOLANT_VALID_HOURS },
      ready: range !== null && boxes.length > 0 && boxes.every((b) => b.ok),
    };
  }

  async assetKpis(caller: Caller, warehouseId: string) {
    caller.access.require('cold_chain.view', warehouseId);
    const now = new Date();
    const [counts, due, coolant] = await Promise.all([
      this.deps.assetsRepository.countsOf(warehouseId),
      this.deps.assetsRepository.loggersDue('ALL', null, new Date(now.getTime() + 30 * 86_400_000), warehouseId),
      this.deps.assetsRepository.coolantReady(warehouseId, new Date(now.getTime() - COOLANT_VALID_HOURS * 3_600_000)),
    ]);
    const byKind: Record<string, Record<string, number>> = {};
    for (const c of counts) (byKind[c.kind] ??= {})[c.status] = c._count._all;
    const today = now.toISOString().slice(0, 10);
    return {
      warehouseId,
      byKind,
      loggerCalibrationExpired: due.filter((l) => (ymd(l.calibratedUntil) ?? '') < today).length,
      loggerCalibrationDue30d: due.filter((l) => (ymd(l.calibratedUntil) ?? '') >= today).length,
      coolant: { conditioned: coolant.ready, notConditioned: coolant.notReady, validHours: COOLANT_VALID_HOURS },
    };
  }

  /** Coolant packs out of the freezer / chiller: stamped conditioned now (≤ 200 tags, AVAILABLE coolant of this warehouse). */
  async conditionCoolant(caller: Caller, input: { warehouseId: string; tags: string[] }) {
    caller.access.require('cold_chain.manage', input.warehouseId);
    const tags = [...new Set(input.tags.map((t) => t.trim().toUpperCase()))];
    const at = new Date();
    return this.deps.runInTransaction(async (tx) => {
      const rows = new Map((await this.deps.assetsRepository.lockByTags(tx, tags)).map((a) => [a.tag, a] as const));
      const refused = tags.flatMap((t) => {
        const a = rows.get(t);
        const reason =
          a === undefined ? 'UNKNOWN' : a.kind !== 'COOLANT' ? 'NOT_COOLANT' : a.warehouseId !== input.warehouseId ? 'OTHER_WAREHOUSE' : a.status !== 'AVAILABLE' ? a.status : null;
        return reason === null ? [] : [{ tag: t, reason }];
      });
      if (refused.length > 0) throw new ConflictError('Some packs cannot be conditioned', { details: { reason: 'COOLANT_REFUSED', refused } });
      for (const a of rows.values()) await this.deps.assetsRepository.update(tx, a.id, { conditionedAt: at });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'asset.coolant_conditioned',
        targetType: 'asset',
        targetId: input.warehouseId,
        after: { tags, at },
        reason: null,
      });
      return { conditioned: tags.length, at, validUntil: new Date(at.getTime() + COOLANT_VALID_HOURS * 3_600_000) };
    });
  }

  // ── internals ──

  private async alarmScope(caller: Caller, warehouseId: string | null, zoneId: string | null): Promise<string> {
    if (zoneId === null) {
      if (!caller.access.isGlobal('cold_chain.manage')) throw new ForbiddenError();
      return 'ALL';
    }
    if (warehouseId === null) throw bad('body.warehouseId', 'is required with zoneId');
    caller.access.require('cold_chain.manage', warehouseId);
    if ((await this.deps.storageRepository.zone(warehouseId, zoneId)) === null) throw bad('body.zoneId', 'is not a zone of this warehouse');
    return zoneId;
  }

  private async checkStabilityScope(scopeKey: string) {
    if (TEMP_CLASSES.includes(scopeKey)) return;
    if ((await this.deps.stockService.variantRows([scopeKey])).length === 0) throw bad('body.scopeKey', 'is neither a temperature class nor a known variant');
  }

  /** Drafts are edited by their maker or a GLOBAL key holder. */
  private canEdit(caller: Caller, p: { createdBy: string }, key: string) {
    if (!caller.access.isGlobal(key) && p.createdBy !== caller.userId) throw new ForbiddenError();
  }

  private async draft<T extends { status: string; version: number }>(row: Promise<T | null>, expectedVersion: number, what: string): Promise<T> {
    const p = await row;
    if (p === null) throw new NotFoundError(what);
    if (p.status !== 'DRAFT') throw conflict(`Only drafts can be edited (this one is ${p.status})`, 'INVALID_STATE');
    if (p.version !== expectedVersion) throw conflict('This record changed meanwhile; reload', 'VERSION_CONFLICT', { currentVersion: p.version });
    return p;
  }

  /** DRAFT → ACTIVE by a GLOBAL key holder ≠ maker; the scope's current ACTIVE → SUPERSEDED in the same tx. */
  private async activate(
    caller: Caller,
    id: string,
    input: Activate,
    k: {
      key: string;
      target: 'cold_policy' | 'stability_policy';
      lock: (tx: Tx) => Promise<{ id: string; status: string; version: number; createdBy: string; scopeKey: string } | null>;
      lockActive: (tx: Tx, scopeKey: string) => Promise<string | null>;
      update: (tx: Tx, rowId: string, data: { status: 'ACTIVE' | 'SUPERSEDED'; endedAt?: Date; activatedBy?: string; activatedAt?: Date; reference?: string | null }) => Promise<unknown>;
    },
  ) {
    if (!caller.access.isGlobal(k.key)) throw new ForbiddenError();
    try {
      await this.deps.runInTransaction(async (tx) => {
        const p = await this.draft(k.lock(tx), input.expectedVersion, 'Policy');
        if (p.createdBy === caller.userId && !isSuperAdmin(caller)) throw new ForbiddenError('The maker cannot activate their own policy', { details: { reason: 'SOD_VIOLATION' } });
        const now = new Date();
        const current = await k.lockActive(tx, p.scopeKey);
        if (current !== null) await k.update(tx, current, { status: 'SUPERSEDED', endedAt: now });
        await k.update(tx, id, { status: 'ACTIVE', activatedBy: caller.userId, activatedAt: now, reference: input.reference ?? null });
        await this.audit(tx, caller, k.target, `${k.target}.activated`, id, { scopeKey: p.scopeKey, superseded: current }, input.remarks ?? null);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('Another version of this scope was activated meanwhile; reload', 'ACTIVATED_CONCURRENTLY');
      throw e;
    }
  }

  /** DRAFT or ACTIVE → RETIRED (an ACTIVE alarm policy retired = the room falls back to 'ALL' / its own range). */
  private async retire(
    caller: Caller,
    id: string,
    input: { expectedVersion: number; reason: string },
    key: string,
    target: 'cold_policy' | 'stability_policy',
    lock: (tx: Tx) => Promise<{ status: string; version: number; createdBy: string; scopeKey: string } | null>,
    update: (tx: Tx, data: { status: 'RETIRED'; endedAt: Date }) => Promise<unknown>,
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const p = await lock(tx);
      if (p === null) throw new NotFoundError('Policy');
      if (p.status !== 'DRAFT' && p.status !== 'ACTIVE') throw conflict(`The policy is ${p.status}`, 'INVALID_STATE');
      if (p.status === 'ACTIVE' && !caller.access.isGlobal(key)) throw new ForbiddenError();
      this.canEdit(caller, p, key);
      if (p.version !== input.expectedVersion) throw conflict('This record changed meanwhile; reload', 'VERSION_CONFLICT', { currentVersion: p.version });
      await update(tx, { status: 'RETIRED', endedAt: new Date() });
      await this.audit(tx, caller, target, `${target}.retired`, id, { scopeKey: p.scopeKey }, input.reason);
    });
  }

  private audit(tx: Tx, caller: Caller, targetType: 'cold_policy' | 'stability_policy' | 'cold_qualification', action: string, id: string, after: object | null, reason: string | null) {
    return this.deps.auditService.record(tx, actorOf(caller), { action, targetType, targetId: id, after, reason });
  }
}

const alarmData = (i: Pick<AlarmInput, 'minC' | 'maxC' | 'hardMinC' | 'hardMaxC' | 'warnAfterMin' | 'criticalAfterMin' | 'holdAfterMin' | 'spikeDeltaC' | 'spikeWithinSec' | 'offlineAfterMin'>) => ({
  minC: i.minC,
  maxC: i.maxC,
  hardMinC: i.hardMinC,
  hardMaxC: i.hardMaxC,
  warnAfterMin: i.warnAfterMin,
  criticalAfterMin: i.criticalAfterMin,
  holdAfterMin: i.holdAfterMin,
  spikeDeltaC: i.spikeDeltaC ?? null,
  spikeWithinSec: i.spikeWithinSec ?? null,
  offlineAfterMin: i.offlineAfterMin ?? 30,
});
const alarmInputOf = (p: AlarmPolicyRow) => ({
  minC: Number(p.minC),
  maxC: Number(p.maxC),
  hardMinC: Number(p.hardMinC),
  hardMaxC: Number(p.hardMaxC),
  warnAfterMin: p.warnAfterMin,
  criticalAfterMin: p.criticalAfterMin,
  holdAfterMin: p.holdAfterMin,
  spikeDeltaC: num(p.spikeDeltaC),
  spikeWithinSec: p.spikeWithinSec,
  offlineAfterMin: p.offlineAfterMin,
});
const alarmView = (p: AlarmPolicyRow) => ({
  id: p.id,
  name: p.name,
  scopeKey: p.scopeKey,
  ...alarmInputOf(p),
  status: p.status,
  reference: p.reference,
  remarks: p.remarks,
  createdBy: p.createdBy,
  createdAt: p.createdAt,
  activatedBy: p.activatedBy,
  activatedAt: p.activatedAt,
  endedAt: p.endedAt,
  version: p.version,
});
const stabilityData = (i: StabilityInput) => ({
  name: i.name,
  scopeKey: i.scopeKey,
  minC: i.minC,
  maxC: i.maxC,
  maxExcursionMinutes: i.maxExcursionMinutes,
  maxMktC: i.maxMktC ?? null,
  requiresLogger: i.requiresLogger ?? true,
  coolant: i.coolant ?? null,
  maxTransitHours: i.maxTransitHours ?? null,
});
const stabilityInputOf = (p: StabilityRow): StabilityInput => ({
  name: p.name,
  scopeKey: p.scopeKey,
  minC: Number(p.minC),
  maxC: Number(p.maxC),
  maxExcursionMinutes: p.maxExcursionMinutes,
  maxMktC: num(p.maxMktC),
  requiresLogger: p.requiresLogger,
  coolant: p.coolant,
  maxTransitHours: p.maxTransitHours,
});
const stabilityView = (p: StabilityRow) => ({
  id: p.id,
  ...stabilityInputOf(p),
  status: p.status,
  reference: p.reference,
  createdBy: p.createdBy,
  createdAt: p.createdAt,
  activatedBy: p.activatedBy,
  activatedAt: p.activatedAt,
  endedAt: p.endedAt,
  version: p.version,
});
