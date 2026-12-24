import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';

import { admin, vendor, vendorOf } from '../../middleware/guards.js';
import { actorOf } from '../audit/index.js';
import { INVOICE_DOCS } from './invoices.docs.js';
import type { InvoiceView } from './invoices.service.js';
import { invoiceIdSchema, listInvoicesSchema, registerCsvSchema } from './invoices.validation.js';

const sendPdf = (reply: FastifyReply, file: { number: string; bytes: Buffer }) =>
  reply
    .header('content-type', 'application/pdf')
    .header('content-disposition', `inline; filename="${file.number.replaceAll('/', '-')}.pdf"`)
    .header('cache-control', 'private, no-store')
    .send(file.bytes);

/** Mounted at `/vendor/ads/invoices`. */
export const invoicesVendorRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Params: { id: string } }>(
    '/:id/pdf',
    {
      schema: { ...invoiceIdSchema, ...routeDocs(INVOICE_DOCS.vendorPdf) },
      preHandler: vendor('vendor_ads.view'),
    },
    async (req, reply) =>
      sendPdf(
        reply,
        await req.diScope.resolve('invoicesService').pdf(req.params.id, vendorOf(req).advertiserId),
      ),
  );
};

/** Mounted at `/admin/ads/invoices`. Staff. */
export const invoicesAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{
    Querystring: {
      from: Date;
      to: Date;
      kind?: InvoiceView['kind'];
      advertiserId?: string;
      bookingId?: string;
      cursor?: string;
      limit: number;
    };
  }>(
    '/',
    {
      schema: { ...listInvoicesSchema, ...routeDocs(INVOICE_DOCS.list) },
      preHandler: admin('ads.view'),
    },
    async (req) => paginated(await req.diScope.resolve('invoicesService').list(req.query)),
  );
  app.get<{ Querystring: { from: Date; to: Date } }>(
    '/export.csv',
    {
      schema: { ...registerCsvSchema, ...routeDocs(INVOICE_DOCS.registerCsv) },
      preHandler: admin('ads.view'),
    },
    async (req, reply) => {
      const csv = await req.diScope
        .resolve('invoicesService')
        .registerCsv(actorOf(req), req.query.from, req.query.to);
      const name = `ad-gst-register_${req.query.from.toISOString().slice(0, 10)}_${req.query.to.toISOString().slice(0, 10)}.csv`;
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="${name}"`)
        .header('cache-control', 'private, no-store')
        .send(csv);
    },
  );
  app.get<{ Params: { id: string } }>(
    '/:id',
    {
      schema: { ...invoiceIdSchema, ...routeDocs(INVOICE_DOCS.get) },
      preHandler: admin('ads.view'),
    },
    async (req) => ok(await req.diScope.resolve('invoicesService').get(req.params.id)),
  );
  app.get<{ Params: { id: string } }>(
    '/:id/pdf',
    {
      schema: { ...invoiceIdSchema, ...routeDocs(INVOICE_DOCS.pdf) },
      preHandler: admin('ads.view'),
    },
    async (req, reply) =>
      sendPdf(reply, await req.diScope.resolve('invoicesService').pdf(req.params.id)),
  );
};
