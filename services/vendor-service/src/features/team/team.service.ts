import { randomUUID } from 'node:crypto';

import type { Cradle } from '@fastify/awilix';

import { UpstreamRefusal } from '../../adapters/internal-http.js';
import type { VendorCaller } from '../../middleware/guards.js';
import { type ActorRef, conflict } from '../../shared/helpers.js';

/** Portal role ↔ auth's fixed vendor role keys (CRD §20.2). */
export const ROLE_KEYS = { admin: 'vendor_admin', marketing: 'vendor_marketing', viewer: 'vendor_viewer', field: 'vendor_field_exec' } as const;
export type PortalRole = keyof typeof ROLE_KEYS;
const roleOf = (key: string): PortalRole => (Object.entries(ROLE_KEYS).find(([, k]) => k === key)?.[0] ?? 'viewer') as PortalRole;

/**
 * Role matrix (#116): portal module → permission to read it and to change things in it. Access is
 * derived from the permissions auth seeds for each fixed role, so the matrix never drifts from them.
 */
export const MODULES: readonly { key: string; label: string; read: string; write: string }[] = [
  { key: 'home', label: 'Home & dashboard', read: 'vendor_portal.view', write: 'vendor_portal.manage' },
  { key: 'agreements', label: 'Agreements', read: 'vendor_portal.agreements', write: 'vendor_portal.agreements' },
  { key: 'catalogue', label: 'Product info & catalogue', read: 'vendor_portal.view', write: 'vendor_portal.manage' },
  { key: 'purchasing', label: 'Quotations & purchase orders', read: 'vendor_portal.view', write: 'vendor_portal.procurement' },
  { key: 'stock', label: 'Consignments, stock & expiry', read: 'vendor_portal.view', write: 'vendor_portal.manage' },
  { key: 'settlements', label: 'Settlements', read: 'vendor_finance.view', write: 'vendor_finance.manage' },
  { key: 'liquidation', label: 'Liquidation', read: 'vendor_portal.view', write: 'vendor_portal.liquidation' },
  { key: 'reports', label: 'Demand & reports', read: 'vendor_portal.view', write: 'vendor_portal.reports' },
  { key: 'licences', label: 'Scorecard & licences', read: 'vendor_portal.view', write: 'vendor_portal.licences' },
  { key: 'team', label: 'Team & roles', read: 'vendor_portal.team_manage', write: 'vendor_portal.team_manage' },
  { key: 'ads', label: 'Ads', read: 'vendor_ads.view', write: 'vendor_ads.manage' },
  { key: 'leads', label: 'Leads & reps', read: 'vendor_leads.view', write: 'vendor_leads.manage' },
  { key: 'field', label: 'Field app', read: 'vendor_leads.field', write: 'vendor_leads.field' },
];

export type Access = 'FULL' | 'READ' | 'NONE';

export const accessMatrix = (roles: readonly { key: string; permissions: readonly string[] }[]) => ({
  modules: MODULES.map((m) => ({ key: m.key, label: m.label })),
  access: Object.fromEntries(
    (Object.keys(ROLE_KEYS) as PortalRole[]).map((role) => {
      const perms = new Set(roles.find((r) => r.key === ROLE_KEYS[role])?.permissions ?? []);
      return [role, Object.fromEntries(MODULES.map((m) => [m.key, perms.has(m.write) ? 'FULL' : perms.has(m.read) ? 'READ' : 'NONE'] as const))];
    }),
  ) as Record<PortalRole, Record<string, Access>>,
});

interface AuthMember {
  userId: string;
  name: string;
  email: string | null;
  mobileMasked: string | null;
  roleKey: string;
  mfa: 'ON' | 'OFF';
  status: 'ACTIVE' | 'INVITED' | 'DEACTIVATED';
  lastSeenAt: string | null;
}

const REASON = 'Changed by the Vendor Admin in the vendor portal';
const vendorActor = (vc: VendorCaller): ActorRef => ({ userId: vc.userId, ip: vc.ip, requestId: vc.requestId });
const ROLES_TTL_MS = 10 * 60_000;

/**
 * D-79 P4 team (#112–116). Auth owns users and grants; this service only scopes every call to the
 * caller's own vendor and records an audit row. Auth enforces the Last Vendor Admin rule and ends the
 * user's sessions on any change. Never your own account (auth answers 403).
 */
export class TeamService {
  private roles: { at: number; rows: { key: string; permissions: string[] }[] } | null = null;

  constructor(private readonly deps: Pick<Cradle, 'upstreams' | 'runInTransaction' | 'auditService'>) {}

  private async auth<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      if (err instanceof UpstreamRefusal) throw err.toAppError();
      throw err;
    }
  }

  private audit(vc: VendorCaller, action: string, targetId: string, after: object) {
    return this.deps.runInTransaction((tx) => this.deps.auditService.record(tx, vendorActor(vc), { action, targetType: 'team', targetId, after: { vendorId: vc.vendorId, ...after } }));
  }

  private readonly names = new Map<string, { at: number; byId: Map<string, string> }>();

  /** userId → name of this vendor's portal users (first 100), cached 60 s; empty when auth does not answer. */
  async nameMap(vendorId: string): Promise<Map<string, string>> {
    const hit = this.names.get(vendorId);
    if (hit !== undefined && Date.now() - hit.at < 60_000) return hit.byId;
    try {
      const page = await this.deps.upstreams.page<AuthMember>('auth', `/internal/access/vendor-team/${vendorId}?limit=100`);
      const byId = new Map(page.items.map((m) => [m.userId, m.name]));
      if (this.names.size > 2_000) this.names.clear();
      this.names.set(vendorId, { at: Date.now(), byId });
      return byId;
    } catch {
      return new Map();
    }
  }

  /** D-79 P10 report recipients: emails + ids of this vendor's portal users (first 100, not deactivated). */
  async members(vendorId: string): Promise<{ userId: string; email: string }[]> {
    const page = await this.auth(() => this.deps.upstreams.page<AuthMember>('auth', `/internal/access/vendor-team/${vendorId}?limit=100`));
    return page.items.flatMap((m) => (m.email === null || m.status === 'DEACTIVATED' ? [] : [{ userId: m.userId, email: m.email.toLowerCase() }]));
  }

  async list(vc: VendorCaller, q: { role?: PortalRole; status?: string; q?: string; cursor?: string; limit: number }) {
    const qs = new URLSearchParams({ limit: String(q.limit) });
    if (q.role !== undefined) qs.set('roleKey', ROLE_KEYS[q.role]);
    if (q.status !== undefined) qs.set('status', q.status);
    if (q.q !== undefined && q.q !== '') qs.set('q', q.q);
    if (q.cursor !== undefined) qs.set('cursor', q.cursor);
    const page = await this.auth(() => this.deps.upstreams.page<AuthMember>('auth', `/internal/access/vendor-team/${vc.vendorId}?${qs.toString()}`));
    return {
      items: page.items.map((m) => ({ userId: m.userId, name: m.name, email: m.email, mobileMasked: m.mobileMasked, role: roleOf(m.roleKey), mfa: m.mfa, status: m.status, lastSeenAt: m.lastSeenAt })),
      nextCursor: page.nextCursor,
      limit: q.limit,
    };
  }

  /** #113: one of the four fixed roles. An email already in this team → 409 ALREADY_MEMBER. */
  async invite(vc: VendorCaller, body: { name: string; email: string; mobile: string; role: PortalRole }) {
    const email = body.email.trim().toLowerCase();
    const found = await this.auth(() => this.deps.upstreams.page<AuthMember>('auth', `/internal/access/vendor-team/${vc.vendorId}?limit=100&q=${encodeURIComponent(email)}`));
    if (found.items.some((m) => m.email?.toLowerCase() === email)) throw conflict('ALREADY_MEMBER', 'This person is already in your team');
    const digits = body.mobile.replace(/\D/g, '').slice(-10);
    const out = await this.auth(() =>
      this.deps.upstreams.call<{ userId: string; created: boolean; invitationSent: boolean }>('auth', 'PUT', `/internal/access/vendor-invites/team:${vc.vendorId}:${randomUUID()}`, {
        vendorId: vc.vendorId,
        email,
        fullName: body.name.trim(),
        phone: `+91${digits}`,
        roleKey: ROLE_KEYS[body.role],
        actorUserId: vc.userId,
        reason: 'Invited by the Vendor Admin in the vendor portal',
        requestId: vc.requestId.slice(0, 64),
      }),
    );
    await this.audit(vc, 'team.invited', out.userId, { role: body.role });
    return { userId: out.userId, invitationSent: out.invitationSent };
  }

  /** #114: role and / or ACTIVE ↔ DEACTIVATED (at this vendor only). */
  async update(vc: VendorCaller, userId: string, body: { role?: PortalRole; status?: 'ACTIVE' | 'DEACTIVATED' }) {
    const out = await this.auth(() =>
      this.deps.upstreams.call<{ changed: boolean }>('auth', 'POST', `/internal/access/vendor-team/${vc.vendorId}/users/${userId}`, {
        ...(body.role === undefined ? {} : { roleKey: ROLE_KEYS[body.role] }),
        ...(body.status === undefined ? {} : { status: body.status }),
        actorUserId: vc.userId,
        reason: REASON,
      }),
    );
    if (out.changed) await this.audit(vc, 'team.updated', userId, body);
    return out;
  }

  /** #115: every grant at this vendor revoked, sessions ended. Report schedules of the user stop with P10 reports. */
  async remove(vc: VendorCaller, userId: string) {
    const out = await this.auth(() =>
      this.deps.upstreams.call<{ removed: boolean }>('auth', 'POST', `/internal/access/vendor-team/${vc.vendorId}/users/${userId}/remove`, { actorUserId: vc.userId, reason: REASON }),
    );
    if (out.removed) await this.audit(vc, 'team.removed', userId, {});
    return out;
  }

  /** #116 (read-only), from auth's seeded role permissions (cached 10 min). */
  async matrix() {
    if (this.roles === null || Date.now() - this.roles.at > ROLES_TTL_MS)
      this.roles = { at: Date.now(), rows: await this.auth(() => this.deps.upstreams.call<{ key: string; permissions: string[] }[]>('auth', 'GET', '/internal/access/vendor-roles')) };
    return accessMatrix(this.roles.rows);
  }
}
