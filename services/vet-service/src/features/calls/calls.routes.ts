import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import Joi from 'joi';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import type { TelephonyEvent } from '../../adapters/telephony.js';
import { doctorWrite, farmerOf, farmerWrite, rateLimit, staffOf } from '../../middleware/guards.js';
import { idParams } from '../../middleware/http.js';
import { callsDocs as D } from './calls.docs.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('callsService');

interface Id {
  Params: { id: string };
}

const webhookSchema = {
  body: Joi.object({
    callId: Joi.string().trim().min(3).max(80).required(),
    event: Joi.string()
      .valid('RINGING', 'ANSWERED', 'COMPLETED', 'NO_ANSWER', 'BUSY', 'FAILED')
      .required(),
    occurredAt: Joi.string().isoDate().required(),
    durationSec: Joi.number().integer().min(0).max(86_400),
    reason: Joi.string().max(300),
  }),
};

/** Farmer app `/vet`: "Call me" + the vendor webhook (public, signed). */
export const callsRoutes: FastifyPluginAsync = async (app) => {
  app.post<Id>(
    '/consultations/:id/call-me',
    {
      schema: { ...idParams, ...routeDocs(D.callMe) },
      preHandler: [...farmerWrite, rateLimit('call-me', 10, 60)],
    },
    async (req, reply) => {
      reply.code(201);
      return ok(await svc(req).callMe(farmerOf(req), req.params.id));
    },
  );
  app.post<{ Body: TelephonyEvent }>(
    '/webhooks/telephony',
    {
      schema: { ...webhookSchema, ...routeDocs(D.webhook) },
      preHandler: [rateLimit('telephony-webhook', 600, 60)],
    },
    async (req) => {
      const sig = req.headers['x-telephony-signature'];
      return ok(await svc(req).webhook(req.body, typeof sig === 'string' ? sig : undefined));
    },
  );
};

/** Doctor panel `/vet/doctor`: call the farmer. */
export const callsDoctorRoutes: FastifyPluginAsync = async (app) => {
  app.post<Id>(
    '/consultations/:id/call',
    { schema: { ...idParams, ...routeDocs(D.vetCall) }, preHandler: doctorWrite },
    async (req, reply) => {
      reply.code(201);
      return ok(await svc(req).vetCall(staffOf(req), req.params.id));
    },
  );
};
