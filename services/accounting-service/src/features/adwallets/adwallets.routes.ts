import { paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import { docOf, id, paise } from '../../docs/shared.js';
import { admin } from '../../middleware/guards.js';
import { ID, LIMIT } from '../../middleware/http.js';

/** An ad wallet as ads-service keeps it. */
export interface AdWalletRow {
  advertiserId: string;
  /** null = an advertiser that sells nothing through us. */
  vendorId: string | null;
  name: string;
  gstin: string | null;
  /** Paid money in the wallet, with the GST that was paid on it. */
  cashPaise: number;
  taxPaidPaise: number;
  bonusPaise: number;
  /** Promised back, not sent yet (without GST). */
  refundsPaise: number;
  payoutsPaise: number;
}

const V = { list: { querystring: Joi.object({ cursor: ID, limit: LIMIT }) } };
const D = docOf(
  'Ad wallets: the money of each advertiser',
  'Live from ads-service, next to the balance in the books. Values are without the GST a top-up paid. Bonus credit is a gift, not money: it never enters the books and is never paid back. A difference that stays for more than an hour needs the technical team.',
  'accounting.view',
  Joi.object({
    id: id.description('advertiser'),
    vendorId: id.allow(null),
    name: Joi.string(),
    gstin: Joi.string().allow(null),
    walletPaise: paise.description('paid in and not used'),
    onTheWayPaise: paise.description('part of it that is being paid back'),
    ledgerPaise: paise.description('what the books say we owe'),
    differencePaise: paise,
    bonusPaise: paise.description('bonus credit, not in the books'),
  }).meta({ className: 'AccountingAdWallet' }),
  { paginated: true },
);

export const adWalletsRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { cursor?: string; limit: number } }>(
    '/ad-wallets',
    { schema: { ...V.list, ...routeDocs(D) }, preHandler: admin('accounting.view') },
    async (req) => {
      const { cursor, limit } = req.query;
      const { upstreams, ledgerRepository } = req.diScope.cradle;
      const { items, nextCursor } = await upstreams.feed<AdWalletRow>(
        'ads',
        '/internal/ads/accounting/wallets',
        cursor ?? null,
        limit,
      );
      const booked = await ledgerRepository.owedTo(
        'AD_WALLET',
        items.map((w) => w.vendorId ?? w.advertiserId),
      );
      return paginated({
        items: items.map((w) => {
          const onTheWayPaise = w.refundsPaise + w.payoutsPaise;
          const walletPaise = w.cashPaise - w.taxPaidPaise + onTheWayPaise;
          const ledgerPaise = booked.get(w.vendorId ?? w.advertiserId) ?? 0;
          return {
            id: w.advertiserId,
            vendorId: w.vendorId,
            name: w.name,
            gstin: w.gstin,
            walletPaise,
            onTheWayPaise,
            ledgerPaise,
            differencePaise: ledgerPaise - walletPaise,
            bonusPaise: w.bonusPaise,
          };
        }),
        // The feed always answers with the place it stopped at.
        nextCursor: items.length < limit ? null : nextCursor,
        limit,
      });
    },
  );
};
