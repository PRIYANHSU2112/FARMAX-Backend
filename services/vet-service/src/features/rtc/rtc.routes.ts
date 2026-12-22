import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import {
  doctorWrite,
  farmerOf,
  farmerWrite,
  rateLimit,
  staffOf,
  staffRead,
} from '../../middleware/guards.js';
import { invalid, toDate } from '../../middleware/http.js';
import { rtcDocs as D } from './rtc.docs.js';
import type { Who } from './rtc.service.js';
import type { RtcMode } from './rtc.types.js';
import * as V from './rtc.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('rtcService');

interface Ring {
  Params: { id: string };
  Body: { mode: RtcMode };
}
interface Step {
  Params: { id: string };
  Body: { sessionId: string };
}
interface Report {
  Params: { id: string };
  Body: { setupMs?: number; joinFailures?: number; pstnFallback?: boolean };
}

const DAY_MS = 86_400_000;

/** The same six call routes for both apps; only the guard and who is calling differ. */
const callRoutes =
  (side: 'doctor' | 'farmer'): FastifyPluginAsync =>
  async (app) => {
    const docs = side === 'doctor' ? D.doctor : D.farmer;
    const write = side === 'doctor' ? doctorWrite : farmerWrite;
    const who = (req: FastifyRequest): Who =>
      side === 'doctor'
        ? { kind: 'vet', staff: staffOf(req) }
        : { kind: 'farmer', farmer: farmerOf(req) };
    const userId = (req: FastifyRequest) =>
      side === 'doctor' ? staffOf(req).userId : farmerOf(req).userId;

    app.post<Ring>(
      '/consultations/:id/rtc/ring',
      {
        schema: { ...V.ringSchema, ...routeDocs(docs.ring) },
        preHandler: [...write, rateLimit(`rtc-ring-${side}`, 10, 60)],
      },
      async (req, reply) => {
        reply.code(201);
        return ok(await svc(req).ring(who(req), req.params.id, req.body.mode));
      },
    );
    const step = (path: string, d: typeof docs.join, fn: 'join' | 'renew' | 'leave' | 'decline') =>
      app.post<Step>(
        `/consultations/:id/rtc/${path}`,
        { schema: { ...V.sessionSchema, ...routeDocs(d) }, preHandler: write },
        async (req) => ok(await svc(req)[fn](who(req), req.params.id, req.body.sessionId)),
      );
    step('join', docs.join, 'join');
    step('renew', docs.renew, 'renew');
    step('leave', docs.leave, 'leave');
    step('decline', docs.decline, 'decline');
    app.post<Report>(
      '/rtc/sessions/:id/client-report',
      { schema: { ...V.reportSchema, ...routeDocs(docs.report) }, preHandler: write },
      async (req) => ok(await svc(req).report(userId(req), req.params.id, req.body)),
    );
  };

/** Doctor `/vet/doctor`: the vet app side. */
export const rtcDoctorRoutes = callRoutes('doctor');

/**
 * Farmer app `/vet`: the farmer side + the Agora webhook. The webhook lives in its own
 * encapsulated plugin that parses JSON as a raw Buffer (the signature covers the exact bytes).
 */
export const rtcRoutes: FastifyPluginAsync = async (app) => {
  await app.register(callRoutes('farmer'));
  await app.register(async (raw) => {
    raw.removeContentTypeParser('application/json');
    raw.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body);
    });
    raw.post<{ Body: Buffer }>(
      '/webhooks/rtc',
      {
        schema: routeDocs(D.webhook),
        preHandler: [rateLimit('rtc-webhook', 1200, 60)],
      },
      async (req) => {
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const sig = req.headers['agora-signature-v2'];
        return ok(await svc(req).webhook(body, typeof sig === 'string' ? sig : undefined));
      },
    );
  });
};

/** Admin `/admin/vet`: Live consults. */
export const rtcAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { live: boolean; cursor?: string; limit: number } }>(
    '/rtc/sessions',
    {
      schema: { ...V.adminListSchema, ...routeDocs(D.adminList) },
      preHandler: staffRead('vets.view'),
    },
    async (req) => paginated(await svc(req).adminList(req.query)),
  );
  app.get<{ Querystring: { from?: string; to?: string } }>(
    '/rtc/stats',
    {
      schema: { ...V.adminStatsSchema, ...routeDocs(D.adminStats) },
      preHandler: staffRead('vets.view'),
    },
    async (req) => {
      // Default: the last 7 days, today included.
      const to = new Date(
        toDate(req.query.to ?? new Date().toISOString().slice(0, 10)).getTime() + DAY_MS,
      );
      const from = req.query.from ? toDate(req.query.from) : new Date(to.getTime() - 7 * DAY_MS);
      if (to <= from) throw invalid('query.to', 'must be on or after from');
      if (to.getTime() - from.getTime() > 92 * DAY_MS) throw invalid('query.to', 'at most 92 days');
      return ok(await svc(req).adminStats(from, to));
    },
  );
};
