import { ForbiddenError } from '@farmx/common/errors';
import type { preHandlerAsyncHookHandler } from 'fastify';

/** Header every cookie request of the admin panel carries; a cross-site form cannot send it. */
export const ADMIN_WEB_HEADER = 'x-farmx-admin';

/**
 * onRequest guard of the cookie session routes (CSRF): the custom header plus an `Origin` that is
 * exactly one of ADMIN_PANEL_ORIGIN. The Host header is never used (proxies rewrite it). Without a
 * configured origin nothing passes.
 */
export const requireAdminPanel: preHandlerAsyncHookHandler = async (request) => {
  const { ADMIN_PANEL_ORIGIN: allowed } = request.diScope.resolve('config');
  const origin = request.headers.origin;
  const ok =
    request.headers[ADMIN_WEB_HEADER] === '1' &&
    origin !== undefined &&
    (allowed ?? '').split(',').some((o) => o.trim() !== '' && o.trim() === origin);
  if (!ok) throw new ForbiddenError('This sign-in is only available from the FarmX admin panel');
};

/** Header every cookie request of the vendor portal carries (D-79). */
export const VENDOR_WEB_HEADER = 'x-farmx-vendor';

/** D-79: the same CSRF guard for the vendor portal cookie session (VENDOR_PORTAL_ORIGIN). */
export const requireVendorPortal: preHandlerAsyncHookHandler = async (request) => {
  const { VENDOR_PORTAL_ORIGIN: allowed } = request.diScope.resolve('config');
  const origin = request.headers.origin;
  const ok =
    request.headers[VENDOR_WEB_HEADER] === '1' &&
    origin !== undefined &&
    (allowed ?? '').split(',').some((o) => o.trim() !== '' && o.trim() === origin);
  if (!ok) throw new ForbiddenError('This sign-in is only available from the FarmX vendor portal');
};
