import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { globalWrite, staffOf, staffRead } from '../../middleware/guards.js';
import { ifMatchOf } from '../../middleware/http.js';
import { optionsDocs as D } from './options.docs.js';
import type { OptionInput, OptionKind, OptionUpdate } from './options.types.js';
import * as V from './options.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('optionsService');

/** Admin `/admin/vet/options`: read with `vets.view`, change with GLOBAL `vets.configure`. */
export const optionsRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { kind?: OptionKind } }>(
    '/options',
    {
      schema: { ...V.listOptionsSchema, ...routeDocs(D.list) },
      preHandler: staffRead('vets.view'),
    },
    async (req) => ok(await svc(req).list(req.query.kind)),
  );
  app.post<{ Body: OptionInput }>(
    '/options',
    {
      schema: { ...V.createOptionSchema, ...routeDocs(D.create) },
      preHandler: globalWrite('vets.configure'),
    },
    async (req, reply) => reply.code(201).send(ok(await svc(req).create(staffOf(req), req.body))),
  );
  app.patch<{ Params: { id: string }; Body: OptionUpdate }>(
    '/options/:id',
    {
      schema: { ...V.updateOptionSchema, ...routeDocs(D.update) },
      preHandler: globalWrite('vets.configure'),
    },
    async (req) => ok(await svc(req).update(staffOf(req), req.params.id, ifMatchOf(req), req.body)),
  );
};
