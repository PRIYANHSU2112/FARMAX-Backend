import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '@farmx/common/errors';
import type { AuthUser } from '@farmx/common/types';
import type { Cradle } from '@fastify/awilix';

import { emitAuthEvent } from '../../adapters/events.js';
import type { AuditActor, JsonObject } from '../audit/index.js';
import type { UpdateUserData } from './users.repository.js';
import type {
  ActivityQuery,
  Addresses,
  PreferencesInput,
  PreferencesView,
  UpdateMeInput,
  UserRecord,
} from './users.types.js';

const DAY = 86_400_000;
/** N26 type → auth event types; PROFILE / PREFERENCES rows come from the admin audit log. */
const EVENT_TYPES: Record<string, readonly string[]> = {
  LOGIN_OK: ['LOGIN_SUCCESS'],
  LOGIN_FAILED: ['LOGIN_FAILED'],
  PASSWORD_CHANGED: ['PASSWORD_CHANGED', 'PASSWORD_RESET'],
  MFA_ENABLED: ['MFA_ENROLLED'],
  MFA_DISABLED: ['MFA_REMOVED'],
  SESSION_REVOKED: ['SESSION_REVOKED', 'LOGOUT_ALL'],
};
const AUDIT_TYPES: Record<string, string> = {
  'user.profile_updated': 'PROFILE_UPDATED',
  'user.preferences_updated': 'PREFERENCES_UPDATED',
};
const typeOfEvent = (t: string): string =>
  Object.entries(EVENT_TYPES).find(([, v]) => v.includes(t))?.[0] ?? t;
const deviceOf = (ua: string | null): string | null =>
  ua === null ? null : (/(Android|iPhone|iPad|Windows|Mac OS X|Linux)/.exec(ua)?.[1]?.replace('Mac OS X', 'Mac') ?? null);
const browserOf = (ua: string | null): string | null =>
  ua === null
    ? null
    : ua.includes('Edg/')
      ? 'Edge'
      : ua.includes('Chrome/')
        ? 'Chrome'
        : ua.includes('Firefox/')
          ? 'Firefox'
          : ua.includes('Safari/')
            ? 'Safari'
            : null;
const maskIp = (ip: string | null): string | null =>
  ip === null
    ? null
    : ip.includes(':')
      ? `${ip.split(':').slice(0, 3).join(':')}:…`
      : ip.replace(/\.\d+$/, '.xxx');
const csvCell = (v: string | null): string => {
  const s = v ?? '';
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};

type Deps = Pick<
  Cradle,
  | 'usersRepository'
  | 'usersService'
  | 'otpService'
  | 'smsSender'
  | 'auditService'
  | 'runInTransaction'
  | 'authRepository'
  | 'auditRepository'
>;

type ChangedField = 'fullName' | 'phone' | 'email' | 'avatarUrl';

const INVALID_CODE = 'Invalid or expired code';
const mask = (phone: string) => phone.replace(/^(.{3}).*(.{4})$/, '$1******$2');

/**
 * Self-service profile for CUSTOMER accounts (Contact screen + profile photo). Staff, vendor and
 * logistics identities are managed by an administrator. Every change is audited and emits
 * `user.profile_updated.v1` (outbox) so farm-service keeps its owner snapshot in sync.
 *
 * Phone change: the code goes to the NEW number (proves the user holds it) and is bound to this
 * user (OTP destination = userId + phone), so nobody else can redeem it.
 */
export class ProfileService {
  constructor(private readonly deps: Deps) {}

  async updateMe(caller: AuthUser, input: UpdateMeInput, actor: AuditActor) {
    const { dateOfBirth, gender, addresses, ...contact } = input;
    const personal = {
      ...(dateOfBirth === undefined ? {} : { dateOfBirth }),
      ...(gender === undefined ? {} : { gender }),
      ...(addresses === undefined ? {} : { addresses }),
    };
    if (Object.keys(personal).length > 0) await this.updatePersonal(caller, personal, actor);
    if (Object.keys(contact).length === 0) return this.deps.usersService.getMe(caller.id);
    input = contact;
    const current = await this.requireCustomer(caller);
    const email = input.email?.trim().toLowerCase();
    const desired: Partial<Record<'fullName' | 'email' | 'avatarUrl', string | null>> = {
      ...(input.fullName === undefined ? {} : { fullName: input.fullName }),
      ...(email === undefined ? {} : { email }),
      ...(input.avatarUrl === undefined ? {} : { avatarUrl: input.avatarUrl }),
    };
    const data: UpdateUserData = {};
    const before: JsonObject = {};
    const after: JsonObject = {};
    const changed: ChangedField[] = [];
    for (const [field, next] of Object.entries(desired) as [ChangedField, string | null][]) {
      if (next === current[field as keyof UserRecord]) continue;
      before[field] = current[field as keyof UserRecord] as string | null;
      after[field] = next;
      changed.push(field);
      Object.assign(data, { [field]: next });
    }
    if (changed.length === 0) return this.deps.usersService.getMe(caller.id);
    if (data.email !== undefined) {
      // Same 409 the unique index would give, with a clear message (and no race: the index wins).
      const owner = await this.deps.usersRepository.findLoginUser({ email: email ?? '' });
      if (owner !== null && owner.id !== caller.id)
        throw new ConflictError('This email is already used by another account', {
          details: { reason: 'EMAIL_TAKEN' },
        });
      data.emailVerifiedAt = null;
    }
    await this.save(current, data, { before, after, changed }, actor);
    return this.deps.usersService.getMe(caller.id);
  }

  /** "Update" next to the mobile number: OTP to the NEW number. */
  async sendPhoneOtp(caller: AuthUser, phone: string) {
    const current = await this.requireCustomer(caller);
    if (current.phone === phone)
      throw new ValidationError([{ path: 'phone', message: 'This is already your number' }]);
    await this.assertPhoneFree(caller.id, phone);
    const sent = await this.deps.otpService.issue('phone_change', `${caller.id}|${phone}`, (code) =>
      this.deps.smsSender.send(
        phone,
        `${code} is your FarmX code to make this your login number. Valid for 5 minutes. Do not share it.`,
      ),
    );
    return { sent: true, destination: mask(phone), ...sent };
  }

  /** "Verify": the new number becomes the verified login phone. */
  async verifyPhone(caller: AuthUser, phone: string, otp: string, actor: AuditActor) {
    const current = await this.requireCustomer(caller);
    const outcome = await this.deps.otpService.verify('phone_change', `${caller.id}|${phone}`, otp);
    if (outcome !== 'ok') throw new UnauthorizedError(INVALID_CODE);
    await this.assertPhoneFree(caller.id, phone);
    await this.save(
      current,
      { phone, phoneVerifiedAt: new Date() },
      { before: { phone: current.phone }, after: { phone }, changed: ['phone'] },
      actor,
    );
    return this.deps.usersService.getMe(caller.id);
  }

  private async save(
    current: UserRecord,
    data: UpdateUserData,
    diff: { before: JsonObject; after: JsonObject; changed: ChangedField[] },
    actor: AuditActor,
  ): Promise<void> {
    await this.deps.runInTransaction(async (tx) => {
      const updated = await this.deps.usersRepository.update(current.id, data, tx);
      await this.deps.auditService.record(
        {
          actor,
          action: 'user.profile_updated',
          targetType: 'user',
          targetId: current.id,
          subjectUserId: current.id,
          before: diff.before,
          after: diff.after,
          reason: null,
        },
        tx,
      );
      await emitAuthEvent(
        tx,
        'user.profile_updated.v1',
        {
          userId: updated.id,
          userType: updated.userType,
          fullName: updated.fullName,
          phone: updated.phone,
          email: updated.email,
          changedFields: diff.changed,
        },
        actor.requestId ?? current.id,
      );
    });
  }

  private async assertPhoneFree(userId: string, phone: string): Promise<void> {
    const owner = await this.deps.usersRepository.findLoginUser({ phone });
    if (owner !== null && owner.id !== userId)
      throw new ConflictError('This number is already registered with another account', {
        details: { reason: 'PHONE_TAKEN' },
      });
  }

  // ── D-78 C54 personal details (any account type) ──

  private async updatePersonal(
    caller: AuthUser,
    input: { dateOfBirth?: string | null; gender?: string | null; addresses?: Addresses | null },
    actor: AuditActor,
  ): Promise<void> {
    const current = await this.deps.usersService.findLive(caller.id);
    if (current === null) throw new NotFoundError('User');
    if (input.dateOfBirth !== undefined && input.dateOfBirth !== null) {
      const dob = Date.parse(`${input.dateOfBirth}T00:00:00Z`);
      if (Number.isNaN(dob) || dob > Date.now() - 14 * 365 * DAY || dob < Date.parse('1900-01-01'))
        throw new ValidationError([{ path: 'dateOfBirth', message: 'must be a real date at least 14 years ago' }]);
    }
    await this.deps.runInTransaction(async (tx) => {
      await this.deps.usersRepository.update(
        current.id,
        {
          ...(input.dateOfBirth === undefined
            ? {}
            : { dateOfBirth: input.dateOfBirth === null ? null : new Date(`${input.dateOfBirth}T00:00:00Z`) }),
          ...(input.gender === undefined ? {} : { gender: input.gender }),
          ...(input.addresses === undefined ? {} : { addresses: input.addresses }),
        },
        tx,
      );
      // Personal data: the audit row names the fields, never the values.
      await this.deps.auditService.record(
        {
          actor,
          action: 'user.profile_updated',
          targetType: 'user',
          targetId: current.id,
          subjectUserId: current.id,
          after: { fields: Object.keys(input) },
        },
        tx,
      );
    });
  }

  // ── D-78 N28 / N34 preferences ──

  async preferences(userId: string): Promise<PreferencesView> {
    const u = await this.deps.usersService.findLive(userId);
    if (u === null) throw new NotFoundError('User');
    return {
      defaultWarehouseId: u.defaultWarehouseId,
      language: u.preferredLanguage,
      timezone: u.timezone,
      dateFormat: u.dateFormat,
      version: u.preferencesVersion,
    };
  }

  /** D-78 C53: what the warehouse panel shows next to its own staff facts. */
  async panelProfile(userId: string) {
    const u = await this.deps.usersService.findLive(userId);
    if (u === null) throw new NotFoundError('User');
    return {
      employeeCode: u.employeeCode,
      preferences: {
        defaultWarehouseId: u.defaultWarehouseId,
        language: u.preferredLanguage,
        timezone: u.timezone,
        dateFormat: u.dateFormat,
        version: u.preferencesVersion,
      },
    };
  }

  async savePreferences(caller: AuthUser, input: PreferencesInput, actor: AuditActor): Promise<PreferencesView> {
    const before = await this.preferences(caller.id);
    const next = {
      preferredLanguage: input.language ?? before.language,
      timezone: input.timezone ?? before.timezone,
      dateFormat: input.dateFormat ?? before.dateFormat,
      defaultWarehouseId: input.defaultWarehouseId === undefined ? before.defaultWarehouseId : input.defaultWarehouseId,
    };
    await this.deps.runInTransaction(async (tx) => {
      if (!(await this.deps.usersRepository.savePreferences(caller.id, input.expectedVersion, next, tx)))
        throw new ConflictError('Your preferences changed in another window; reload and try again', {
          details: { reason: 'VERSION_CONFLICT', currentVersion: before.version },
        });
      await this.deps.auditService.record(
        {
          actor,
          action: 'user.preferences_updated',
          targetType: 'user',
          targetId: caller.id,
          subjectUserId: caller.id,
          before: { ...before },
          after: { ...next },
        },
        tx,
      );
    });
    return this.preferences(caller.id);
  }

  // ── D-78 N26 / N27 activity ──

  async activity(userId: string, q: ActivityQuery) {
    const range = this.activityRange(q);
    if (q.cursor !== undefined) range.lt = new Date(Math.min(range.lt.getTime(), Date.parse(q.cursor)));
    // shortcut: a cursor is a timestamp, so two rows in the same millisecond can split across pages; upgrade to (at, id) if that shows up.
    const rows = await this.activityRows(userId, q.type, range, q.limit + 1);
    const items = rows.slice(0, q.limit);
    return { items, nextCursor: rows.length > q.limit ? (items.at(-1)?.at ?? null) : null };
  }

  async activityCsv(userId: string, q: ActivityQuery): Promise<string> {
    const rows = await this.activityRows(userId, q.type, this.activityRange(q), 5_000);
    const head = 'At,Type,Device,Browser,City,IP';
    return [head, ...rows.map((r) => [r.at, r.type, r.device, r.browser, r.city, r.ipMasked].map(csvCell).join(','))].join('\n');
  }

  private activityRange(q: ActivityQuery): { gte: Date; lt: Date } {
    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    const to = q.to ?? today;
    const from = q.from ?? new Date(Date.parse(`${to}T00:00:00Z`) - 29 * DAY).toISOString().slice(0, 10);
    const gte = new Date(`${from}T00:00:00+05:30`);
    const lt = new Date(Date.parse(`${to}T00:00:00+05:30`) + DAY);
    if (lt <= gte || lt.getTime() - gte.getTime() > 92 * DAY)
      throw new ValidationError([{ path: 'from', message: 'from must be on or before to, at most 92 days' }]);
    return { gte, lt };
  }

  private async activityRows(userId: string, type: string | undefined, range: { gte: Date; lt: Date }, take: number) {
    const eventTypes = type === undefined ? Object.values(EVENT_TYPES).flat() : (EVENT_TYPES[type] ?? []);
    const actions = Object.keys(AUDIT_TYPES).filter((a) => type === undefined || AUDIT_TYPES[a] === type);
    const [events, audits] = await Promise.all([
      eventTypes.length === 0 ? [] : this.deps.authRepository.eventsOf(userId, eventTypes, range, take),
      actions.length === 0 ? [] : this.deps.auditRepository.ofSubject(userId, actions, range, take),
    ]);
    return [
      ...events.map((e) => ({
        id: e.id,
        at: e.createdAt.toISOString(),
        type: typeOfEvent(e.type),
        device: deviceOf(e.userAgent),
        browser: browserOf(e.userAgent),
        city: e.city,
        ipMasked: maskIp(e.ip),
      })),
      ...audits.map((a) => ({
        id: a.id,
        at: a.createdAt.toISOString(),
        type: AUDIT_TYPES[a.action] ?? a.action,
        device: deviceOf(a.userAgent),
        browser: browserOf(a.userAgent),
        city: null,
        ipMasked: maskIp(a.ip),
      })),
    ]
      .sort((x, y) => y.at.localeCompare(x.at) || y.id.localeCompare(x.id))
      .slice(0, take);
  }

  private async requireCustomer(caller: AuthUser): Promise<UserRecord> {
    if (caller.userType !== 'CUSTOMER')
      throw new ForbiddenError('Only customer accounts edit their own profile here');
    const user = await this.deps.usersService.findLive(caller.id);
    if (user === null) throw new NotFoundError('User');
    return user;
  }
}
