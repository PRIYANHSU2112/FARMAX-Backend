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
import { INVOICE_KINDS } from './invoices.validation.js';

export const invoiceSchema = Joi.object({
  id: Joi.string().guid(),
  number: Joi.string().example('ADV/2026-27/000123'),
  kind: Joi.string()
    .valid(...INVOICE_KINDS)
    .description('Vouchers: GST at a wallet top-up, and its return with a wallet refund'),
  fy: Joi.string().example('2026-27'),
  advertiserId: Joi.string().guid(),
  bookingId: Joi.string().guid().allow(null).description('null on vouchers'),
  invoiceId: Joi.string().guid().allow(null).description('CREDIT_NOTE: the invoice it lowers'),
  paymentId: Joi.string().guid().allow(null).description('RECEIPT_VOUCHER: the top-up'),
  adjustmentId: Joi.string().guid().allow(null).description('REFUND_VOUCHER: the wallet refund'),
  issuedAt: Joi.date().iso(),
  buyer: Joi.object({
    legalName: Joi.string(),
    gstin: Joi.string().allow(null),
    stateCode: Joi.string(),
    address: Joi.object(),
  }),
  placeOfSupply: Joi.string(),
  sac: Joi.string().example('998365'),
  lines: Joi.array().items(
    Joi.object({ label: Joi.string(), quantity: Joi.number(), amountPaise: Joi.number() }),
  ),
  subtotal: MONEY,
  discount: MONEY,
  taxable: MONEY,
  cgst: MONEY,
  sgst: MONEY,
  igst: MONEY,
  total: MONEY,
  totalPaise: Joi.number().integer(),
  gstPaidBefore: MONEY.description(
    'GST that top-ups already paid: used by an INVOICE, given back to the wallet by a CREDIT_NOTE',
  ),
  credited: MONEY.description('INVOICE: total of its credit notes'),
  reason: Joi.string().allow(null),
}).meta({ className: 'AdInvoice' });

export const invoiceExample = {
  id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9c01',
  number: 'ADV/2026-27/000123',
  kind: 'INVOICE',
  fy: '2026-27',
  advertiserId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d7a01',
  bookingId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9b01',
  invoiceId: null,
  paymentId: null,
  adjustmentId: null,
  issuedAt: '2026-12-07T06:10:00.000Z',
  buyer: {
    legalName: 'Godavari Biologicals Private Limited',
    gstin: '37AABCG1234F1Z5',
    stateCode: '37',
    address: { line1: 'Plot 7, APIIC Industrial Park', city: 'Rajahmundry', pinCode: '533103' },
  },
  placeOfSupply: '37',
  sac: '998365',
  lines: [{ label: 'Home hero · 12 mandals', quantity: 10, amountPaise: 1_556_800 }],
  subtotal: '15568.00',
  discount: '0.00',
  taxable: '15568.00',
  cgst: '1401.00',
  sgst: '1401.00',
  igst: '0.00',
  total: '18370.00',
  totalPaise: 1_837_000,
  gstPaidBefore: '0.00',
  credited: '0.00',
  reason: null,
};

const PDF = {
  status: 200 as const,
  description: 'The PDF file (`application/pdf`, inline; filename = the number)',
  headers: {
    'Content-Type': { description: 'application/pdf', schema: { type: 'string' as const } },
  },
};

export const INVOICE_DOCS = {
  vendorPdf: {
    tag: VENDOR_ADS_TAG,
    summary: 'Download my tax invoice / credit note (PDF)',
    description: 'Rendered from the stored document. Another advertiser’s document → 404.',
    auth: AUTH_VENDOR,
    permission: 'vendor_ads.view',
    headers: ADVERTISER_HEADER,
    success: PDF,
    errors: [404],
  },
  list: {
    tag: ADMIN_ADS_MONEY_TAG,
    summary: 'GST register of ad invoices, credit notes and vouchers',
    description:
      'Issue time in `[from, to)` (≤ 366 days), newest first. Narrow by `kind`, `advertiserId` or `bookingId`.',
    auth: AUTH_ADMIN,
    permission: 'ads.view',
    success: {
      status: 200,
      description: 'Documents',
      data: Joi.array().items(invoiceSchema),
      paginated: true,
      example: page([invoiceExample]),
    },
    errors: [422],
  },
  get: {
    tag: ADMIN_ADS_MONEY_TAG,
    summary: 'One ad invoice or credit note',
    auth: AUTH_ADMIN,
    permission: 'ads.view',
    success: {
      status: 200,
      description: 'Document',
      data: invoiceSchema,
      example: ok(invoiceExample),
    },
    errors: [404],
  },
  registerCsv: {
    tag: ADMIN_ADS_MONEY_TAG,
    summary: 'GST register (CSV)',
    description:
      'Every invoice, credit note and voucher issued in `[from, to)` (≤ 366 days) in issue order: number, type, IST date, FY, buyer and GSTIN, place of supply, SAC, original invoice (credit notes), taxable, CGST, SGST, IGST, total, reason. UTF-8 with BOM (opens in Excel). The export is audited.',
    auth: AUTH_ADMIN,
    permission: 'ads.view',
    success: {
      status: 200 as const,
      description: 'The CSV file (attachment)',
      headers: {
        'Content-Type': {
          description: 'text/csv; charset=utf-8',
          schema: { type: 'string' as const },
        },
      },
    },
  },
  pdf: {
    tag: ADMIN_ADS_MONEY_TAG,
    summary: 'Download an ad invoice / credit note (PDF)',
    auth: AUTH_ADMIN,
    permission: 'ads.view',
    success: PDF,
    errors: [404],
  },
} satisfies Record<string, RouteDocs>;
