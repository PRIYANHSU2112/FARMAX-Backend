/**
 * The refresh token cookie of the admin panel. JavaScript can never read it; the browser sends it
 * only to the cookie session routes (scoped path, so the `__Secure-` prefix: `__Host-` needs `/`).
 */
export interface AdminCookieConfig {
  APP_ENV: string;
  ADMIN_COOKIE_PATH: string;
  /** D-79: set → the vendor portal cookie (its own name and path), same rules. */
  VENDOR_COOKIE_PATH?: string;
  vendor?: boolean;
}

/** The vendor portal variant of a cookie config (D-79). */
export const vendorCookieConfig = (c: {
  APP_ENV: string;
  VENDOR_COOKIE_PATH: string;
}): AdminCookieConfig => ({
  APP_ENV: c.APP_ENV,
  ADMIN_COOKIE_PATH: c.VENDOR_COOKIE_PATH,
  vendor: true,
});

/** Plain http on a developer machine cannot set `Secure` / `__Secure-` cookies. */
const insecure = (config: AdminCookieConfig) => config.APP_ENV === 'local';

export const adminCookieName = (config: AdminCookieConfig): string => {
  const base = config.vendor === true ? 'farmx_vendor_rt' : 'farmx_admin_rt';
  return insecure(config) ? base : `__Secure-${base}`;
};

const serialize = (config: AdminCookieConfig, value: string, maxAgeSeconds: number): string =>
  [
    `${adminCookieName(config)}=${value}`,
    `Path=${config.ADMIN_COOKIE_PATH}`,
    `Max-Age=${String(maxAgeSeconds)}`,
    'HttpOnly',
    'SameSite=Strict',
    ...(insecure(config) ? [] : ['Secure']),
  ].join('; ');

/** Set-Cookie value; lives until the absolute end of the session (the idle limit is server-side). */
export const adminSessionCookie = (
  config: AdminCookieConfig,
  refreshToken: string,
  expiresAt: string,
  now = Date.now(),
): string =>
  serialize(
    config,
    encodeURIComponent(refreshToken),
    Math.max(0, Math.floor((Date.parse(expiresAt) - now) / 1000)),
  );

/** Set-Cookie value that deletes the cookie. */
export const clearAdminSessionCookie = (config: AdminCookieConfig): string =>
  serialize(config, '', 0);

/** The refresh token of a `Cookie` header; null when absent, empty or sent twice. */
export function readAdminSessionCookie(
  config: AdminCookieConfig,
  header: string | undefined,
): string | null {
  const name = `${adminCookieName(config)}=`;
  const found = (header ?? '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(name))
    .map((part) => part.slice(name.length));
  const [value] = found;
  if (found.length !== 1 || value === undefined || value === '' || value.length > 512) return null;
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}
