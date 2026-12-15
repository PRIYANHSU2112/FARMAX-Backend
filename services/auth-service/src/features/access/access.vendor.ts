import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '@farmx/common/errors';
import { isUniqueViolation } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { AuditActor } from '../audit/index.js';

type Deps = Pick<
  Cradle,
  | 'usersService'
  | 'accessService'
  | 'accessRepository'
  | 'authService'
  | 'sessionsService'
  | 'auditService'
  | 'runInTransaction'
  | 'usersRepository'
  | 'authRepository'
>;

export interface VendorInviteInput {
  vendorId: string;
  email: string;
  fullName: string;
  phone?: string;
  roleKey: string;
  actorUserId: string;
  reason: string;
  requestId?: string;
}

export type TeamStatus = 'ACTIVE' | 'INVITED' | 'DEACTIVATED';

export interface TeamMember {
  userId: string;
  name: string;
  email: string | null;
  mobileMasked: string | null;
  roleKey: string;
  mfa: 'ON' | 'OFF';
  status: TeamStatus;
  lastSeenAt: string | null;
}

/** Shown role when a user holds several at one vendor (strongest first). */
const ROLE_ORDER = ['vendor_admin', 'vendor_marketing', 'vendor_field_exec', 'vendor_viewer'];

const maskPhone = (phone: string) => phone.replace(/^(.{3}).*(.{4})$/, '$1******$2');

const isUniqueRace = (error: unknown): boolean =>
  isUniqueViolation(error) || (error instanceof Error && isUniqueViolation(error.cause));

const actorOf = (userId: string, requestId?: string): AuditActor => ({
  userId,
  ip: null,
  userAgent: null,
  requestId: requestId ?? null,
});

/**
 * D-79 vendor portal access, called by vendor-service sagas over `/internal/access/*`:
 *  - invite: idempotent on its key (`app:<id>:<run>`, `vendor:<id>:<n>`). The invitation email goes
 *    out only when the key is first stored; a re-run of the same key sends nothing.
 *  - revoke: saga roll back. Removes that invite's grant (the Last Vendor Admin rule does not apply:
 *    the whole vendor is being rolled back).
 *  - move: advertiser link. Moves every VENDOR grant from the advertiser id to the vendor id;
 *    a grant that already exists at the target is revoked instead (no duplicates). Idempotent.
 * All three take the role-change lock, so they serialise with the Last Vendor Admin checks.
 */
export class VendorAccessService {
  constructor(private readonly deps: Deps) {}

  async invite(
    key: string,
    input: VendorInviteInput,
    retried = false,
  ): Promise<{ userId: string; created: boolean; replayed: boolean; invitationSent: boolean }> {
    const { accessService, accessRepository, usersService, auditService, runInTransaction } =
      this.deps;
    const email = input.email.trim().toLowerCase();
    const [role] = await accessRepository.findActiveRolesByKeys([input.roleKey]);
    if (role?.audience !== 'VENDOR')
      throw new BadRequestError('This role cannot be granted to a vendor user');
    const existing = await usersService.findLoginUser(email);
    if (existing !== null && (existing.userType !== 'VENDOR' || existing.deletedAt !== null))
      throw new ConflictError('This email belongs to another account', {
        details: { reason: 'EMAIL_IN_USE' },
      });

    let out: {
      userId: string;
      status: string;
      email: string | null;
      fullName: string;
      fresh: boolean;
      granted: boolean;
    };
    try {
      out = await runInTransaction(async (tx) => {
        await accessService.lockRoleChanges(tx);
        const prior = await accessRepository.findVendorInvite(key, tx);
        if (prior !== null) {
          if (prior.vendorId !== input.vendorId)
            throw new ConflictError('This invite key belongs to another vendor');
          return {
            userId: prior.userId,
            status: 'EXISTING',
            email: prior.email,
            fullName: '',
            fresh: false,
            granted: false,
          };
        }
        const user =
          existing ??
          (await usersService.createInvitedStaff(
            {
              email,
              fullName: input.fullName.trim(),
              createdByUserId: input.actorUserId,
              vendor: true,
              phone: input.phone ?? null,
            },
            tx,
          ));
        const { added } = await accessService.grantVendorRole(
          {
            userId: user.id,
            roleId: role.id,
            vendorId: input.vendorId,
            actorUserId: input.actorUserId,
            reason: input.reason,
          },
          tx,
        );
        await accessRepository.createVendorInvite(
          {
            key,
            vendorId: input.vendorId,
            userId: user.id,
            email,
            roleId: role.id,
            createdBy: input.actorUserId,
          },
          tx,
        );
        await auditService.record(
          {
            actor: actorOf(input.actorUserId, input.requestId),
            action: existing === null ? 'user.invited' : 'user_role.changed',
            targetType: 'user',
            targetId: user.id,
            subjectUserId: user.id,
            after: { role: role.key, scopeType: 'VENDOR', scopeId: input.vendorId },
            reason: input.reason,
            metadata: { source: 'vendor_invite', key, newAccount: existing === null },
          },
          tx,
        );
        return {
          userId: user.id,
          status: user.status,
          email: user.email,
          fullName: user.fullName,
          fresh: true,
          granted: added,
        };
      });
    } catch (error) {
      if (!retried && isUniqueRace(error)) return this.invite(key, input, true);
      throw error;
    }
    if (out.granted) await accessService.invalidateUser(out.userId);
    const invitationSent =
      out.fresh && out.status === 'PENDING_VERIFICATION'
        ? await this.deps.authService.sendStaffInvitation(
            { id: out.userId, email: out.email, fullName: out.fullName },
            'Vendor',
          )
        : false;
    return {
      userId: out.userId,
      created: out.fresh && existing === null,
      replayed: !out.fresh,
      invitationSent,
    };
  }

  async revoke(key: string, actorUserId: string, reason: string) {
    const { accessService, accessRepository, sessionsService, auditService, runInTransaction } =
      this.deps;
    const result = await runInTransaction(async (tx) => {
      await accessService.lockRoleChanges(tx);
      const invite = await accessRepository.findVendorInvite(key, tx);
      if (invite?.revokedAt !== null) return null;
      const now = new Date();
      const ids = (await accessRepository.vendorAssignments(invite.vendorId, now, tx))
        .filter((a) => a.userId === invite.userId && a.roleId === invite.roleId)
        .map((a) => a.id);
      await accessRepository.revokeAssignments(ids, actorUserId, reason, now, tx);
      await accessRepository.markVendorInviteRevoked(key, now, tx);
      const sessions = await sessionsService.revokeAllForUser(invite.userId, 'ROLE_CHANGED', tx);
      await auditService.record(
        {
          actor: actorOf(actorUserId),
          action: 'user_role.changed',
          targetType: 'user',
          targetId: invite.userId,
          subjectUserId: invite.userId,
          before: { scopeType: 'VENDOR', scopeId: invite.vendorId },
          reason,
          metadata: { source: 'vendor_invite_revoked', key, revoked: ids.length },
        },
        tx,
      );
      return { userId: invite.userId, sessions };
    });
    if (result === null) return { revoked: false };
    await accessService.invalidateUser(result.userId);
    await sessionsService.publishRevocations(result.sessions);
    return { revoked: true };
  }

  async moveGrants(input: {
    key: string;
    fromScopeId: string;
    toScopeId: string;
    actorUserId: string;
    reason: string;
    /** Roll back: only these assignment ids (the ones the forward move returned). */
    ids?: string[];
  }): Promise<{ moved: number; merged: number; movedIds: string[] }> {
    const { accessService, accessRepository, auditService, runInTransaction } = this.deps;
    if (input.fromScopeId === input.toScopeId) return { moved: 0, merged: 0, movedIds: [] };
    const out = await runInTransaction(async (tx) => {
      await accessService.lockRoleChanges(tx);
      const now = new Date();
      const only = input.ids === undefined ? null : new Set(input.ids);
      const from = (await accessRepository.vendorAssignments(input.fromScopeId, now, tx)).filter(
        (a) => only === null || only.has(a.id),
      );
      if (from.length === 0)
        return { moved: [] as string[], merged: [] as string[], users: [] as string[] };
      const at = new Set(
        (await accessRepository.vendorAssignments(input.toScopeId, now, tx)).map(
          (a) => `${a.userId}:${a.roleId}`,
        ),
      );
      const merged = from.filter((a) => at.has(`${a.userId}:${a.roleId}`)).map((a) => a.id);
      const moved = from.filter((a) => !at.has(`${a.userId}:${a.roleId}`)).map((a) => a.id);
      await accessRepository.revokeAssignments(
        merged,
        input.actorUserId,
        `${input.reason} (duplicate after move)`,
        now,
        tx,
      );
      await accessRepository.moveAssignments(moved, input.toScopeId, tx);
      const users = [...new Set(from.map((a) => a.userId))];
      for (const userId of users)
        await auditService.record(
          {
            actor: actorOf(input.actorUserId),
            action: 'user_role.changed',
            targetType: 'user',
            targetId: userId,
            subjectUserId: userId,
            before: { scopeType: 'VENDOR', scopeId: input.fromScopeId },
            after: { scopeType: 'VENDOR', scopeId: input.toScopeId },
            reason: input.reason,
            metadata: { source: 'vendor_grants_moved', key: input.key },
          },
          tx,
        );
      return { moved, merged, users };
    });
    for (const userId of out.users) await accessService.invalidateUser(userId);
    return { moved: out.moved.length, merged: out.merged.length, movedIds: out.moved };
  }
  // ── D-79 P4 vendor team (#112–115), called by vendor-service for a Vendor Admin ──

  /** Team of one vendor: every user with a non-revoked grant there (deactivated = grant paused). */
  async team(
    vendorId: string,
    q: { roleKey?: string; status?: TeamStatus; q?: string; cursor?: string; limit: number },
  ): Promise<{ items: TeamMember[]; nextCursor: string | null }> {
    const { accessRepository, usersRepository, authRepository, runInTransaction } = this.deps;
    const rows = await runInTransaction((tx) => accessRepository.vendorTeamRows(vendorId, tx));
    const now = Date.now();
    const byUser = new Map<string, { live: string[]; paused: string[] }>();
    for (const r of rows) {
      const m = byUser.get(r.userId) ?? { live: [], paused: [] };
      (r.expiresAt !== null && r.expiresAt.getTime() <= now ? m.paused : m.live).push(r.role.key);
      byUser.set(r.userId, m);
    }
    const ids = [...byUser.keys()];
    const [users, mfa] = await Promise.all([
      usersRepository.teamFacts(ids),
      authRepository.withVerifiedFactor(ids),
    ]);
    const text = q.q?.trim().toLowerCase() ?? '';
    const all = users
      .map((u): TeamMember => {
        const m = byUser.get(u.id) ?? { live: [], paused: [] };
        const keys = m.live.length > 0 ? m.live : m.paused;
        return {
          userId: u.id,
          name: u.fullName,
          email: u.email,
          mobileMasked: u.phone === null ? null : maskPhone(u.phone),
          roleKey: ROLE_ORDER.find((k) => keys.includes(k)) ?? keys[0] ?? 'vendor_viewer',
          mfa: mfa.has(u.id) ? 'ON' : 'OFF',
          status:
            u.status === 'PENDING_VERIFICATION'
              ? 'INVITED'
              : u.status !== 'ACTIVE' || m.live.length === 0
                ? 'DEACTIVATED'
                : 'ACTIVE',
          lastSeenAt: u.lastLoginAt?.toISOString() ?? null,
        };
      })
      .filter(
        (m) =>
          (q.roleKey === undefined || m.roleKey === q.roleKey) &&
          (q.status === undefined || m.status === q.status) &&
          (text === '' ||
            m.name.toLowerCase().includes(text) ||
            (m.email ?? '').toLowerCase().includes(text)),
      )
      .sort((a, b) => a.name.localeCompare(b.name) || a.userId.localeCompare(b.userId));
    const start = q.cursor === undefined ? 0 : all.findIndex((m) => m.userId === q.cursor) + 1;
    const items = all.slice(start, start + q.limit);
    return {
      items,
      nextCursor: start + q.limit < all.length ? (items.at(-1)?.userId ?? null) : null,
    };
  }

  /**
   * Role change and / or activate / deactivate at one vendor. Never your own access; the Last
   * Vendor Admin rule holds (409 LAST_VENDOR_ADMIN); the user's sessions end so tokens reload.
   */
  async updateMember(
    vendorId: string,
    userId: string,
    input: { roleKey?: string; status?: 'ACTIVE' | 'DEACTIVATED'; actorUserId: string; reason: string },
  ): Promise<{ changed: boolean }> {
    if (userId === input.actorUserId) throw new ForbiddenError('You cannot change your own access');
    const { accessService, accessRepository, usersService, sessionsService, auditService, runInTransaction } =
      this.deps;
    const role =
      input.roleKey === undefined
        ? null
        : (await accessRepository.findActiveRolesByKeys([input.roleKey]))[0];
    if (role !== null && role?.audience !== 'VENDOR')
      throw new BadRequestError('This role cannot be granted to a vendor user');
    const out = await runInTransaction(async (tx) => {
      await accessService.lockRoleChanges(tx);
      const rows = await accessRepository.vendorTeamRows(vendorId, tx, userId);
      if (rows.length === 0) throw new NotFoundError('Team member');
      const now = new Date();
      const paused = rows.every((r) => r.expiresAt !== null && r.expiresAt <= now);
      const before = { roles: rows.map((r) => r.role.key), status: paused ? 'DEACTIVATED' : 'ACTIVE' };
      const adminBefore = await accessService.vendorAdminsOf(userId, tx);
      let changed = false;
      if (role !== null && !(rows.length === 1 && rows[0]?.roleId === role.id)) {
        await accessRepository.revokeAssignments(
          rows.map((r) => r.id),
          input.actorUserId,
          input.reason,
          now,
          tx,
        );
        const created = await accessRepository.createAssignment(
          {
            userId,
            roleId: role.id,
            scopeType: 'VENDOR',
            scopeId: vendorId,
            assignedByUserId: input.actorUserId,
            reason: input.reason,
          },
          tx,
        );
        if (paused) await accessRepository.setAssignmentsExpiry([created.id], now, tx);
        changed = true;
      }
      const target = input.status ?? before.status;
      if (target !== before.status) {
        const live = await accessRepository.vendorTeamRows(vendorId, tx, userId);
        await accessRepository.setAssignmentsExpiry(
          live.map((r) => r.id),
          target === 'DEACTIVATED' ? now : null,
          tx,
        );
        changed = true;
      }
      if (!changed) return null;
      const still = new Set((await accessService.vendorAdminsOf(userId, tx)).vendorIds);
      await usersService.assertVendorAdminsRemain(adminBefore, (v) => !still.has(v), tx);
      const sessions = await sessionsService.revokeAllForUser(userId, 'ROLE_CHANGED', tx);
      await auditService.record(
        {
          actor: actorOf(input.actorUserId),
          action: 'user_role.changed',
          targetType: 'user',
          targetId: userId,
          subjectUserId: userId,
          before: { ...before, scopeType: 'VENDOR', scopeId: vendorId },
          after: { role: role?.key ?? null, status: target, scopeType: 'VENDOR', scopeId: vendorId },
          reason: input.reason,
          metadata: { source: 'vendor_team' },
        },
        tx,
      );
      return sessions;
    });
    if (out === null) return { changed: false };
    await accessService.invalidateUser(userId);
    await sessionsService.publishRevocations(out);
    return { changed: true };
  }

  /** Remove from the vendor: every grant there is revoked and the user's sessions end. */
  async removeMember(
    vendorId: string,
    userId: string,
    actorUserId: string,
    reason: string,
  ): Promise<{ removed: boolean }> {
    if (userId === actorUserId) throw new ForbiddenError('You cannot remove yourself');
    const { accessService, accessRepository, usersService, sessionsService, auditService, runInTransaction } =
      this.deps;
    const out = await runInTransaction(async (tx) => {
      await accessService.lockRoleChanges(tx);
      const rows = await accessRepository.vendorTeamRows(vendorId, tx, userId);
      if (rows.length === 0) return null;
      const adminBefore = await accessService.vendorAdminsOf(userId, tx);
      await accessRepository.revokeAssignments(
        rows.map((r) => r.id),
        actorUserId,
        reason,
        new Date(),
        tx,
      );
      const still = new Set((await accessService.vendorAdminsOf(userId, tx)).vendorIds);
      await usersService.assertVendorAdminsRemain(adminBefore, (v) => !still.has(v), tx);
      const sessions = await sessionsService.revokeAllForUser(userId, 'ROLE_CHANGED', tx);
      await auditService.record(
        {
          actor: actorOf(actorUserId),
          action: 'user_role.changed',
          targetType: 'user',
          targetId: userId,
          subjectUserId: userId,
          before: { roles: rows.map((r) => r.role.key), scopeType: 'VENDOR', scopeId: vendorId },
          after: null,
          reason,
          metadata: { source: 'vendor_team_removed' },
        },
        tx,
      );
      return sessions;
    });
    if (out === null) return { removed: false };
    await accessService.invalidateUser(userId);
    await sessionsService.publishRevocations(out);
    return { removed: true };
  }
}
