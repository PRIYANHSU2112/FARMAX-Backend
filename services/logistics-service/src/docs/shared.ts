/** Swagger text shared by every logistics-service feature (docs only; no runtime use). */
import type { Audience } from '../middleware/guards.js';

export const AUTH_STAFF = (aud: Audience) =>
  aud === 'admin'
    ? 'Bearer access token of an `INTERNAL` (staff) user with full scope; the permission must be held **GLOBALLY** (admin panel).'
    : 'Bearer access token of an `INTERNAL` (staff) user with full scope; the permission may be held GLOBALLY or at the home warehouse of the driver / vehicle. Pool drivers and vehicles (no home warehouse) need a GLOBAL grant; rows you cannot see answer 404.';
export const AUTH_GLOBAL =
  'Bearer access token of an `INTERNAL` (staff) user with full scope; the permission must be held **GLOBALLY**.';
export const AUTH_DRIVER =
  "Bearer access token (full scope) of a `LOGISTICS_PARTNER` user (driver app, OTP login with `app=DRIVER`) linked to an ACTIVE driver profile; otherwise 403 `NOT_A_DRIVER`. Only the caller's own data is visible.";

/** Tag of a feature on one audience (`Logistics · Documents` / `Admin Logistics · Documents`). */
export const tagOf = (aud: Audience, area: string) =>
  aud === 'admin' ? `Admin Logistics · ${area}` : `Logistics · ${area}`;

export const DRIVER_TAG = (area: string) => `Driver app · ${area}`;

export const IDEMPOTENCY_HEADER = {
  'Idempotency-Key': {
    description:
      'Recommended (driver app: the client event UUID). 8–64 chars [A-Za-z0-9._-]. A retry with the same key within 72 h returns the first result (header `idempotent-replayed: true`); the same key with a different body → 422 `IDEMPOTENCY_KEY_REUSED`.',
    required: false,
  },
};

/** Example ids (UUID v7). */
export const IDS = {
  driver: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9c01',
  vehicle: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9c02',
  warehouse: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9c03',
  document: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9c04',
  user: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9c05',
  trip: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9c06',
  staff: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9c07',
  checklist: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9c08',
  shift: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9c09',
  shipment: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9c0a',
} as const;
