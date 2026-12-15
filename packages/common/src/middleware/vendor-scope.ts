import { ForbiddenError, ValidationError } from '../errors/index.js';

/** Header a user granted on several vendors uses to name the one they act for. */
export const VENDOR_ID_HEADER = 'x-vendor-id';

/**
 * D-79: the vendor a VENDOR request acts for, from the caller's VENDOR-scoped grants only (never
 * from the URL or body), so one vendor can never reach another's data.
 *   one vendor holding `permission`            → that vendor
 *   several                                    → the header must name one of them (422 without it)
 *   none, or a header naming another vendor     → 403
 * `vendors` is auth-service's grant summary: vendor id → permission keys.
 */
export function resolveVendorScope(
  vendors: Readonly<Record<string, readonly string[]>>,
  permission: string,
  header: string | readonly string[] | undefined,
  headerName: string = VENDOR_ID_HEADER,
): string {
  const allowed = Object.entries(vendors)
    .filter(([, keys]) => keys.includes(permission))
    .map(([id]) => id);
  // typeof, not Array.isArray: isArray narrows a readonly array to any[]
  const asked = typeof header === 'string' || header === undefined ? header : header[0];
  const chosen = asked ?? (allowed.length === 1 ? allowed[0] : undefined);
  if (chosen === undefined && allowed.length > 1)
    throw new ValidationError([
      { path: `headers.${headerName}`, message: 'Choose the vendor you act for' },
    ]);
  if (chosen === undefined || !allowed.includes(chosen)) throw new ForbiddenError();
  return chosen;
}
