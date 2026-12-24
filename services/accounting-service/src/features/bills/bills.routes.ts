import { paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import { day, docOf, id, paise } from '../../docs/shared.js';
import { admin, adminWrite, callerOf } from '../../middleware/guards.js';
import { DAY, ID, LIMIT, PAGE, PAISE, SEARCH, idParams } from '../../middleware/http.js';
import { requireIdempotencyKey, sendIdempotent } from '../../middleware/idempotency.js';
import { voucherDoc } from '../vouchers/index.js';
import { type ExpenseBillInput, type ProviderBillInput, TDS_NATURES } from './bills.service.js';

const BILL_NO = Joi.string().trim().min(1).max(40);
const NOTE = Joi.string().trim().min(5).max(500).allow(null);
/** 0 is allowed: no GST on a line. */
const GST = Joi.number().integer().min(0).max(1_000_000_000_000);
const RECEIPT = Joi.string().max(4_000);

const V = {
  expense: {
    body: Joi.object({
      partyId: ID.required(),
      billNo: BILL_NO.required(),
      billDate: DAY.required(),
      dueOn: DAY.allow(null),
      warehouseId: ID.allow(null),
      lines: Joi.array()
        .items(
          Joi.object({
            accountId: ID.required(),
            description: Joi.string().trim().min(2).max(200).required(),
            warehouseId: ID.allow(null),
            amountPaise: PAISE.required(),
            gstPaise: GST,
            noCredit: Joi.boolean(),
          }),
        )
        .min(1)
        .max(50)
        .required(),
      totalPaise: PAISE.required(),
      reverseCharge: Joi.boolean(),
      tdsNature: Joi.string()
        .valid(...TDS_NATURES)
        .allow(null),
      tdsBps: Joi.number()
        .integer()
        .min(0)
        .max(3_000)
        .allow(null)
        .when('tdsNature', {
          is: Joi.valid(...TDS_NATURES).required(),
          then: Joi.number().min(1).required(),
          otherwise: Joi.valid(0, null),
        }),
      receipts: Joi.array().items(RECEIPT).min(1).max(5).required(),
      note: NOTE,
    }),
  },
  providers: { querystring: Joi.object({ ...PAGE, q: SEARCH }) },
  services: {
    ...idParams,
    querystring: Joi.object({
      upTo: DAY,
      cursor: ID,
      limit: LIMIT,
    }),
  },
  provider: {
    body: Joi.object({
      partyId: ID.required(),
      upTo: DAY.required(),
      billNo: BILL_NO.allow(null),
      billDate: DAY.allow(null),
      dueOn: DAY.allow(null),
      valuePaise: PAISE.allow(null),
      gstPaise: GST,
      receipts: Joi.array().items(RECEIPT).max(5),
      note: NOTE,
    }),
  },
};

const D = {
  expense: docOf(
    'Enter an expense bill',
    'Rent, power, fuel, repairs …: the bill with its scan (`receipts` from media-service, purpose `vendor_document`). Waits for a second person; approved, it is an open bill to pay. Input GST waits for GSTR-2B unless `noCredit`. TDS is taken on the value before GST. 409 `SAME_BILL` (the number was entered already this year), `REVERSE_CHARGE_OFF`. Approve, reject, cancel or take back: the voucher routes.',
    'accounting.manage',
    voucherDoc,
    {
      status: 201,
      write: true,
      requestExample: {
        partyId: '0190a1b2-0000-7000-8000-000000000001',
        billNo: 'APSPDCL/88213',
        billDate: '2026-12-20',
        dueOn: '2027-01-05',
        lines: [
          {
            accountId: '0190a1b2-0000-7000-8000-000000000002',
            description: 'Power, Nuzvid depot, November',
            amountPaise: 1245000,
          },
        ],
        totalPaise: 1245000,
        receipts: ['<receipt>'],
      },
    },
  ),
  providers: docOf(
    'Vets and labs: what we owe them',
    'Newest first. The fee of a service is owed from the day it was given; a bill collects them, a payment pays the bill.',
    'accounting.view',
    Joi.object({
      id: id.description('party'),
      refId: id.allow(null).description('vet or lab in vet-service'),
      name: Joi.string(),
      gstin: Joi.string().allow(null),
      active: Joi.boolean(),
      owedPaise: paise.description('all we owe'),
      unbilledPaise: paise.description('earned, on no approved bill yet'),
      onBillsPaise: paise.description('on approved bills, no payment made for it'),
      onTheWayPaise: paise.description('in a payment that waits for approval or for the bank'),
    }).meta({ className: 'AccountingProvider' }),
    { paginated: true },
  ),
  services: docOf(
    'Finished services of a vet or lab without a bill',
    'Oldest first. `upTo` = finished on or before this day.',
    'accounting.view',
    Joi.object({
      id,
      serviceId: id.description(
        'consultation or lab booking; details: `GET /documents/SERVICE_FEE/{serviceId}`',
      ),
      no: Joi.string(),
      day,
      text: Joi.string(),
      amountPaise: paise,
    }).meta({ className: 'AccountingUnbilledService' }),
    { paginated: true },
  ),
  provider: docOf(
    'Make the bill of a vet or lab',
    'Takes every finished service up to a day that has no bill yet (500 at most). Without `valuePaise` it is our own amount; their own paper may differ and may charge GST. TDS follows the accounting rules: nothing up to the yearly limit, then on the fees of the whole year. Waits for a second person. 409 `NOTHING_TO_BILL`, `SAME_BILL`.',
    'accounting.manage',
    voucherDoc,
    {
      status: 201,
      write: true,
      requestExample: {
        partyId: '0190a1b2-0000-7000-8000-000000000001',
        upTo: '2026-12-31',
        dueOn: '2027-01-07',
      },
    },
  ),
};

export const billsRoutes: FastifyPluginAsync = async (app) => {
  const view = admin('accounting.view');
  const manage = [...adminWrite('accounting.manage'), requireIdempotencyKey];

  app.post<{ Body: ExpenseBillInput }>(
    '/expense-bills',
    { schema: { ...V.expense, ...routeDocs(D.expense) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'expense-bill.create', 201, () =>
        req.diScope.cradle.billsService.expense(callerOf(req), req.body),
      ),
  );
  app.get<{ Querystring: { q?: string; cursor?: string; limit: number } }>(
    '/providers',
    { schema: { ...V.providers, ...routeDocs(D.providers) }, preHandler: view },
    async (req) => paginated(await req.diScope.cradle.billsService.providers(req.query)),
  );
  app.get<{
    Params: { id: string };
    Querystring: { upTo?: string; cursor?: string; limit: number };
  }>(
    '/providers/:id/services',
    { schema: { ...V.services, ...routeDocs(D.services) }, preHandler: view },
    async (req) =>
      paginated(await req.diScope.cradle.billsService.services(req.params.id, req.query)),
  );
  app.post<{ Body: ProviderBillInput }>(
    '/provider-bills',
    { schema: { ...V.provider, ...routeDocs(D.provider) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'provider-bill.create', 201, () =>
        req.diScope.cradle.billsService.provider(callerOf(req), req.body),
      ),
  );
};
