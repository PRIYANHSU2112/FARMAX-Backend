/**
 * auth-service seed — idempotent and safe to run on every deploy.
 *
 * 1. Syncs the FIXED permission catalog (src/features/access/permissions.catalog.ts):
 *    upserts every key, marks keys removed from code as deprecated, restores re-added keys.
 * 2. Ensures the `super_admin` system role exists and holds every active permission.
 *    No other roles are seeded — roles are dynamic and created in the admin panel.
 * 3. Bootstraps the FIRST Super Admin user, only if no active super_admin assignment exists.
 *    Credentials come only from env vars; the password is never logged.
 *
 * Env:
 *   DATABASE_URL            required
 *   SEED_ADMIN_EMAIL        required for bootstrap
 *   SEED_ADMIN_PHONE        optional, E.164 (+919876543210)
 *   SEED_ADMIN_NAME         optional, default "Super Admin"
 *   SEED_ADMIN_PASSWORD     required for bootstrap; ≥14 chars, 3 of 4 character classes
 *   SEED_ALLOW_PRODUCTION   must be "true" to run with NODE_ENV=production
 *   SEED_APPROVER_EMAIL / SEED_APPROVER_PASSWORD (+ _NAME, _PHONE)
 *                           LOCAL ONLY: a second super admin, so approver ≠ requester flows can be
 *                           tested. Refused unless APP_ENV=local and the database is on this machine
 *
 * Concurrent runs are serialised with a transaction-scoped Postgres advisory lock.
 */
import { createLogger } from '@farmx/common/logger';
import { closeDatabase, getDatabase } from '@farmx/database/client';
import argon2 from 'argon2';

import {
  FINANCE_ROLE_TEMPLATES,
  PERMISSIONS,
  SUPER_ADMIN_ROLE,
  VENDOR_ROLE_TEMPLATES,
} from '../src/features/access/permissions.catalog.js';

/** Actor recorded in audit rows written by the seed itself. */
const SYSTEM_ACTOR_ID = '00000000-0000-0000-0000-000000000000';
const ADVISORY_LOCK_KEY = 'farmx-auth-seed';

/** OWASP minimum for Argon2id. The login code must use the same (or stronger) parameters. */
const ARGON2_OPTIONS = { type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 };

const COMMON_PASSWORDS = new Set([
  'password',
  'password123',
  'admin',
  'admin123',
  'administrator',
  'welcome',
  'qwerty',
  'letmein',
  'changeme',
  'farmx',
  'farmxadmin',
  'superadmin',
  '123456789',
]);

class SeedError extends Error {}

const log = (message: string): void => {
  process.stdout.write(`[seed] ${message}\n`);
};

function readEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value === undefined || value === '' ? undefined : value;
}

function assertEnvironmentAllowed(): void {
  if (process.env.NODE_ENV === 'production' && process.env.SEED_ALLOW_PRODUCTION !== 'true') {
    throw new SeedError(
      'Refusing to seed with NODE_ENV=production. Set SEED_ALLOW_PRODUCTION=true to override.',
    );
  }
}

interface AdminInput {
  email: string;
  phone: string | null;
  fullName: string;
  password: string;
}

function readAdminInput(prefix: 'SEED_ADMIN' | 'SEED_APPROVER'): AdminInput | null {
  const email = readEnv(`${prefix}_EMAIL`)?.toLowerCase();
  const password = process.env[`${prefix}_PASSWORD`];
  if (email === undefined && (password === undefined || password === '')) return null;
  if (email === undefined)
    throw new SeedError(`${prefix}_EMAIL is required when ${prefix}_PASSWORD is set.`);
  if (password === undefined || password === '') {
    throw new SeedError(`${prefix}_PASSWORD is required when ${prefix}_EMAIL is set.`);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    throw new SeedError(`${prefix}_EMAIL is not a valid email.`);

  const phone = readEnv(`${prefix}_PHONE`) ?? null;
  if (phone !== null && !/^\+[1-9]\d{7,14}$/.test(phone)) {
    throw new SeedError(`${prefix}_PHONE must be E.164, e.g. +919876543210.`);
  }

  assertStrongPassword(password, [email, email.split('@')[0] ?? '', phone ?? '']);
  const fullName =
    readEnv(`${prefix}_NAME`) ?? (prefix === 'SEED_ADMIN' ? 'Super Admin' : 'Local Approver');
  return { email, phone, fullName, password };
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** The second admin is a test fixture: never outside a developer machine. */
function assertLocalOnly(databaseUrl: string): void {
  const host = new URL(databaseUrl).hostname;
  if (
    process.env.APP_ENV !== 'local' ||
    process.env.NODE_ENV === 'production' ||
    !LOOPBACK.has(host)
  )
    throw new SeedError(
      'SEED_APPROVER_* is for local testing only (APP_ENV=local and a database on this machine).',
    );
}

function assertStrongPassword(password: string, personal: string[]): void {
  const problems: string[] = [];
  if (password.length < 14) problems.push('at least 14 characters');
  if (password.length > 128) problems.push('at most 128 characters');
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(password)).length;
  if (classes < 3) problems.push('3 of: lowercase, uppercase, digit, symbol');
  const lowered = password.toLowerCase();
  if (COMMON_PASSWORDS.has(lowered.replace(/[^a-z0-9]/g, '')))
    problems.push('not a common password');
  for (const value of personal) {
    const part = value.toLowerCase().replace(/^\+/, '');
    if (part.length >= 4 && lowered.includes(part))
      problems.push('must not contain the email or phone');
  }
  if (problems.length > 0) {
    throw new SeedError(`The seed password is too weak (${[...new Set(problems)].join('; ')}).`);
  }
}

type Tx = Parameters<Parameters<ReturnType<typeof getDatabase>['$transaction']>[0]>[0];

/** INTERNAL user + credential + GLOBAL super_admin grant, audited. Never touches existing accounts. */
async function createSuperAdmin(
  tx: Tx,
  roleId: string,
  admin: AdminInput,
  passwordHash: string,
  options: { mustChangePassword: boolean },
): Promise<void> {
  const now = new Date();
  const clash = await tx.user.findFirst({
    where: {
      OR: [{ email: admin.email }, ...(admin.phone === null ? [] : [{ phone: admin.phone }])],
    },
    select: { id: true },
  });
  if (clash !== null) {
    throw new SeedError(
      'The seed email/phone already belongs to an existing user. Refusing to escalate an existing account; ' +
        'grant super_admin to it from an authorised session instead.',
    );
  }
  const user = await tx.user.create({
    data: {
      userType: 'INTERNAL',
      email: admin.email,
      emailVerifiedAt: now,
      phone: admin.phone,
      phoneVerifiedAt: admin.phone === null ? null : now,
      fullName: admin.fullName,
      status: 'ACTIVE',
      statusChangedAt: now,
      mfaRequired: true,
      mustChangePassword: options.mustChangePassword,
      registrationSource: 'seed',
    },
    select: { id: true },
  });
  // No cross-module relations: credential rows are linked by plain userId.
  await tx.credential.create({ data: { userId: user.id, passwordHash } });
  await tx.passwordHistory.create({ data: { userId: user.id, passwordHash } });
  const assignment = await tx.userRole.create({
    data: {
      userId: user.id,
      roleId,
      scopeType: 'GLOBAL',
      assignedByUserId: user.id,
      reason: 'bootstrap',
    },
    select: { id: true },
  });
  await tx.adminAuditLog.create({
    data: {
      actorUserId: user.id,
      action: 'user_role.assigned',
      targetType: 'user_role',
      targetId: assignment.id,
      subjectUserId: user.id,
      after: { role: SUPER_ADMIN_ROLE.key, scopeType: 'GLOBAL' },
      reason: 'bootstrap',
    },
  });
  await tx.authEvent.create({
    data: { userId: user.id, type: 'STATUS_CHANGED', success: true, reason: 'seed_bootstrap' },
  });
}

async function main(): Promise<void> {
  assertEnvironmentAllowed();
  const databaseUrl = readEnv('DATABASE_URL');
  if (databaseUrl === undefined) throw new SeedError('DATABASE_URL is not set.');

  const admin = readAdminInput('SEED_ADMIN');
  const approver = readAdminInput('SEED_APPROVER');
  if (approver !== null) assertLocalOnly(databaseUrl);
  // Hash outside the transaction: it is deliberately slow.
  const passwordHash = admin === null ? null : await argon2.hash(admin.password, ARGON2_OPTIONS);
  const approverHash =
    approver === null ? null : await argon2.hash(approver.password, ARGON2_OPTIONS);

  // Shared singleton client (@farmx/database); a small pool is enough for the seed.
  const prisma = getDatabase({
    url: databaseUrl,
    logger: createLogger({ service: 'auth-seed', level: 'warn' }),
    poolSize: 2,
  });
  try {
    await prisma.$transaction(
      async (tx) => {
        // $executeRaw: the function returns `void`, which $queryRaw cannot deserialize.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${ADVISORY_LOCK_KEY}))`;
        const now = new Date();

        // ── 1. Sync the fixed permission catalog ──
        for (const permission of PERMISSIONS) {
          const data = {
            module: permission.module,
            action: permission.action,
            description: permission.description,
            isSensitive: permission.isSensitive,
            assignable: permission.assignable,
            allowedScopes: permission.allowedScopes,
            sortOrder: permission.sortOrder,
            deprecatedAt: null,
          };
          await tx.permission.upsert({
            where: { key: permission.key },
            create: { key: permission.key, ...data },
            update: data,
          });
        }
        const deprecated = await tx.permission.updateMany({
          where: { key: { notIn: PERMISSIONS.map((p) => p.key) }, deprecatedAt: null },
          data: { deprecatedAt: now },
        });
        log(
          `permissions synced: ${PERMISSIONS.length} active, ${deprecated.count} newly deprecated`,
        );

        // ── 2. super_admin system role holds every active permission ──
        const { key, ...roleData } = SUPER_ADMIN_ROLE;
        const role = await tx.role.upsert({
          where: { key },
          create: { key, ...roleData },
          update: { ...roleData, archivedAt: null },
        });
        const active = await tx.permission.findMany({
          where: { deprecatedAt: null },
          select: { id: true },
        });
        const granted = await tx.rolePermission.createMany({
          data: active.map((p) => ({ roleId: role.id, permissionId: p.id })),
          skipDuplicates: true,
        });
        if (deprecated.count > 0 || granted.count > 0) {
          await tx.adminAuditLog.create({
            data: {
              actorUserId: SYSTEM_ACTOR_ID,
              action: 'permissions.synced',
              targetType: 'role',
              targetId: role.id,
              after: {
                granted: granted.count,
                deprecated: deprecated.count,
                total: PERMISSIONS.length,
              },
              reason: 'seed: permission catalog sync',
            },
          });
        }
        log(`role super_admin ready (${granted.count} permission grants added)`);

        // ── 2b. Fixed roles (D-79 vendor, D-84 finance) hold exactly their listed permissions ──
        const fixedRoles = [
          ...VENDOR_ROLE_TEMPLATES.map((r) => ({ ...r, audience: 'VENDOR' as const })),
          ...FINANCE_ROLE_TEMPLATES.map((r) => ({ ...r, audience: 'INTERNAL' as const })),
        ];
        for (const template of fixedRoles) {
          const data = {
            name: template.name,
            description: template.description,
            audience: template.audience,
            isSystem: true,
            mfaRequired: true,
            sessionIdleMinutes: null,
          };
          const fixedRole = await tx.role.upsert({
            where: { key: template.key },
            create: { key: template.key, ...data },
            update: { ...data, archivedAt: null },
          });
          const wanted = await tx.permission.findMany({
            where: { key: { in: [...template.permissions] }, deprecatedAt: null },
            select: { id: true },
          });
          await tx.rolePermission.deleteMany({
            where: { roleId: fixedRole.id, permissionId: { notIn: wanted.map((w) => w.id) } },
          });
          await tx.rolePermission.createMany({
            data: wanted.map((w) => ({ roleId: fixedRole.id, permissionId: w.id })),
            skipDuplicates: true,
          });
        }
        log(`fixed roles ready (${fixedRoles.length})`);

        // ── 3. Bootstrap the first Super Admin (never duplicates, never overwrites) ──
        const existing = await tx.userRole.findFirst({
          where: {
            roleId: role.id,
            revokedAt: null,
            OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
          },
          select: { id: true },
        });
        if (existing !== null) {
          log('super admin: skipped (an active super_admin assignment already exists)');
        } else if (admin === null || passwordHash === null) {
          log(
            'super admin: skipped (no active super_admin and SEED_ADMIN_* not set) — set them to bootstrap',
          );
        } else {
          await createSuperAdmin(tx, role.id, admin, passwordHash, { mustChangePassword: true });
          log('super admin: created (must change password and enrol MFA at first login)');
        }

        // ── 4. LOCAL ONLY: second super admin for approver ≠ requester tests ──
        if (approver !== null && approverHash !== null) {
          const known = await tx.user.findFirst({
            where: { email: approver.email },
            select: { id: true },
          });
          if (known === null) {
            await createSuperAdmin(tx, role.id, approver, approverHash, {
              mustChangePassword: false,
            });
            log('local approver: created');
          } else log('local approver: skipped (already exists)');
        }
      },
      { timeout: 60_000, maxWait: 30_000 },
    );
  } finally {
    await closeDatabase();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof SeedError ? error.message : 'unexpected error (see stack below)';
  process.stderr.write(`[seed] FAILED: ${message}\n`);
  if (!(error instanceof SeedError))
    process.stderr.write(`${String(error instanceof Error ? error.stack : error)}\n`);
  process.exitCode = 1;
});
