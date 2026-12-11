import { ConflictError, NotFoundError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { emitWarehouseEvent } from '../../adapters/events.js';
import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import { type Paging, decodeCursor, toPageResult } from '../../middleware/paging.js';
import type { Actor } from '../audit/index.js';
import type { ColdchainRepository, DeviceRow, ExcursionRow, Inserted } from './coldchain.repository.js';
import {
  LEVEL,
  LEVEL_LABEL,
  type Limits,
  defaultLimits,
  isSpike,
  levelDue,
  minutesFor,
  mkt,
  outOfRange,
} from './coldchain.rules.js';

type Deps = Pick<
  Cradle,
  | 'coldchainRepository'
  | 'storageRepository'
  | 'stockRepository'
  | 'stockService'
  | 'quarantineService'
  | 'quarantineRepository'
  | 'auditService'
  | 'runInTransaction'
  | 'jobsRuntime'
>;
/** Next timed level to schedule after commit. */
interface Next {
  id: string;
  level: number;
  at: number;
}

const SYSTEM: Actor = { userId: null, ip: null, requestId: null };
const actorOf = (c: Caller): Actor => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
const conflict = (message: string, reason: string, extra: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...extra } });
const STATUS_LABEL: Record<string, string> = {
  OPEN: 'Out of range',
  RECOVERED: 'Back in range',
  UNDER_INVESTIGATION: 'Under investigation',
  CLOSED: 'Closed',
  DISMISSED: 'Dismissed (sensor fault)',
};
const num = (d: { toString(): string } | null) => (d === null ? null : Number(d.toString()));
const farther = (side: string, a: number, b: number) => (side === 'LOW' ? Math.min(a, b) : Math.max(a, b));

/**
 * D-77 W10.05 excursions. A reading outside the room's limits opens one (one OPEN per device);
 * time out of range raises the level (warning → critical → stock hold) by delayed jobs, a reading
 * that comes in late, or the 15-minute sweep, whichever is first; a spike (hard limit, or a sharp
 * rise) goes straight to hold. Hold = every batch available in the room's bins → W14 quality hold.
 * Back in range → RECOVERED with each batch's exposure minutes. Lock order: device → excursion →
 * stock positions (holds).
 */
export class ColdExcursions {
  constructor(private readonly deps: Deps) {}

  private get repo(): ColdchainRepository {
    return this.deps.coldchainRepository;
  }

  /** Limits of a sensor: ACTIVE policy of its room, else 'ALL', else the room's own range. */
  async limits(device: Pick<DeviceRow, 'warehouseId' | 'zoneId'>, tx?: Tx): Promise<Limits | null> {
    if (device.zoneId === null) return null;
    const [policies, zone] = await Promise.all([
      this.repo.activeAlarm([device.zoneId, 'ALL'], tx),
      this.deps.storageRepository.zone(device.warehouseId, device.zoneId, tx),
    ]);
    const p = policies.find((x) => x.scopeKey === device.zoneId) ?? policies.find((x) => x.scopeKey === 'ALL');
    if (p !== undefined)
      return {
        policyId: p.id,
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
      };
    if (zone === null) return null;
    return defaultLimits({ minTempC: num(zone.minTempC), maxTempC: num(zone.maxTempC), temperatureClass: zone.temperatureClass });
  }

  /** New readings of one device (ascending), in the ingest tx. Returns timed levels to schedule. */
  async evaluate(tx: Tx, deviceId: string, rows: readonly Inserted[]): Promise<Next[]> {
    const device = await this.repo.lockDevice(tx, deviceId);
    const newest = rows.at(-1);
    if (device === null || newest === undefined) return [];
    const lastAt = device.lastReadingAt;
    const live = lastAt === null ? [...rows] : rows.filter((r) => r.at > lastAt);
    await this.repo.setLast(tx, deviceId, newest.at, newest.tempC);
    if (live.length === 0) return [];
    const limits = await this.limits(device, tx);
    if (limits === null) return [];
    let open = await this.repo.lockOpen(tx, deviceId);
    let prev = device.lastReadingAt === null || device.lastTempC === null ? null : { at: device.lastReadingAt, tempC: Number(device.lastTempC) };
    const next: Next[] = [];
    for (const r of live) {
      const side = outOfRange(r.tempC, limits);
      const spike = isSpike(r.tempC, prev, r.at, limits);
      if (open === null) {
        if (side !== null || spike) {
          open = await this.create(tx, device, limits, spike ? 'SPIKE' : (side ?? 'HIGH'), r, null);
          next.push(...(await this.raise(tx, open, spike ? LEVEL.HOLD : LEVEL.ALERT, limits)));
          open = await this.repo.lockExcursion(tx, open.id);
        }
      } else if (side === null && !spike) {
        await this.recover(tx, open, r.at, r.tempC);
        open = null;
      } else {
        const peak = farther(open.kind === 'LOW' ? 'LOW' : 'HIGH', Number(open.peakC), r.tempC);
        open = await this.repo.updateExcursion(tx, open.id, { peakC: peak.toFixed(2), lastC: r.tempC.toFixed(2) });
        const due = spike ? LEVEL.HOLD : levelDue((r.at.getTime() - open.startedAt.getTime()) / 60_000, limits);
        if (due > open.level) {
          next.push(...(await this.raise(tx, open, due, limits)));
          open = await this.repo.lockExcursion(tx, open.id);
        }
      }
      prev = { at: r.at, tempC: r.tempC };
    }
    return next;
  }

  /** Delayed job / sweep: raise an OPEN excursion to the level its time out of range has reached. */
  async escalate(id: string): Promise<Next[]> {
    return this.deps.runInTransaction(async (tx) => {
      const e = await this.repo.lockExcursion(tx, id);
      if (e?.status !== 'OPEN') return [];
      const device = await this.repo.device(e.deviceId, tx);
      const limits = device === null ? null : await this.limits(device, tx);
      if (limits === null) return [];
      const due = levelDue((Date.now() - e.startedAt.getTime()) / 60_000, limits);
      return due > e.level ? this.raise(tx, e, due, limits) : this.nextOf(e, limits);
    });
  }

  /** 15-minute sweep: missed escalations + sensors gone silent. */
  async sweep() {
    let checked = 0;
    for (const { id } of await this.repo.openIds()) {
      await this.schedule(await this.escalate(id));
      checked += 1;
    }
    let offline = 0;
    const now = Date.now();
    for (const d of await this.repo.sensors()) {
      const limits = await this.limits(d);
      const silentFor = d.lastReadingAt === null ? null : now - d.lastReadingAt.getTime();
      if (limits !== null && d.offlineSince === null && silentFor !== null && silentFor > limits.offlineAfterMin * 60_000) {
        offline += (await this.repo.markOffline(d.id, new Date(now))).count;
      }
    }
    return { checked, offline };
  }

  /** After commit: the next level of each excursion as a delayed job (jobId per level: no duplicates). */
  async schedule(next: readonly Next[]) {
    for (const n of next)
      await this.deps.jobsRuntime
        .enqueue('cold-escalate', { excursionId: n.id }, `exc-${n.id}-${String(n.level)}`, Math.max(0, n.at - Date.now()))
        .catch(() => false);
  }

  // ── staff actions ──

  /** W10.02 "Raise excursion": manual, with a reason (e.g. door left open, logger down). */
  async raiseManual(caller: Caller, input: { deviceId: string; reason: string; tempC?: number | null }) {
    const d = await this.repo.device(input.deviceId);
    if (d === null || !caller.access.can('cold_chain.view', d.warehouseId)) throw new NotFoundError('Device');
    caller.access.require('cold_chain.manage', d.warehouseId);
    const limits = await this.limits(d);
    if (limits === null) throw conflict('This sensor watches no cold room', 'NO_LIMITS');
    const t = input.tempC ?? (d.lastTempC === null ? limits.maxC : Number(d.lastTempC));
    const { id, next } = await this.deps.runInTransaction(async (tx) => {
      await this.repo.lockDevice(tx, d.id);
      if ((await this.repo.lockOpen(tx, d.id)) !== null) throw conflict('This sensor already has an open excursion', 'EXCURSION_OPEN');
      const e = await this.create(tx, d, limits, 'MANUAL', { deviceId: d.id, at: new Date(), tempC: t }, { by: caller.userId, reason: input.reason });
      await this.audit(tx, actorOf(caller), 'cold_excursion.raised', e, input.reason);
      return { id: e.id, next: await this.raise(tx, e, LEVEL.ALERT, limits) };
    });
    await this.schedule(next);
    return this.get(caller, id);
  }

  async acknowledge(caller: Caller, id: string, input: { expectedVersion: number; note?: string | null }) {
    await this.step(caller, id, input.expectedVersion, ['OPEN', 'RECOVERED', 'UNDER_INVESTIGATION'], async (tx, e) => {
      if (e.acknowledgedAt !== null) throw conflict('Already acknowledged', 'ALREADY_ACKNOWLEDGED');
      await this.repo.updateExcursion(tx, id, { acknowledgedBy: caller.userId, acknowledgedAt: new Date() });
      return 'cold_excursion.acknowledged';
    }, input.note ?? null);
    return this.get(caller, id);
  }

  /** W10.07: one QI- investigation (shared with W14.07); the excursion's holds wait for its decision. */
  async investigate(caller: Caller, id: string, input: { expectedVersion: number }) {
    await this.step(caller, id, input.expectedVersion, ['RECOVERED'], async (tx, e) => {
      const qi = await this.deps.quarantineService.openInTx(tx, caller, {
        warehouseId: e.warehouseId,
        source: 'EXCURSION',
        sourceId: e.id,
        batchId: null,
      });
      await this.deps.quarantineRepository.attachInvestigation(tx, e.holdIds, qi);
      await this.repo.updateExcursion(tx, id, { status: 'UNDER_INVESTIGATION', investigationId: qi });
      return 'cold_excursion.investigation_opened';
    });
    return this.get(caller, id);
  }

  /** Sensor fault: never once stock was held (the holds need an investigation). */
  async dismiss(caller: Caller, id: string, input: { expectedVersion: number; reason: string }) {
    await this.step(caller, id, input.expectedVersion, ['OPEN', 'RECOVERED'], async (tx, e) => {
      if (e.holdIds.length > 0) throw conflict('Stock was put on hold: investigate instead', 'HOLDS_EXIST');
      await this.repo.updateExcursion(tx, id, {
        status: 'DISMISSED',
        endedAt: e.endedAt ?? new Date(),
        closedBy: caller.userId,
        closedAt: new Date(),
        closeReason: input.reason,
      });
      return 'cold_excursion.dismissed';
    }, input.reason);
    return this.get(caller, id);
  }

  /** RECOVERED without holds, or once its investigation is decided / cancelled. */
  async close(caller: Caller, id: string, input: { expectedVersion: number; reason: string }) {
    await this.step(caller, id, input.expectedVersion, ['RECOVERED', 'UNDER_INVESTIGATION'], async (tx, e) => {
      if (e.status === 'RECOVERED' && e.holdIds.length > 0) throw conflict('Stock was put on hold: investigate first', 'INVESTIGATION_REQUIRED');
      if (e.investigationId !== null) {
        const qi = await this.deps.quarantineRepository.investigation(e.investigationId, tx);
        if (qi?.status !== 'DECIDED' && qi?.status !== 'CANCELLED')
          throw conflict('The investigation is not decided yet', 'INVESTIGATION_NOT_DECIDED');
      }
      await this.repo.updateExcursion(tx, id, { status: 'CLOSED', closedBy: caller.userId, closedAt: new Date(), closeReason: input.reason });
      return 'cold_excursion.closed';
    }, input.reason);
    return this.get(caller, id);
  }

  // ── reads ──

  async list(caller: Caller, q: { warehouseId?: string; status?: string; zoneId?: string; deviceId?: string }, p: Paging) {
    if (q.warehouseId !== undefined) caller.access.require('cold_chain.view', q.warehouseId);
    const after = decodeCursor(p.cursor)?.[0];
    const rows = await this.repo.excursions(caller.access.scope('cold_chain.view'), {
      ...q,
      ...(typeof after === 'string' ? { cursor: after } : {}),
      limit: p.limit,
    });
    const page = toPageResult(rows, { limit: p.limit }, (e) => [e.id]);
    return { ...page, items: page.items.map((e) => this.view(e)) };
  }

  async get(caller: Caller, id: string) {
    const e = await this.repo.excursion(id);
    if (e === null || !caller.access.can('cold_chain.view', e.warehouseId)) throw new NotFoundError('Excursion');
    const to = e.endedAt ?? new Date();
    const [device, hours, history] = await Promise.all([
      this.repo.device(e.deviceId),
      this.repo.hours([e.deviceId], new Date(e.startedAt.getTime() - 3_600_000), new Date(to.getTime() + 3_600_000)),
      this.deps.auditService.forTargets([e.id], null, 100),
    ]);
    return {
      ...this.view(e),
      device: device === null ? null : { id: device.id, code: device.code, name: device.name },
      evidence: hours.map((h) => ({
        hour: h.hour,
        minC: Number(h.minC),
        maxC: Number(h.maxC),
        avgC: Math.round((Number(h.sumC) / h.count) * 100) / 100,
        readings: h.count,
      })),
      mktC: mkt(hours.reduce((s, h) => s + h.arrSum, 0), hours.reduce((s, h) => s + h.count, 0)),
      history,
    };
  }

  /** W10.05 "Download report": the excursion window, raw readings (CSV). */
  async reportCsv(caller: Caller, id: string) {
    const e = await this.repo.excursion(id);
    if (e === null || !caller.access.can('cold_chain.view', e.warehouseId)) throw new NotFoundError('Excursion');
    const from = new Date(e.startedAt.getTime() - 3_600_000);
    const to = new Date((e.endedAt ?? new Date()).getTime() + 3_600_000);
    const rows = await this.repo.exportBatch([e.deviceId], from, to, null, 20_000);
    const lines = ['excNo,deviceId,at,tempC,source', ...rows.map((r) => [e.excNo, r.deviceId, r.at.toISOString(), r.tempC.toString(), r.source].join(','))];
    return { fileName: `${e.excNo}.csv`, body: `${lines.join('\n')}\n` };
  }

  /** W10.12: exposure of a batch across rooms vs its stability policy (variant, else temperature class). */
  async batchExposure(caller: Caller, batchId: string) {
    if (!caller.access.holdsAnywhere('cold_chain.view')) throw new NotFoundError('Batch');
    const batch = await this.deps.stockRepository.batch(batchId);
    if (batch === null) throw new NotFoundError('Batch');
    const [rows, [variant]] = await Promise.all([this.repo.exposures(batchId), this.deps.stockService.projection([batch.variantId])]);
    const tc = (variant as { temperatureClass?: string } | undefined)?.temperatureClass ?? null;
    const policies = await this.repo.activeStability(tc === null ? [batch.variantId] : [batch.variantId, tc]);
    const policy = policies.find((p) => p.scopeKey === batch.variantId) ?? policies[0] ?? null;
    const minutes = rows.reduce((s, r) => s + r.minutes, 0);
    const mktC = mkt(rows.reduce((s, r) => s + r.arrSum, 0), rows.reduce((s, r) => s + r.readings, 0));
    const exceeded =
      policy !== null && (minutes > policy.maxExcursionMinutes || (policy.maxMktC !== null && mktC !== null && mktC > Number(policy.maxMktC)));
    return {
      batchId,
      batchNo: batch.batchNo,
      cumulativeMinutes: minutes,
      excursionMktC: mktC,
      policy:
        policy === null
          ? null
          : { id: policy.id, name: policy.name, maxExcursionMinutes: policy.maxExcursionMinutes, maxMktC: num(policy.maxMktC) },
      status: policy === null ? 'NO_POLICY' : exceeded ? 'EXCEEDED' : 'WITHIN',
      remainingMinutes: policy === null ? null : Math.max(0, policy.maxExcursionMinutes - minutes),
      excursions: rows.map((r) => ({ excursionId: r.excursionId, warehouseId: r.warehouseId, minutes: r.minutes, peakC: Number(r.peakC), at: r.at })),
    };
  }

  // ── internals ──

  private async create(
    tx: Tx,
    d: DeviceRow,
    l: Limits,
    kind: string,
    r: Inserted,
    manual: { by: string; reason: string } | null,
  ): Promise<ExcursionRow> {
    return this.repo.createExcursion(tx, {
      id: uuidv7(),
      excNo: await this.deps.stockService.nextDocNo(tx, 'EXC'),
      warehouseId: d.warehouseId,
      zoneId: d.zoneId,
      deviceId: d.id,
      policyId: l.policyId,
      kind,
      startedAt: r.at,
      peakC: r.tempC.toFixed(2),
      lastC: r.tempC.toFixed(2),
      raisedBy: manual?.by ?? null,
      reason: manual?.reason ?? null,
    });
  }

  /** Every level from the current one up to `to` (event per level); HOLD puts the room's stock on hold. */
  private async raise(tx: Tx, e: ExcursionRow, to: number, l: Limits): Promise<Next[]> {
    const from = e.levels === null || (e.levels as unknown[]).length === 0 ? LEVEL.ALERT : e.level + 1;
    const levels = [...((e.levels as { level: number; at: string }[] | null) ?? [])];
    const now = new Date();
    for (let lv = from; lv <= to; lv += 1) {
      levels.push({ level: lv, at: now.toISOString() });
      await emitWarehouseEvent(
        tx,
        'warehouse.cold_excursion_escalated.v1',
        {
          excursionId: e.id,
          excNo: e.excNo,
          warehouseId: e.warehouseId,
          zoneId: e.zoneId,
          deviceId: e.deviceId,
          kind: e.kind,
          level: lv,
          peakC: e.peakC.toString(),
          title: `${LEVEL_LABEL[lv] ?? 'Alert'}: ${e.kind === 'LOW' ? 'below' : e.kind === 'MANUAL' ? 'raised by staff for' : 'above'} the room range`,
          escalatedAt: now.toISOString(),
        },
        uuidv7(),
      );
    }
    const holdIds = to >= LEVEL.HOLD && e.level < LEVEL.HOLD ? await this.holdRoom(tx, e) : [];
    const updated = await this.repo.updateExcursion(tx, e.id, {
      level: Math.max(e.level, to),
      levels,
      ...(holdIds.length === 0 ? {} : { holdIds: [...e.holdIds, ...holdIds] }),
    });
    await this.audit(tx, SYSTEM, `cold_excursion.level_${String(to)}`, updated, null);
    return this.nextOf(updated, l);
  }

  private nextOf(e: ExcursionRow, l: Limits): Next[] {
    if (e.status !== 'OPEN' || e.level >= LEVEL.HOLD) return [];
    const lv = e.level + 1;
    return [{ id: e.id, level: lv, at: e.startedAt.getTime() + minutesFor(lv, l) * 60_000 }];
  }

  /** FR-WMS-18: every batch with available units in the room's bins → one W14 hold per batch × bin. */
  private async holdRoom(tx: Tx, e: ExcursionRow): Promise<string[]> {
    if (e.zoneId === null) return [];
    const stock = (await this.deps.stockRepository.zoneStock(e.zoneId, tx)).filter((s) => s.available > 0);
    const ids: string[] = [];
    for (const s of stock) {
      const batch = await this.deps.stockRepository.batch(s.batchId, tx);
      if (batch === null) continue;
      ids.push(
        await this.deps.quarantineService.holdInTx(
          tx,
          SYSTEM,
          {
            warehouseId: s.warehouseId,
            batchId: s.batchId,
            variantId: batch.variantId,
            binId: s.binId,
            qty: s.available,
            reasonCode: 'TEMPERATURE',
            notes: `Cold excursion ${e.excNo}: room out of range (peak ${e.peakC.toString()} °C)`,
            source: 'EXCURSION',
            sourceRef: e.id,
          },
          'system',
        ),
      );
    }
    return ids;
  }

  /** Back in range: RECOVERED + exposure minutes of every batch in the room (MKT from the rollup). */
  private async recover(tx: Tx, e: ExcursionRow, at: Date, tempC: number) {
    await this.repo.updateExcursion(tx, e.id, { status: 'RECOVERED', endedAt: at, lastC: tempC.toFixed(2) });
    if (e.zoneId === null) return;
    const minutes = Math.max(1, Math.ceil((at.getTime() - e.startedAt.getTime()) / 60_000));
    const w = await this.repo.window(tx, e.deviceId, e.startedAt, at);
    const batches = new Map<string, string>();
    for (const s of await this.deps.stockRepository.zoneStock(e.zoneId, tx)) batches.set(s.batchId, s.warehouseId);
    await this.repo.addExposures(
      tx,
      [...batches].map(([batchId, warehouseId]) => ({
        id: uuidv7(),
        batchId,
        warehouseId,
        excursionId: e.id,
        minutes,
        peakC: e.peakC,
        arrSum: w.arrSum,
        readings: w.readings,
      })),
    );
    await this.audit(tx, SYSTEM, 'cold_excursion.recovered', e, null);
  }

  private async step(
    caller: Caller,
    id: string,
    expectedVersion: number,
    from: readonly string[],
    run: (tx: Tx, e: ExcursionRow) => Promise<string>,
    reason: string | null = null,
  ) {
    const pre = await this.repo.excursion(id);
    if (pre === null || !caller.access.can('cold_chain.view', pre.warehouseId)) throw new NotFoundError('Excursion');
    caller.access.require('cold_chain.manage', pre.warehouseId);
    await this.deps.runInTransaction(async (tx) => {
      const e = await this.repo.lockExcursion(tx, id);
      if (e === null) throw new NotFoundError('Excursion');
      if (!from.includes(e.status)) throw conflict(`The excursion is ${STATUS_LABEL[e.status] ?? e.status}`, 'INVALID_STATE');
      if (e.version !== expectedVersion)
        throw conflict('This record changed meanwhile; reload', 'VERSION_CONFLICT', { currentVersion: e.version });
      const action = await run(tx, e);
      await this.audit(tx, actorOf(caller), action, e, reason);
    });
  }

  private audit(tx: Tx, actor: Actor, action: string, e: { id: string; excNo: string; level: number }, reason: string | null) {
    return this.deps.auditService.record(tx, actor, {
      action,
      targetType: 'cold_excursion',
      targetId: e.id,
      after: { excNo: e.excNo, level: e.level },
      reason,
    });
  }

  view(e: ExcursionRow) {
    return {
      id: e.id,
      excNo: e.excNo,
      warehouseId: e.warehouseId,
      zoneId: e.zoneId,
      deviceId: e.deviceId,
      policyId: e.policyId,
      kind: e.kind,
      status: e.status,
      statusLabel: STATUS_LABEL[e.status] ?? e.status,
      level: e.level,
      levelLabel: LEVEL_LABEL[e.level] ?? 'Alert',
      levels: e.levels,
      startedAt: e.startedAt,
      endedAt: e.endedAt,
      minutesOut: Math.round(((e.endedAt ?? new Date()).getTime() - e.startedAt.getTime()) / 60_000),
      peakC: Number(e.peakC),
      lastC: Number(e.lastC),
      holdIds: e.holdIds,
      investigationId: e.investigationId,
      acknowledgedBy: e.acknowledgedBy,
      acknowledgedAt: e.acknowledgedAt,
      raisedBy: e.raisedBy,
      reason: e.reason,
      closedAt: e.closedAt,
      closeReason: e.closeReason,
      version: e.version,
    };
  }
}

