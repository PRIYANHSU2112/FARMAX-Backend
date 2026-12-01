/** Swagger text shared by every vet-service feature (docs only; no runtime use). */

export const AUTH_FARMER =
  'Bearer access token (full scope) of a `CUSTOMER`. Only farms the caller may act for (the owner today; farm supervisors / delegates are Future): any other farm, shed or flock answers **404**, exactly like a missing one. Writes need an ACTIVE farm (409 `FARM_NOT_ACTIVE`).';

/** Farmer-app tag of an area (`Vet · Sheds & flocks`). */
export const farmerTag = (area: string) => `Vet · ${area}`;

/** Admin-panel tag of an area (`Admin Vet · Vets`). */
export const adminTag = (area: string) => `Admin Vet · ${area}`;

/** Doctor-panel tag of an area (`Vet Doctor · Profile & presence`). */
export const doctorTag = (area: string) => `Vet Doctor · ${area}`;

export const AUTH_STAFF =
  'Bearer access token of an `INTERNAL` (staff) user with full scope. A GLOBAL grant covers every vet; a WAREHOUSE grant covers the WAREHOUSE vets of that warehouse only (freelance vets need GLOBAL). A vet outside your scope answers **404**.';

export const AUTH_STAFF_GLOBAL =
  'Bearer access token of an `INTERNAL` (staff) user with full scope; the permission must be held **GLOBALLY**.';

export const AUTH_DOCTOR =
  'Bearer access token of an `INTERNAL` user with full scope holding `vets.consult`, whose account is linked to a vet profile (404 `NOT_A_VET` otherwise). Acts on that vet profile only.';

export const IF_MATCH_HEADER = {
  'If-Match': {
    description:
      'Required. The `version` you read (quotes optional), e.g. `"3"`. A stale value answers 409 `VERSION_CONFLICT` with `currentVersion`.',
    required: true,
  },
};

export const IDEMPOTENCY_HEADER = {
  'Idempotency-Key': {
    description:
      'Required. 8–64 chars [A-Za-z0-9_.:-]. A retry with the same key replays the first response and never acts twice; the same key with a different request answers 422.',
    required: true,
  },
};

/** Example ids (UUID v7). */
export const IDS = {
  farm: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9001',
  shed: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9002',
  flock: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9003',
  adjustment: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9004',
} as const;

export const VERSION_CONFLICT = {
  summary: 'Someone else changed it first',
  message: 'This was changed by someone else; reload and try again',
  details: { reason: 'VERSION_CONFLICT', currentVersion: 4 },
};
