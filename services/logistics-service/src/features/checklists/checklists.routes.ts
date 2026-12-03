import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import { callerOf, globalRead, globalWrite } from '../../middleware/guards.js';
import { checklistsDocs as D } from './checklists.docs.js';
import type { ChecklistItem } from './checklists.rules.js';
import { templateCreate, templatePatch, templatesQuery } from './checklists.validation.js';

const KEY = 'logistics.settings_manage';

/** `/admin/logistics/checklist-templates` (GLOBAL masters). */
export const checklistsRoutes: FastifyPluginAsync = async (app) => {
  const service = () => app.diContainer.resolve('checklistsService');
  app.get<{ Querystring: { status?: string } }>(
    '/checklist-templates',
    { schema: { ...templatesQuery, ...routeDocs(D.list) }, preHandler: globalRead(KEY) },
    async (req) => ok(await service().list(req.query.status)),
  );
  app.post<{
    Body: { code: string; name: string; appliesTo: 'ALL' | 'REFRIGERATED'; items: ChecklistItem[] };
  }>(
    '/checklist-templates',
    { schema: { ...templateCreate, ...routeDocs(D.create) }, preHandler: globalWrite(KEY) },
    async (req, reply) => reply.code(201).send(ok(await service().create(callerOf(req), req.body))),
  );
  app.patch<{
    Params: { id: string };
    Body: {
      name?: string;
      items?: ChecklistItem[];
      status?: 'ACTIVE' | 'RETIRED';
      expectedVersion: number;
      reason: string;
    };
  }>(
    '/checklist-templates/:id',
    { schema: { ...templatePatch, ...routeDocs(D.update) }, preHandler: globalWrite(KEY) },
    async (req) => ok(await service().update(callerOf(req), req.params.id, req.body)),
  );
};
