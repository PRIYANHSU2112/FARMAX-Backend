import { DECISION_KINDS, DECISION_STATUSES } from './release.types.js';
import Joi from 'joi';

import { ID, RECEIPT, REASON, VERSION, idParams, PAGE } from '../../middleware/http.js';

const batchParams = { params: Joi.object({ batchId: ID.required() }) };

export const releaseCheckSchema = batchParams;
export const decisionsListSchema = batchParams;
export const decideSchema = {
  ...batchParams,
  body: Joi.object({
    kind: Joi.string().valid('RELEASE', 'QUARANTINE', 'RECALL').required(),
    remarks: REASON.required(),
    evidence: Joi.array().items(RECEIPT).max(10),
    expectedVersion: VERSION.required(),
    investigationRef: Joi.string()
      .trim()
      .pattern(/^QI-\d{4}-\d{4,}$/)
      .when('kind', { is: 'RELEASE', otherwise: Joi.forbidden() })
      .messages({ 'string.pattern.base': 'must be an investigation number, e.g. QI-2612-0001' }),
  }),
};

// ── D-77 W14.06 / W14.11 recall cases ──
export const recallsQuery = {
  querystring: Joi.object({
    status: Joi.string().valid('PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'CLOSED'),
    batchId: ID,
    ...PAGE,
    cursor: ID,
  }),
};
export const recallCreate = {
  body: Joi.object({
    batchId: ID.required(),
    reason: REASON.required(),
    evidence: Joi.array().items(RECEIPT).max(10),
  }),
};
export const recallApprove = { ...idParams, body: Joi.object({ expectedVersion: VERSION.required(), note: REASON }) };
export const recallReason = { ...idParams, body: Joi.object({ expectedVersion: VERSION.required(), reason: REASON.required() }) };
export const recallClose = {
  ...idParams,
  body: Joi.object({ expectedVersion: VERSION.required(), note: REASON.description('Required while some buyers have not acknowledged') }),
};
export const recallId = idParams;
export const decisionSearchSchema = {
  querystring: Joi.object({
    kind: Joi.string().valid(...DECISION_KINDS),
    status: Joi.string().valid(...DECISION_STATUSES),
    batchId: ID,
    ...PAGE,
    cursor: ID,
  }),
};
export const decisionSchema = idParams;
