import { isSuperAdmin } from '@farmx/common/auth';
import { AppError, ConflictError, ErrorCode, ForbiddenError, NotFoundError } from '@farmx/common/errors';
import { istDayStart } from '@farmx/common/stats';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import type { Paging } from '../../middleware/paging.js';
import type { Actor } from '../audit/index.js';
import type { TeamTaskRecord } from './team.repository.js';
import type {
  TeamTaskCount,
  TeamTaskFilter,
  TeamTaskInput,
  TeamTaskPriority,
  TeamTaskRow,
  TeamTaskStatus,
  TeamTaskType,
  TeamTaskUpdate,
} from './team.types.js';

const ACTIVE: TeamTaskStatus[] = ['OPEN', 'IN_PROGRESS', 'NEEDS_REVIEW'];
/** Deepest row a numbered page may reach across all sources. */
const MAX_ROWS = 500;
const SOON_MS = 2 * 3_600_000;
const FLOOR_KINDS = ['PUTAWAY', 'REPLENISH', 'BIN_TRANSFER'] as const;
const SUPERVISE = 'fulfilment.supervise';
/** D12 status moves; DONE is a review step by someone other than the assignee. */
const NEXT: Record<string, readonly string[]> = {
  OPEN: ['IN_PROGRESS'],
  IN_PROGRESS: ['NEEDS_REVIEW', 'OPEN'],
  NEEDS_REVIEW: ['IN_PROGRESS', 'DONE'],
};

const actorOf = (c: Caller): Actor => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
const unprocessable = (reason: string, message: string, details: Record<string, unknown> = {}) =>
  new AppError(ErrorCode.VALIDATION_ERROR, message, 422, { details: { reason, ...details } });
const byDue = (a: TeamTaskRow, b: TeamTaskRow) =>
  (a.dueAt?.getTime() ?? Infinity) - (b.dueAt?.getTime() ?? Infinity) ||
  a.createdAt.getTime() - b.createdAt.getTime() ||
  a.taskId.localeCompare(b.taskId);
const slaOf = (status: string, dueAt: Date | null, now: number) =>
  status === 'DONE' || status === 'CANCELLED'
    ? null
    : dueAt === null || dueAt.getTime() - now > SOON_MS
      ? 'ON_TRACK'
      : dueAt.getTime() < now
        ? 'OVERDUE'
        : 'DUE_SOON';

/**
 * D-78 N01 team summary, N02 one task list (pick & pack, put-away, replenishment, bin transfer,
 * counts, free-form) and D12 free-form team tasks. Each source owns its table; this class merges.
 */
export class TeamWorkService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'teamRepository'
      | 'fulfilmentRepository'
      | 'floorRepository'
      | 'countsRepository'
      | 'calendarService'
      | 'authClient'
      | 'warehousesService'
      | 'runInTransaction'
      | 'auditService'
      | 'stockService'
      | 'mediaClient'
    >,
  ) {}

  // ── N01 ──

  async summary(caller: Caller, warehouseId: string) {
    await this.deps.warehousesService.requireVisible(caller, warehouseId, 'warehouse.view');
    const now = Date.now();
    const f = { warehouseId, statuses: [...ACTIVE, 'DONE'] as TeamTaskStatus[], doneSince: istDayStart(now) };
    const soon = new Date(now + SOON_MS);
    const [members, profiles, shifts, ...counts] = await Promise.all([
      this.deps.authClient.scopeMembers(warehouseId),
      this.deps.teamRepository.profiles(warehouseId),
      this.deps.calendarService.shiftsNow(warehouseId),
      this.deps.fulfilmentRepository.teamTaskCounts(f, soon),
      this.deps.floorRepository.teamTaskCounts(f, soon),
      this.deps.countsRepository.teamTaskCounts(f, soon),
      this.deps.teamRepository.teamTaskCounts(f, soon),
    ]);
    const rows: TeamTaskCount[] = counts.flat();
    const sum = (pick: (r: TeamTaskCount) => boolean, v: (r: TeamTaskCount) => number = (r) => r.n) =>
      rows.filter(pick).reduce((a, r) => a + v(r), 0);
    const shiftOf = new Map(
      profiles.filter((p) => p.status === 'ACTIVE').map((p) => [p.userId, p.shiftId] as const),
    );
    const roles = new Map<string, { roleKey: string; roleName: string; count: number }>();
    for (const m of members) {
      const r = m.roles[0];
      if (r === undefined) continue;
      const x = roles.get(r.roleKey) ?? { roleKey: r.roleKey, roleName: r.roleName, count: 0 };
      x.count += 1;
      roles.set(r.roleKey, x);
    }
    const onShift = members.filter((m) => {
      const s = shiftOf.get(m.userId);
      return s !== null && s !== undefined && shifts.get(s)?.onNow === true;
    }).length;
    const area = (name: string, types: readonly TeamTaskType[]) => {
      const open = sum((r) => types.includes(r.type) && r.status !== 'DONE');
      const done = sum((r) => types.includes(r.type) && r.status === 'DONE');
      return { area: name, open, done, donePct: open + done === 0 ? null : Math.round((done / (open + done)) * 1000) / 10 };
    };
    return {
      asOf: new Date(now).toISOString(),
      team: { total: members.length, onShift, byRole: [...roles.values()].sort((a, b) => b.count - a.count) },
      tasks: {
        open: sum((r) => r.status === 'OPEN'),
        inProgress: sum((r) => r.status === 'IN_PROGRESS'),
        needsReview: sum((r) => r.status === 'NEEDS_REVIEW'),
        completedToday: sum((r) => r.status === 'DONE'),
        slaAtRisk: sum(() => true, (r) => r.atRisk),
        // Receiving and dispatch have no task records (they are documents / trips): not listed.
        byArea: [
          area('PUTAWAY', ['PUTAWAY']),
          area('REPLENISH', ['REPLENISH', 'BIN_TRANSFER']),
          area('PICK_PACK', ['PICK']),
          area('COUNT', ['COUNT']),
          area('GENERAL', ['GENERAL']),
        ],
      },
      shifts: [...shifts].map(([shiftId, s]) => ({
        shiftId,
        name: s.name,
        start: s.startsAt,
        end: s.endsAt,
        onNow: s.onNow,
        planned: [...shiftOf.values()].filter((x) => x === shiftId).length,
        // Attendance is not recorded yet (Future).
        present: null,
      })),
    };
  }

  // ── N02 ──

  async tasks(
    caller: Caller,
    q: {
      warehouseId: string;
      status?: TeamTaskStatus;
      type?: TeamTaskType;
      assigneeId?: string;
      priority?: TeamTaskPriority;
      q?: string;
    },
    p: Paging,
  ) {
    await this.deps.warehousesService.requireVisible(caller, q.warehouseId, SUPERVISE);
    const page = p.page ?? 1;
    const offset = (page - 1) * p.limit;
    if (offset + p.limit > MAX_ROWS)
      throw unprocessable('PAGE_TOO_DEEP', 'Narrow the filters to see older tasks', { maxRows: MAX_ROWS });
    const f: TeamTaskFilter = {
      warehouseId: q.warehouseId,
      statuses: q.status === undefined ? ACTIVE : [q.status],
      ...(q.assigneeId === undefined ? {} : { assigneeId: q.assigneeId }),
      ...(q.priority === undefined ? {} : { priority: q.priority }),
      ...(q.q === undefined ? {} : { q: q.q }),
    };
    const take = offset + p.limit;
    const want = (t: TeamTaskType) => q.type === undefined || q.type === t;
    const kinds = FLOOR_KINDS.filter(want);
    const lists = await Promise.all([
      want('PICK') ? this.deps.fulfilmentRepository.teamTasks(f, take) : [],
      kinds.length > 0 ? this.deps.floorRepository.teamTasks(f, kinds, take) : [],
      want('COUNT') ? this.deps.countsRepository.teamTasks(f, take) : [],
      want('GENERAL') ? this.deps.teamRepository.teamTasks(f, take) : [],
    ]);
    const total = lists.reduce((a, l) => a + (l[0]?.total ?? 0), 0);
    const items = lists.flat().sort(byDue).slice(offset, offset + p.limit);
    const people = await this.people(q.warehouseId, items.map((r) => r.assigneeId));
    const now = Date.now();
    return {
      items: items.map((r) => ({
        taskId: r.taskId,
        taskNo: r.taskNo,
        type: r.type,
        title: r.title,
        refNo: r.refNo,
        assignee: r.assigneeId === null ? null : (people.get(r.assigneeId) ?? { id: r.assigneeId, name: null, roleName: null }),
        priority: r.priority,
        status: r.status,
        dueAt: r.dueAt?.toISOString() ?? null,
        slaState: slaOf(r.status, r.dueAt, now),
        deepLink: r.deepLink,
        version: r.version,
      })),
      nextCursor: null,
      limit: p.limit,
      page,
      total,
    };
  }

  // ── D12 free-form task ──

  async create(caller: Caller, input: TeamTaskInput, key: string) {
    const prior = await this.deps.teamRepository.teamTaskByKey(key);
    if (prior !== null) return this.detail(caller, prior.id);
    await this.deps.warehousesService.requireVisible(caller, input.warehouseId, SUPERVISE);
    if (input.assigneeId !== undefined && input.assigneeId !== null)
      await this.requireMember(input.warehouseId, input.assigneeId);
    const documents = (input.documents ?? []).map((r, i) => {
      const file = this.deps.mediaClient.verify(r, caller.userId, `body.documents[${String(i)}]`);
      return { mediaKey: file.key, mime: file.mime, sizeBytes: file.size };
    });
    const id = await this.deps.runInTransaction(async (tx) => {
      const t = await this.deps.teamRepository.insertTeamTask(tx, {
        taskNo: await this.deps.stockService.nextDocNo(tx, 'TT'),
        warehouseId: input.warehouseId,
        title: input.title,
        description: input.description ?? null,
        items: (input.items ?? []).map((x) => ({ label: x.label, qty: x.qty ?? null, done: x.done ?? false })),
        documents,
        refNo: input.refNo ?? null,
        assigneeId: input.assigneeId ?? null,
        priority: input.priority ?? 'STANDARD',
        dueAt: input.dueAt === undefined || input.dueAt === null ? null : new Date(input.dueAt),
        createKey: key,
        createdBy: caller.userId,
      });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'team_task.created',
        targetType: 'team_task',
        targetId: t.id,
        after: { taskNo: t.taskNo, warehouseId: t.warehouseId, assigneeId: t.assigneeId, title: t.title },
      });
      return t.id;
    });
    return this.detail(caller, id);
  }

  async detail(caller: Caller, id: string) {
    const t = await this.visibleTask(caller, id);
    const docs = t.documents as { mediaKey: string; mime: string; sizeBytes: number }[];
    const [people, urls] = await Promise.all([
      this.people(t.warehouseId, [t.assigneeId, t.createdBy, t.completedBy]),
      docs.length === 0 ? Promise.resolve({} as Record<string, string>) : this.deps.mediaClient.signRead(docs.map((d) => d.mediaKey)),
    ]);
    const who = (u: string | null) => (u === null ? null : (people.get(u) ?? { id: u, name: null, roleName: null }));
    return {
      id: t.id,
      taskNo: t.taskNo,
      warehouseId: t.warehouseId,
      type: 'GENERAL' as const,
      title: t.title,
      description: t.description,
      items: t.items,
      documents: docs.map((d) => ({ mime: d.mime, sizeBytes: d.sizeBytes, url: urls[d.mediaKey] ?? null })),
      refNo: t.refNo,
      assignee: who(t.assigneeId),
      priority: t.priority,
      status: t.status,
      dueAt: t.dueAt?.toISOString() ?? null,
      slaState: slaOf(t.status, t.dueAt, Date.now()),
      createdBy: who(t.createdBy),
      createdAt: t.createdAt.toISOString(),
      startedAt: t.startedAt?.toISOString() ?? null,
      submittedAt: t.submittedAt?.toISOString() ?? null,
      completedAt: t.completedAt?.toISOString() ?? null,
      completedBy: who(t.completedBy),
      cancelledAt: t.cancelledAt?.toISOString() ?? null,
      cancelReason: t.cancelReason,
      version: t.version,
    };
  }

  /**
   * Supervisors change anything; the assignee may only move the status (start, submit for review)
   * and tick items. DONE = review by a supervisor who is not the assignee.
   */
  async update(caller: Caller, id: string, input: TeamTaskUpdate) {
    const t = await this.visibleTask(caller, id);
    const supervisor = caller.access.can(SUPERVISE, t.warehouseId);
    const { expectedVersion, status, note, ...fields } = input;
    if (!supervisor && Object.keys(fields).some((k) => k !== 'items'))
      throw new ForbiddenError('Only a supervisor can change the task details');
    if (t.status === 'DONE' || t.status === 'CANCELLED')
      throw new ConflictError(`${t.taskNo} is ${t.status}`, { details: { reason: 'TASK_CLOSED' } });
    if (status !== undefined && status !== t.status) {
      if (!(NEXT[t.status] ?? []).includes(status))
        throw new ConflictError(`${t.taskNo} cannot move from ${t.status} to ${status}`, {
          details: { reason: 'INVALID_TRANSITION', from: t.status, to: status },
        });
      if (status === 'DONE' && (!supervisor || (t.assigneeId === caller.userId && !isSuperAdmin(caller))))
        throw new ForbiddenError('A supervisor other than the assignee closes the task');
    }
    if (fields.assigneeId !== undefined && fields.assigneeId !== null)
      await this.requireMember(t.warehouseId, fields.assigneeId);
    const now = new Date();
    const moved = status !== undefined && status !== t.status;
    await this.deps.runInTransaction(async (tx) => {
      const ok = await this.deps.teamRepository.updateTeamTask(tx, t.id, expectedVersion, {
        ...(fields.title === undefined ? {} : { title: fields.title }),
        ...(fields.description === undefined ? {} : { description: fields.description }),
        ...(fields.items === undefined
          ? {}
          : { items: fields.items.map((x) => ({ label: x.label, qty: x.qty ?? null, done: x.done ?? false })) }),
        ...(fields.refNo === undefined ? {} : { refNo: fields.refNo }),
        ...(fields.assigneeId === undefined ? {} : { assigneeId: fields.assigneeId }),
        ...(fields.priority === undefined ? {} : { priority: fields.priority }),
        ...(fields.dueAt === undefined ? {} : { dueAt: fields.dueAt === null ? null : new Date(fields.dueAt) }),
        ...(moved ? { status } : {}),
        ...(moved && status === 'IN_PROGRESS' && t.startedAt === null ? { startedAt: now } : {}),
        ...(moved && status === 'NEEDS_REVIEW' ? { submittedAt: now } : {}),
        ...(moved && status === 'DONE' ? { completedAt: now, completedBy: caller.userId } : {}),
      });
      if (!ok)
        throw new ConflictError('Someone else changed this task; reload and try again', {
          details: { reason: 'VERSION_CONFLICT', currentVersion: t.version },
        });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: moved ? `team_task.${status.toLowerCase()}` : 'team_task.updated',
        targetType: 'team_task',
        targetId: t.id,
        before: { status: t.status, assigneeId: t.assigneeId },
        after: { ...fields, ...(moved ? { status } : {}) },
        reason: note ?? null,
      });
    });
    return this.detail(caller, t.id);
  }

  async cancel(caller: Caller, id: string, input: { reason: string; expectedVersion: number }) {
    const t = await this.visibleTask(caller, id);
    caller.access.require(SUPERVISE, t.warehouseId);
    if (t.status === 'DONE' || t.status === 'CANCELLED')
      throw new ConflictError(`${t.taskNo} is ${t.status}`, { details: { reason: 'TASK_CLOSED' } });
    await this.deps.runInTransaction(async (tx) => {
      const ok = await this.deps.teamRepository.updateTeamTask(tx, t.id, input.expectedVersion, {
        status: 'CANCELLED',
        cancelledAt: new Date(),
        cancelledBy: caller.userId,
        cancelReason: input.reason,
      });
      if (!ok)
        throw new ConflictError('Someone else changed this task; reload and try again', {
          details: { reason: 'VERSION_CONFLICT', currentVersion: t.version },
        });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'team_task.cancelled',
        targetType: 'team_task',
        targetId: t.id,
        before: { status: t.status },
        reason: input.reason,
      });
    });
    return this.detail(caller, t.id);
  }

  // ── helpers ──

  /** Not visible → 404 (existence is not revealed). The assignee sees their own task. */
  private async visibleTask(caller: Caller, id: string): Promise<TeamTaskRecord> {
    const t = await this.deps.teamRepository.teamTask(id);
    if (
      t === null ||
      !(caller.access.can(SUPERVISE, t.warehouseId) ||
        (t.assigneeId === caller.userId && caller.access.can('warehouse.view', t.warehouseId)))
    )
      throw new NotFoundError('Team task');
    return t;
  }

  private async requireMember(warehouseId: string, userId: string) {
    const members = await this.deps.authClient.scopeMembers(warehouseId);
    if (!members.some((m) => m.userId === userId))
      throw unprocessable('NOT_A_MEMBER', 'The assignee is not on this warehouse team', { userId });
  }

  private async people(warehouseId: string, ids: readonly (string | null)[]) {
    const want = [...new Set(ids.filter((x): x is string => x !== null))];
    if (want.length === 0) return new Map<string, { id: string; name: string | null; roleName: string | null }>();
    const [contacts, members] = await Promise.all([
      this.deps.authClient.contacts(want).catch(() => new Map<string, { fullName: string | null }>()),
      this.deps.authClient.scopeMembers(warehouseId).catch(() => []),
    ]);
    const role = new Map(members.map((m) => [m.userId, m.roles[0]?.roleName ?? null] as const));
    return new Map(
      want.map((u) => [u, { id: u, name: contacts.get(u)?.fullName ?? null, roleName: role.get(u) ?? null }] as const),
    );
  }
}
