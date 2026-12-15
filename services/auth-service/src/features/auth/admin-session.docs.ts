import type { DocHeader, RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_TAG } from '../tokens/index.js';

const HEADERS: Record<string, DocHeader> = {
  'X-FarmX-Admin': {
    description: 'Always `1`. Cookie routes refuse requests without it (CSRF).',
    required: true,
    schema: { type: 'string', enum: ['1'] },
  },
  Origin: {
    description: 'Sent by the browser; must be exactly one of `ADMIN_PANEL_ORIGIN`.',
    required: true,
  },
};
const SET_COOKIE: Record<string, DocHeader> = {
  'Set-Cookie': {
    description:
      'Refresh token: `HttpOnly; Secure; SameSite=Strict`, sent only to these routes. Never in a body.',
  },
};
const user = Joi.object({
  id: Joi.string().guid(),
  userType: Joi.string().valid('INTERNAL'),
  fullName: Joi.string().allow(''),
  roles: Joi.array().items(Joi.string()),
  mustChangePassword: Joi.boolean(),
});
const opened = Joi.object({
  status: Joi.string().valid('authenticated'),
  tokenType: Joi.string().valid('Bearer'),
  accessToken: Joi.string(),
  expiresIn: Joi.number().integer().example(900),
  refreshExpiresAt: Joi.date().iso(),
  user,
}).meta({ className: 'AdminWebSession' });
const challenge = Joi.object({
  status: Joi.string().valid('mfa_required'),
  challengeId: Joi.string(),
  methods: Joi.array().items(Joi.string().valid('totp', 'sms', 'recovery_code')),
  expiresIn: Joi.number().integer().example(300),
});
const enrol = Joi.object({
  status: Joi.string().valid('mfa_enrollment_required'),
  tokenType: Joi.string().valid('Bearer'),
  accessToken: Joi.string().description('Enrolment-only token for /me/mfa/totp/*'),
  expiresIn: Joi.number().integer(),
  user,
});

export const ADMIN_SESSION_DOCS = {
  login: {
    tag: AUTH_TAG,
    headers: HEADERS,
    summary: 'Admin panel sign-in (cookie session)',
    description:
      'Same checks and limits as /auth/admin/login, for FarmX staff (INTERNAL) only. The refresh token is set as an HttpOnly cookie.',
    public: true,
    rateLimit: '10 per identifier and 30 per IP per 15 min (shared with /auth/admin/login)',
    success: {
      status: 200,
      description: 'Signed in, or a second step is required',
      data: Joi.alternatives().try(opened, challenge, enrol),
      headers: SET_COOKIE,
    },
    errors: [401, 403, 422],
  },
  mfa: {
    tag: AUTH_TAG,
    headers: HEADERS,
    summary: 'Admin panel sign-in — verify MFA (cookie session)',
    description: 'Authenticator or recovery code for the challenge. Staff (INTERNAL) only.',
    public: true,
    rateLimit: '20 per IP per 15 min',
    success: { status: 200, description: 'Signed in', data: opened, headers: SET_COOKIE },
    errors: [401, 403, 422],
  },
  refresh: {
    tag: AUTH_TAG,
    headers: HEADERS,
    summary: 'Admin panel — new access token from the cookie',
    description:
      'Rotates the refresh token in the cookie. Clients must never refresh in two tabs at once: the old access token dies, and re-using an old refresh token later ends every session of that sign-in.',
    public: true,
    rateLimit: '60 per IP per minute',
    success: { status: 200, description: 'Refreshed', data: opened, headers: SET_COOKIE },
    errors: [401, 403],
  },
  logout: {
    tag: AUTH_TAG,
    headers: HEADERS,
    summary: 'Admin panel sign-out',
    description: 'Ends the session, blocks this access token and deletes the cookie.',
    auth: 'INTERNAL, any token scope',
    success: { status: 204, description: 'Signed out' },
    errors: [401, 403],
  },
} as const satisfies Record<string, RouteDocs>;

const VENDOR_HEADERS: Record<string, DocHeader> = {
  'X-FarmX-Vendor': {
    description: 'Always `1`. Cookie routes refuse requests without it (CSRF).',
    required: true,
    schema: { type: 'string', enum: ['1'] },
  },
  Origin: {
    description: 'Sent by the browser; must be exactly one of `VENDOR_PORTAL_ORIGIN`.',
    required: true,
  },
};
const vendorDoc = (d: RouteDocs, summary: string, description: string): RouteDocs => ({
  ...d,
  headers: VENDOR_HEADERS,
  summary,
  description,
});

/** D-79: the vendor portal cookie session (VENDOR users only, cookie `farmx_vendor_rt`). */
export const VENDOR_SESSION_DOCS = {
  login: vendorDoc(
    ADMIN_SESSION_DOCS.login,
    'Vendor portal sign-in (cookie session)',
    'Same checks and limits as /auth/admin/login, for vendor portal users (VENDOR) only. The refresh token is set as an HttpOnly cookie.',
  ),
  mfa: vendorDoc(
    ADMIN_SESSION_DOCS.mfa,
    'Vendor portal sign-in — verify MFA (cookie session)',
    'Authenticator or recovery code for the challenge. Vendor users only.',
  ),
  refresh: vendorDoc(
    ADMIN_SESSION_DOCS.refresh,
    'Vendor portal — new access token from the cookie',
    ADMIN_SESSION_DOCS.refresh.description,
  ),
  logout: {
    ...vendorDoc(
      ADMIN_SESSION_DOCS.logout,
      'Vendor portal sign-out',
      ADMIN_SESSION_DOCS.logout.description,
    ),
    auth: 'VENDOR, any token scope',
  },
} satisfies Record<keyof typeof ADMIN_SESSION_DOCS, RouteDocs>;
