import Joi from 'joi';

import { CATEGORIES, KINDS, PRIORITIES } from '../../domain.js';
import { APP, ID, PAGE, idParams } from '../../middleware/http.js';

const appQuery = Joi.object({ app: APP });

export const listInboxSchema = {
  querystring: Joi.object({
    app: APP,
    unread: Joi.boolean().description('Only unread entries'),
    category: Joi.string().valid(...CATEGORIES),
    warehouseId: ID.description('Only this warehouse (warehouse panel)'),
    kind: Joi.string()
      .valid(...KINDS)
      .description('Tab: ALERT, ANNOUNCEMENT or INFO'),
    priority: Joi.string().valid(...PRIORITIES),
    tag: Joi.string().trim().max(40).example('COLD_CHAIN'),
    archived: Joi.boolean().description('Only read entries'),
    sort: Joi.string().valid('newest', 'critical_first').default('newest'),
    ...PAGE,
  }).oxor('unread', 'archived'),
};

export const appOnlySchema = { querystring: appQuery };

export const unreadCountSchema = {
  querystring: Joi.object({ app: APP, warehouseId: ID.description('Only this warehouse') }),
};

export const inboxItemSchema = { ...idParams, querystring: appQuery };

export const readAllSchema = {
  body: Joi.object({
    app: APP,
    before: Joi.date()
      .iso()
      .description(
        'Only entries created up to this instant (use the newest `createdAt` the user saw, so entries arriving meanwhile stay unread). Default: now.',
      ),
  }).default({}),
};

export const streamSchema = { querystring: appQuery };

export { ID };
