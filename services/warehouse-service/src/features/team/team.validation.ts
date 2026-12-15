import Joi from 'joi';

import { ID, REASON, VERSION } from '../../middleware/http.js';
import { TEAM_TASK_PRIORITIES, TEAM_TASK_STATUSES, TEAM_TASK_TYPES, WORK_AREAS } from './team.types.js';

const wh = { id: ID.required() };
const member = { ...wh, userId: ID.required() };
const PHONE = Joi.string()
  .trim()
  .pattern(/^(\+91)?[6-9]\d{9}$/)
  .messages({ 'string.pattern.base': 'must be a 10-digit mobile number' });
const AREAS = Joi.array()
  .items(Joi.string().valid(...WORK_AREAS))
  .unique()
  .description('Empty = all areas');

export const teamSchema = { params: Joi.object(wh) };
export const memberParams = { params: Joi.object(member) };

export const addSchema = {
  params: Joi.object(wh),
  body: Joi.object({
    fullName: Joi.string().trim().min(2).max(120).required(),
    email: Joi.string().trim().lowercase().email().max(254).required(),
    phone: PHONE.allow(null),
    roleId: ID.required().description(
      'A warehouse role template (GET /admin/warehouses/team/roles)',
    ),
    workAreas: AREAS,
    shiftId: ID.allow(null),
    jobTitle: Joi.string().trim().max(80).allow(null, ''),
  }),
};

export const updateSchema = {
  params: Joi.object(member),
  body: Joi.object({
    phone: PHONE.allow(null),
    workAreas: AREAS,
    shiftId: ID.allow(null),
    jobTitle: Joi.string().trim().max(80).allow(null, ''),
    roleId: ID,
    reason: REASON,
  }).or('phone', 'workAreas', 'shiftId', 'roleId', 'jobTitle'),
};

export const removeSchema = {
  params: Joi.object(member),
  body: Joi.object({ reason: REASON.required() }),
};

export const documentSchema = {
  params: Joi.object(member),
  body: Joi.object({
    docType: Joi.string().valid('ID_PROOF', 'ADDRESS_PROOF', 'PHOTO').required(),
    receipt: Joi.string()
      .max(2048)
      .required()
      .description('`receipt` from media-service POST /v1/upload?purpose=staff_document'),
  }),
};

// ── D-78 N01 / N02 / D12 ──
const ITEMS = Joi.array()
  .items(Joi.object({ label: Joi.string().trim().min(1).max(120).required(), qty: Joi.number().integer().min(0).allow(null), done: Joi.boolean() }))
  .max(50);
const IDEMPOTENCY = Joi.object({ 'idempotency-key': Joi.string().trim().min(8).max(64).required() }).unknown(true);
const PRIORITY = Joi.string().valid(...TEAM_TASK_PRIORITIES);

export const summaryQuery = { querystring: Joi.object({ warehouseId: ID.required() }) };
export const tasksQuery = {
  querystring: Joi.object({
    warehouseId: ID.required(),
    status: Joi.string().valid(...TEAM_TASK_STATUSES),
    type: Joi.string().valid(...TEAM_TASK_TYPES),
    assigneeId: ID,
    priority: PRIORITY,
    q: Joi.string().trim().min(2).max(40),
    page: Joi.number().integer().min(1).max(50).default(1),
    limit: Joi.number().integer().min(1).max(100).default(20),
  }),
};
export const taskParams = { params: Joi.object({ id: ID.required() }) };
export const createTaskSchema = {
  headers: IDEMPOTENCY,
  body: Joi.object({
    warehouseId: ID.required(),
    title: Joi.string().trim().min(3).max(160).required(),
    description: Joi.string().trim().max(1000).allow(null, ''),
    items: ITEMS,
    documents: Joi.array().items(Joi.string().trim().min(20).max(4000)).max(10),
    refNo: Joi.string().trim().max(40).allow(null),
    assigneeId: ID.allow(null),
    priority: PRIORITY,
    dueAt: Joi.date().iso().raw().allow(null),
  }),
};
export const updateTaskSchema = {
  ...taskParams,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    title: Joi.string().trim().min(3).max(160),
    description: Joi.string().trim().max(1000).allow(null, ''),
    items: ITEMS,
    refNo: Joi.string().trim().max(40).allow(null),
    assigneeId: ID.allow(null),
    priority: PRIORITY,
    dueAt: Joi.date().iso().raw().allow(null),
    status: Joi.string().valid('OPEN', 'IN_PROGRESS', 'NEEDS_REVIEW', 'DONE'),
    note: Joi.string().trim().max(500).allow(null, ''),
  }).or('title', 'description', 'items', 'refNo', 'assigneeId', 'priority', 'dueAt', 'status'),
};
export const cancelTaskSchema = {
  ...taskParams,
  body: Joi.object({ reason: REASON.required(), expectedVersion: VERSION.required() }),
};
