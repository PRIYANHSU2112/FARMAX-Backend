import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import { callerOf, globalRead, globalWrite } from '../../middleware/guards.js';
import { settingsDocs as D } from './settings.docs.js';
import type { SettingKey } from './settings.rules.js';
import { settingPatch } from './settings.validation.js';

/** `/admin/logistics/settings` (GLOBAL `logistics.settings_manage`). */
export const settingsRoutes: FastifyPluginAsync = async (app) => {
  const service = () => app.diContainer.resolve('settingsService');
  app.get(
    '/settings',
    { schema: routeDocs(D.list), preHandler: globalRead('logistics.settings_manage') },
    async () => ok(await service().list()),
  );
  app.patch<{
    Params: { key: SettingKey };
    Body: { value: unknown; expectedVersion: number; reason: string };
  }>(
    '/settings/:key',
    {
      schema: { ...settingPatch, ...routeDocs(D.update) },
      preHandler: globalWrite('logistics.settings_manage'),
    },
    async (req) => ok(await service().update(callerOf(req), req.params.key, req.body)),
  );
};
