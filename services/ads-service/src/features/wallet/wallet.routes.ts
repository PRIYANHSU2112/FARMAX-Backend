import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { admin, vendor, vendorOf } from '../../middleware/guards.js';
import { WALLET_DOCS } from './wallet.docs.js';
import { advertiserLedgerSchema, pageSchema } from './wallet.validation.js';

interface Page {
  cursor?: string;
  limit: number;
}
const svc = (req: FastifyRequest) => req.diScope.resolve('walletService');

/** Mounted at `/vendor/ads/wallet` (gateway `/v1/vendor/ads/wallet`). */
export const walletVendorRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/',
    { schema: routeDocs(WALLET_DOCS.vendorWallet), preHandler: vendor('vendor_ads.view') },
    async (req) => ok(await svc(req).view(vendorOf(req).advertiserId)),
  );
  app.get<{ Querystring: Page }>(
    '/ledger',
    {
      schema: { ...pageSchema, ...routeDocs(WALLET_DOCS.vendorLedger) },
      preHandler: vendor('vendor_ads.view'),
    },
    async (req) => paginated(await svc(req).ledger(vendorOf(req).advertiserId, req.query)),
  );
};

/** Mounted at `/admin/ads/wallets`. Staff. */
export const walletAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: Page }>(
    '/',
    { schema: { ...pageSchema, ...routeDocs(WALLET_DOCS.list) }, preHandler: admin('ads.view') },
    async (req) => paginated(await svc(req).list(req.query)),
  );
  app.get<{ Params: { advertiserId: string }; Querystring: Page }>(
    '/:advertiserId/ledger',
    {
      schema: { ...advertiserLedgerSchema, ...routeDocs(WALLET_DOCS.ledger) },
      preHandler: admin('ads.view'),
    },
    async (req) => paginated(await svc(req).ledger(req.params.advertiserId, req.query)),
  );
};
