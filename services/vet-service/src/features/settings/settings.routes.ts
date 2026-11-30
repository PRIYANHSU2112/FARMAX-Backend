import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import { globalRead, globalWrite, staffOf } from '../../middleware/guards.js';
import { ifMatchOf } from '../../middleware/http.js';
import { settingsDocs as D } from './settings.docs.js';
import { putSettingSchema } from './settings.validation.js';

/** Admin `/admin/vet/settings` (GLOBAL `vets.configure`). */
export const settingsRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/settings',
    { schema: routeDocs(D.list), preHandler: globalRead('vets.configure') },
    async (req) => ok(await req.diScope.resolve('settingsService').list()),
  );
  app.put<{ Params: { key: string }; Body: { value: unknown } }>(
    '/settings/:key',
    {
      schema: { ...putSettingSchema, ...routeDocs(D.put) },
      preHandler: globalWrite('vets.configure'),
    },
    async (req) =>
      ok(
        await req.diScope
          .resolve('settingsService')
          .put(staffOf(req), req.params.key, ifMatchOf(req), req.body.value),
      ),
  );
};
