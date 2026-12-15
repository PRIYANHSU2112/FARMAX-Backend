import Joi from 'joi';

import { ID } from '../../middleware/http.js';
import { INBOX_SUBJECTS } from './portal.setup.js';

const YMD = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).message('must be a date, YYYY-MM-DD');
const PAGE = {
  page: Joi.number().integer().min(1).max(500).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
};

/** D-78 N03 */
export const inboxQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'),
    subject: Joi.string().valid(...INBOX_SUBJECTS),
    ...PAGE,
  }),
};
/** D-78 N24 */
export const integrationsQuery = { querystring: Joi.object({ warehouseId: ID }) };
/** D-78 N25 */
export const auditQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    from: YMD,
    to: YMD,
    entityType: Joi.string().trim().max(30),
    actorId: ID,
    ...PAGE,
  }),
};
