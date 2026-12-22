import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { doctorRead, doctorWrite, staffOf } from '../../middleware/guards.js';
import { ifMatchOf } from '../../middleware/http.js';

import { vetappDocs as D } from './vetapp.docs.js';
import type { Period } from './vetapp.analytics.js';
import type { QuickReply } from './vetapp.types.js';
import * as V from './vetapp.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('vetappService');

interface Id {
  Params: { id: string };
}
interface Farm {
  Params: { farmId: string };
}

/** `/vet/doctor` (D-81): FarmX Vet app screen reads, queue hide, medicines, quick replies. */
export const vetappRoutes: FastifyPluginAsync = async (app) => {
  const get = (
    path: string,
    docs: (typeof D)[keyof typeof D],
    fn: (req: FastifyRequest) => Promise<unknown>,
  ) =>
    app.get(path, { schema: routeDocs(docs), preHandler: doctorRead }, async (req) =>
      ok(await fn(req)),
    );

  get('/app/home', D.home, (req) => svc(req).home(staffOf(req)));
  get('/app/badges', D.badges, (req) => svc(req).badges(staffOf(req)));
  get('/app/config', D.config, (req) => svc(req).appConfig());
  app.get<{ Querystring: { days: Period } }>(
    '/app/analytics',
    { schema: { ...V.analyticsSchema, ...routeDocs(D.analytics) }, preHandler: doctorRead },
    async (req) => ok(await svc(req).analytics(staffOf(req), req.query.days)),
  );
  get('/app/queue', D.queue, (req) => svc(req).queue(staffOf(req)));
  app.post<Id>(
    '/queue/:id/hide',
    { schema: { ...V.idSchema, ...routeDocs(D.hide) }, preHandler: doctorWrite },
    async (req) => ok(await svc(req).hide(staffOf(req), req.params.id)),
  );
  get('/app/consults', D.consults, (req) => svc(req).consults(staffOf(req)));
  app.get<Id>(
    '/app/consults/:id',
    { schema: { ...V.idSchema, ...routeDocs(D.consult) }, preHandler: doctorRead },
    async (req) => ok(await svc(req).consult(staffOf(req), req.params.id)),
  );
  app.get<Id>(
    '/app/consults/:id/workspace',
    { schema: { ...V.idSchema, ...routeDocs(D.workspace) }, preHandler: doctorRead },
    async (req) => ok(await svc(req).workspace(staffOf(req), req.params.id)),
  );
  get('/app/patients', D.patients, (req) => svc(req).patients(staffOf(req)));
  app.get<Farm>(
    '/app/patients/:farmId',
    { schema: { ...V.farmIdSchema, ...routeDocs(D.patient) }, preHandler: doctorRead },
    async (req) => ok(await svc(req).patient(staffOf(req), req.params.farmId)),
  );
  get('/app/chats', D.chats, (req) => svc(req).chats(staffOf(req)));
  app.get<Farm>(
    '/app/chats/:farmId',
    { schema: { ...V.farmIdSchema, ...routeDocs(D.chat) }, preHandler: doctorRead },
    async (req) => ok(await svc(req).chat(staffOf(req), req.params.farmId)),
  );
  get('/app/prescriptions', D.prescriptions, (req) => svc(req).prescriptions(staffOf(req)));
  app.get<Id>(
    '/app/prescriptions/:id',
    { schema: { ...V.idSchema, ...routeDocs(D.prescription) }, preHandler: doctorRead },
    async (req) => ok(await svc(req).prescription(staffOf(req), req.params.id)),
  );
  get('/app/labs', D.labs, (req) => svc(req).labs(staffOf(req)));
  get('/app/outside', D.outside, (req) => svc(req).outside(staffOf(req)));
  get('/medicines', D.medicines, (req) => svc(req).medicines());
  get('/me/quick-replies', D.quickReplies, (req) => svc(req).quickReplies(staffOf(req)));
  app.put<{ Body: { items: QuickReply[] } }>(
    '/me/quick-replies',
    {
      schema: { ...V.quickRepliesSchema, ...routeDocs(D.saveQuickReplies) },
      preHandler: doctorWrite,
    },
    async (req) =>
      ok(await svc(req).saveQuickReplies(staffOf(req), ifMatchOf(req), req.body.items)),
  );
};
