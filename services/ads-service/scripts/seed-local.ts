/**
 * LOCAL ONLY: the people and the advertiser for the ads live run (D-73 STOP 1). Idempotent: finds
 * each role, user and advertiser first and creates only what is missing. Everything goes through
 * the gateway admin APIs (same checks, audit rows and events as the admin panel), signed in as the
 * seeded Super Admin. From services/ads-service, with the local stack up:
 *   pnpm seed:local [--mfa-code=123456]
 *
 * Env (backend/.env): SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD (the Super Admin), ADS_SEED_PASSWORD
 * (first password of every seeded user, ≥ 14 chars, 3 of 4 character classes; they change it at
 * first login), GATEWAY_URL (default http://localhost:3000), ADS_SEED_BRAND_ID (optional: the
 * advertiser's brand; default the first catalog brand). Passwords are never printed.
 *
 * Refuses unless APP_ENV is local/dev/test, NODE_ENV is not production, and both the gateway and
 * DATABASE_URL point at this machine.
 *
 * Creates: roles ads_ops, ads_content_reviewer, ads_clinical_lead, ads_finance (INTERNAL) and
 * ads_vendor_admin (VENDOR); users ad-ops / content-reviewer / clinical-lead / finance /
 * vendor @farmx.local; one advertiser, with the vendor user's role scoped to it. Money (top-up,
 * bookings, credits) is NOT seeded: a credit needs a paid booking, so the live run makes them.
 */

const say = (line: string) =>
  process.stdout.write(`${line}
`);
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const env = (k: string): string => {
  const v = process.env[k];
  if (v === undefined || v === '') throw new Error(`${k} is not set`);
  return v;
};
const hostOf = (url: string) => new URL(url).hostname;

const GATEWAY = process.env.GATEWAY_URL ?? 'http://localhost:3000';
const appEnv = process.env.APP_ENV ?? 'local';
if (!['local', 'dev', 'test'].includes(appEnv) || process.env.NODE_ENV === 'production')
  throw new Error(
    `seed-local refuses APP_ENV=${appEnv} / NODE_ENV=${String(process.env.NODE_ENV)}`,
  );
for (const [name, url] of [
  ['GATEWAY_URL', GATEWAY],
  ['DATABASE_URL', env('DATABASE_URL')],
] as const)
  if (!LOOPBACK.has(hostOf(url)))
    throw new Error(`seed-local refuses: ${name} is not on this machine (${hostOf(url)})`);

const REASON = 'Local ads live run (seed-local)';
const mfaCode = process.argv.find((a) => a.startsWith('--mfa-code='))?.slice('--mfa-code='.length);

interface Envelope<T> {
  success: boolean;
  data: T;
  error?: { code: string; message: string; details?: unknown };
}

let token = '';
async function api<T>(method: string, path: string, body?: object): Promise<T> {
  const res = await fetch(`${GATEWAY}${path}`, {
    method,
    headers: {
      ...(token === '' ? {} : { authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'idempotency-key': `seed-local-${crypto.randomUUID()}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = (await res.json().catch(() => ({}))) as Envelope<T>;
  if (!res.ok)
    throw new Error(
      `${method} ${path} → ${String(res.status)} ${json.error?.code ?? ''} ${json.error?.message ?? ''} ${JSON.stringify(json.error?.details ?? '')}`,
    );
  return json.data;
}

async function signIn(): Promise<void> {
  const login = await api<{ status: string; accessToken?: string; challengeId?: string }>(
    'POST',
    '/v1/auth/auth/admin/login',
    { identifier: env('SEED_ADMIN_EMAIL'), password: env('SEED_ADMIN_PASSWORD') },
  );
  if (login.status === 'authenticated' && login.accessToken !== undefined) {
    token = login.accessToken;
    return;
  }
  if (login.status !== 'mfa_required' || login.challengeId === undefined)
    throw new Error(`Super Admin login: ${login.status}`);
  if (mfaCode === undefined)
    throw new Error('The Super Admin has MFA on: run again with --mfa-code=<authenticator code>');
  const verified = await api<{ accessToken: string }>('POST', '/v1/auth/auth/mfa/verify', {
    challengeId: login.challengeId,
    code: mfaCode,
  });
  token = verified.accessToken;
}

interface Role {
  id: string;
  key: string;
}
async function ensureRole(
  key: string,
  name: string,
  audience: 'INTERNAL' | 'VENDOR',
  permissions: string[],
): Promise<void> {
  const found = await api<Role[]>('GET', `/v1/auth/admin/roles?q=${key}&limit=100`);
  const role = found.find((r) => r.key === key);
  if (role === undefined) {
    await api('POST', '/v1/auth/admin/roles', { key, name, audience, permissions, reason: REASON });
    say(`role ${key}: created`);
    return;
  }
  await api('PUT', `/v1/auth/admin/roles/${role.id}/permissions`, { permissions, reason: REASON });
  say(`role ${key}: permissions set`);
}

interface RoleChoice {
  roleKey: string;
  scopeType?: 'GLOBAL' | 'VENDOR';
  scopeId?: string;
}
async function ensureUser(
  email: string,
  fullName: string,
  userType: 'INTERNAL' | 'VENDOR',
  roles: RoleChoice[],
): Promise<string> {
  const found = await api<{ id: string; email: string | null }[]>(
    'GET',
    `/v1/auth/admin/users?q=${encodeURIComponent(email)}&limit=20`,
  );
  const user = found.find((u) => u.email === email);
  if (user === undefined) {
    const created = await api<{ id: string }>('POST', '/v1/auth/admin/users', {
      userType,
      email,
      fullName,
      temporaryPassword: env('ADS_SEED_PASSWORD'),
      roles,
      reason: REASON,
    });
    say(`user ${email}: created (first password = ADS_SEED_PASSWORD)`);
    return created.id;
  }
  await api('PUT', `/v1/auth/admin/users/${user.id}/roles`, { roles, reason: REASON });
  say(`user ${email}: roles set`);
  return user.id;
}

async function ensureAdvertiser(): Promise<string> {
  const legalName = 'Godavari Biologicals Local Private Limited';
  const found = await api<{ id: string; legalName: string }[]>(
    'GET',
    '/v1/admin/ads/advertisers?q=Godavari&limit=100',
  );
  const existing = found.find((a) => a.legalName === legalName);
  if (existing !== undefined) {
    say(`advertiser ${existing.id}: exists`);
    return existing.id;
  }
  const brandId =
    process.env.ADS_SEED_BRAND_ID ??
    (await api<{ id: string }[]>('GET', '/v1/admin/catalog/brands?limit=1'))[0]?.id;
  const created = await api<{ id: string }>('POST', '/v1/admin/ads/advertisers', {
    name: 'Godavari Biologicals (local)',
    legalName,
    gstin: '37AABCG1234F1Z5',
    stateCode: 'AP',
    billingAddress: {
      line1: 'Plot 7, APIIC Industrial Park',
      city: 'Rajahmundry',
      pinCode: '533103',
      state: 'Andhra Pradesh',
    },
    licences: [{ type: 'DRUG_LICENCE', number: 'AP/EG/2024/0193', expiresOn: '2027-12-31' }],
    brandIds: brandId === undefined ? [] : [brandId],
    kycVerified: true,
  });
  say(`advertiser ${created.id}: created (brand ${brandId ?? 'none'})`);
  return created.id;
}

env('ADS_SEED_PASSWORD');
await signIn();
await ensureRole('ads_ops', 'Ad operations', 'INTERNAL', [
  'ads.view',
  'ads.configure',
  'ads.authorize',
  'ads.adjust',
]);
await ensureRole('ads_content_reviewer', 'Ad content reviewer', 'INTERNAL', [
  'ads.view',
  'ads.validate',
]);
await ensureRole('ads_clinical_lead', 'Ad clinical lead', 'INTERNAL', [
  'ads.view',
  'ads.clinical_review',
]);
await ensureRole('ads_finance', 'Ad finance', 'INTERNAL', ['ads.view', 'ads.adjust_approve']);
await ensureRole('ads_vendor_admin', 'Vendor ads admin', 'VENDOR', [
  'vendor_ads.view',
  'vendor_ads.manage',
]);
await ensureUser('ad-ops@farmx.local', 'Ad Ops (local)', 'INTERNAL', [{ roleKey: 'ads_ops' }]);
await ensureUser('content-reviewer@farmx.local', 'Content Reviewer (local)', 'INTERNAL', [
  { roleKey: 'ads_content_reviewer' },
]);
await ensureUser('clinical-lead@farmx.local', 'Clinical Lead (local)', 'INTERNAL', [
  { roleKey: 'ads_clinical_lead' },
]);
await ensureUser('finance@farmx.local', 'Finance (local)', 'INTERNAL', [
  { roleKey: 'ads_finance' },
]);
const advertiserId = await ensureAdvertiser();
await ensureUser('vendor@farmx.local', 'Vendor Admin (local)', 'VENDOR', [
  { roleKey: 'ads_vendor_admin', scopeType: 'VENDOR', scopeId: advertiserId },
]);
say(`done: advertiser ${advertiserId}; Super Admin approves rate cards`);
