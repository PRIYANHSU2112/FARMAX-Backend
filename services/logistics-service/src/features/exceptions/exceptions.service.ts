import { NotFoundError } from '@farmx/common/errors';
import type { RunInTransaction, Tx } from '@farmx/database';

import { emitLogisticsEvent } from '../../adapters/events.js';
import { type Caller, actorOf } from '../../middleware/guards.js';
import { conflict, versionConflict } from '../../middleware/http.js';
import { listWhere, requireAt } from '../../middleware/scope.js';
import type { AuditService } from '../audit/index.js';
import type { ExceptionRef, ExceptionRow, ExceptionsRepository } from './exceptions.repository.js';

export type Severity = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export interface RaiseInput {
  type: string;
  refType: string;
  refId: string;
  severity: Severity;
  title: string;
  warehouseId?: string | null;
  driverId?: string | null;
  tripId?: string | null;
  shipmentId?: string | null;
  details?: Record<string, unknown>;
}

type Row = ExceptionRow;

const view = (e: Row) => ({
  exceptionId: e.id,
  type: e.type,
  refType: e.refType,
  refId: e.refId,
  severity: e.severity,
  status: e.status,
  title: e.title,
  warehouseId: e.warehouseId,
  driverId: e.driverId,
  tripId: e.tripId,
  shipmentId: e.shipmentId,
  details: e.details,
  raisedAt: e.raisedAt.toISOString(),
  ackBy: e.ackBy,
  ackAt: e.ackAt?.toISOString() ?? null,
  resolvedBy: e.resolvedBy,
  resolvedAt: e.resolvedAt?.toISOString() ?? null,
  resolution: e.resolution,
  version: e.version,
});

const KEY = 'logistics.exceptions_manage';

/**
 * Control-tower exceptions (D-67 §5.E). One OPEN / ACKNOWLEDGED exception per subject (type +
 * refType + refId): raising it again returns the open one. Raised in the same transaction as the
 * change that causes it (+ `logistics.exception_raised.v1` for alerts).
 */
export class ExceptionsService {
  constructor(
    private readonly deps: {
      exceptionsRepository: ExceptionsRepository;
      auditService: AuditService;
      runInTransaction: RunInTransaction;
    },
  ) {}

  async raise(
    tx: Tx,
    input: RaiseInput,
    correlationId: string,
  ): Promise<{ exceptionId: string; created: boolean }> {
    const repo = this.deps.exceptionsRepository;
    const created = await repo.createIfAbsent(tx, {
      type: input.type,
      refType: input.refType,
      refId: input.refId,
      severity: input.severity,
      title: input.title,
      warehouseId: input.warehouseId ?? null,
      driverId: input.driverId ?? null,
      tripId: input.tripId ?? null,
      shipmentId: input.shipmentId ?? null,
      details: (input.details ?? {}) as object,
    });
    if (created === undefined) {
      const open = await repo.findOpen(tx, {
        type: input.type,
        refType: input.refType,
        refId: input.refId,
      });
      return { exceptionId: open.id, created: false };
    }
    await emitLogisticsEvent(
      tx,
      'logistics.exception_raised.v1',
      {
        exceptionId: created.id,
        type: created.type,
        severity: input.severity,
        refType: created.refType,
        refId: created.refId,
        warehouseId: created.warehouseId,
        driverId: created.driverId,
        tripId: created.tripId,
        shipmentId: created.shipmentId,
      },
      correlationId,
    );
    return { exceptionId: created.id, created: true };
  }

  /** Resolve the open exception of a subject (e.g. the supervisor resolved the custody issue). */
  resolveFor(tx: Tx, ref: ExceptionRef, by: string | null, resolution: string): Promise<void> {
    return this.deps.exceptionsRepository.resolveOpen(tx, ref, by, resolution);
  }

  /** D-75 W18.12: exceptions of one type on a trip (e.g. TEMP_EXCURSION), newest first, at most 100. */
  async ofTrip(tripId: string, type: string) {
    return (await this.deps.exceptionsRepository.ofTrip(tripId, type, 100)).map(view);
  }

  /** Open exceptions of a subject (submit guards). */
  openOf(tx: Tx, refType: string, refIds: readonly string[], type?: string) {
    if (refIds.length === 0) return Promise.resolve([]);
    return this.deps.exceptionsRepository.openOf(tx, refType, refIds, type);
  }

  // ── panels ──

  async list(
    caller: Caller,
    q: {
      warehouseId?: string;
      status?: string;
      type?: string;
      severity?: string;
      tripId?: string;
      cursor?: string;
      limit: number;
    },
  ) {
    const rows = await this.deps.exceptionsRepository.list(
      {
        ...listWhere(caller, KEY, q.warehouseId),
        ...(q.status === undefined
          ? { status: { not: 'RESOLVED' } }
          : { status: q.status as Row['status'] }),
        ...(q.type === undefined ? {} : { type: q.type }),
        ...(q.severity === undefined ? {} : { severity: q.severity }),
        ...(q.tripId === undefined ? {} : { tripId: q.tripId }),
      },
      q.cursor,
      q.limit + 1,
    );
    const page = rows.slice(0, q.limit);
    return {
      items: page.map(view),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  async detail(caller: Caller, id: string) {
    const e = await this.deps.exceptionsRepository.find(id);
    if (e === null) throw new NotFoundError('Exception');
    if (
      e.warehouseId === null ? !caller.access.isGlobal(KEY) : !caller.access.can(KEY, e.warehouseId)
    )
      throw new NotFoundError('Exception');
    return view(e);
  }

  async acknowledge(caller: Caller, id: string, expectedVersion: number) {
    return this.decide(caller, id, expectedVersion, 'OPEN', {
      status: 'ACKNOWLEDGED',
      ackBy: caller.userId,
      ackAt: new Date(),
    });
  }

  async resolve(
    caller: Caller,
    id: string,
    input: { resolution: string; expectedVersion: number },
  ) {
    return this.decide(caller, id, input.expectedVersion, null, {
      status: 'RESOLVED',
      resolvedBy: caller.userId,
      resolvedAt: new Date(),
      resolution: input.resolution,
    });
  }

  private async decide(
    caller: Caller,
    id: string,
    expectedVersion: number,
    from: Row['status'] | null,
    data: Partial<
      Pick<Row, 'status' | 'ackBy' | 'ackAt' | 'resolvedBy' | 'resolvedAt' | 'resolution'>
    >,
  ) {
    return this.deps.runInTransaction(async (tx) => {
      const e = await this.deps.exceptionsRepository.find(id, tx);
      if (e === null) throw new NotFoundError('Exception');
      requireAt(caller, KEY, e.warehouseId, 'Exception');
      if (e.status === 'RESOLVED')
        throw conflict('ALREADY_RESOLVED', 'This exception is already resolved');
      if (from !== null && e.status !== from)
        throw conflict('INVALID_STATE', `The exception is ${e.status}`);
      if (!(await this.deps.exceptionsRepository.update(tx, id, expectedVersion, data)))
        throw versionConflict(e.version);
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: `exception.${String(data.status).toLowerCase()}`,
        targetType: 'exception',
        targetId: id,
        warehouseId: e.warehouseId,
        before: { status: e.status },
        after: { status: data.status },
        reason: typeof data.resolution === 'string' ? data.resolution : null,
      });
      return view({ ...e, ...data, version: e.version + 1 });
    });
  }
}
