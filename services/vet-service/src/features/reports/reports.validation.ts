import Joi from 'joi';

import { DATE, ID } from '../../middleware/http.js';

const PERIOD = { from: DATE.required(), to: DATE.required() };

export const periodSchema = { querystring: Joi.object(PERIOD) };

export const myStatsSchema = { querystring: Joi.object({ from: DATE, to: DATE }) };

export const feeStatementSchema = { querystring: Joi.object({ vetId: ID.required(), ...PERIOD }) };
