import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import {
  ADMIN_ADS_MONEY_TAG,
  ADVERTISER_HEADER,
  AUTH_ADMIN,
  AUTH_VENDOR,
  MONEY,
  VENDOR_ADS_TAG,
  ok,
  page,
} from '../../docs/shared.js';

const walletSchema = Joi.object({
  advertiserId: Joi.string().guid(),
  cash: MONEY,
  cashPaise: Joi.number().integer(),
  bonus: MONEY,
  bonusPaise: Joi.number().integer(),
  taxPaid: MONEY.description('Part of `cash`: GST already paid on top-ups (receipt vouchers)'),
  closed: Joi.boolean(),
  closedAt: Joi.date().iso().allow(null),
  updatedAt: Joi.date().iso().allow(null),
}).meta({ className: 'AdWallet' });

const entrySchema = Joi.object({
  id: Joi.string().guid(),
  kind: Joi.string().valid(
    'TOP_UP',
    'BONUS',
    'BOOKING',
    'REFUND',
    'CREDIT',
    'RELEASE',
    'PAYOUT',
    'BONUS_FORFEITED',
  ),
  bucket: Joi.string().valid('CASH', 'BONUS'),
  amount: MONEY.description('Signed: + in, − out'),
  cashAfter: MONEY,
  bonusAfter: MONEY,
  taxPaid: MONEY.description('GST already paid inside the amount, signed like it'),
  bookingId: Joi.string().guid().allow(null),
  paymentId: Joi.string().guid().allow(null),
  invoiceId: Joi.string().guid().allow(null),
  adjustmentId: Joi.string().guid().allow(null),
  reason: Joi.string().allow(null),
  createdBy: Joi.string().guid().allow(null),
  createdAt: Joi.date().iso(),
}).meta({ className: 'AdWalletEntry' });

const wallet = {
  advertiserId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d7a01',
  cash: '81630.00',
  cashPaise: 8_163_000,
  bonus: '5000.00',
  bonusPaise: 500_000,
  taxPaid: '0.00',
  closed: false,
  closedAt: null,
  updatedAt: '2026-12-07T06:10:00.000Z',
};

const entry = {
  id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9e01',
  kind: 'BOOKING',
  bucket: 'CASH',
  amount: '-18370.00',
  cashAfter: '81630.00',
  bonusAfter: '5000.00',
  taxPaid: '0.00',
  bookingId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9b01',
  paymentId: null,
  invoiceId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9c01',
  adjustmentId: null,
  reason: null,
  createdBy: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d5e41',
  createdAt: '2026-12-07T06:10:00.000Z',
};

export const WALLET_DOCS = {
  vendorWallet: {
    tag: VENDOR_ADS_TAG,
    summary: 'My ad wallet',
    description:
      'Cash (top-ups, refunds, credits) and bonus (top-up bonus: a discount before GST, never paid out).',
    auth: AUTH_VENDOR,
    permission: 'vendor_ads.view',
    headers: ADVERTISER_HEADER,
    success: { status: 200, description: 'Wallet', data: walletSchema, example: ok(wallet) },
  },
  vendorLedger: {
    tag: VENDOR_ADS_TAG,
    summary: 'My ad wallet ledger',
    description: 'Newest first; every entry shows the balances after it.',
    auth: AUTH_VENDOR,
    permission: 'vendor_ads.view',
    headers: ADVERTISER_HEADER,
    success: {
      status: 200,
      description: 'Entries',
      data: Joi.array().items(entrySchema),
      paginated: true,
      example: page([entry]),
    },
  },
  list: {
    tag: ADMIN_ADS_MONEY_TAG,
    summary: 'List ad wallets',
    description: 'One row per advertiser that ever had a wallet: balances now.',
    auth: AUTH_ADMIN,
    permission: 'ads.view',
    success: {
      status: 200,
      description: 'Wallets',
      data: Joi.array().items(walletSchema.keys({ id: Joi.string().guid() })),
      paginated: true,
      example: page([{ ...wallet, id: wallet.advertiserId }]),
    },
  },
  ledger: {
    tag: ADMIN_ADS_MONEY_TAG,
    summary: 'Ledger of one ad wallet',
    auth: AUTH_ADMIN,
    permission: 'ads.view',
    success: {
      status: 200,
      description: 'Entries',
      data: Joi.array().items(entrySchema),
      paginated: true,
      example: page([entry]),
    },
  },
} satisfies Record<string, RouteDocs>;
