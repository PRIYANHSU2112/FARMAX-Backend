import { MAX_PAGE_LIMIT } from '@farmx/database';
import Joi from 'joi';

import { DATE, ID, PAGE, REASON } from '../../middleware/http.js';
import { CHANNELS } from '../options/index.js';
import { DISPOSITIONS } from './bookings.rules.js';

const LANG = Joi.string().pattern(/^[a-z]{2,3}$/);
const HHMM = Joi.string().pattern(/^([01]\d|2[0-3]):(00|30)$/).messages({ 'string.pattern.base': 'must be HH:mm on a 30-minute step' });
const MONTH = Joi.string().pattern(/^\d{4}-(0[1-9]|1[0-2])$/).messages({ 'string.pattern.base': 'must be YYYY-MM' });
const TERRITORY = Joi.string().trim().uppercase().pattern(/^[A-Z0-9]{1,3}$/);
const LIMIT = Joi.number().integer().min(1).max(MAX_PAGE_LIMIT).default(25);

// ── customer: slots, holds, bookings ──

export const slotsQuery = Joi.object({
  productId: ID.required(),
  farmId: ID.required(),
  channel: Joi.string().valid(...CHANNELS).required(),
  language: LANG.required(),
  date: DATE.required(),
});

export const holdBody = Joi.object({
  productId: ID.required(),
  variantId: ID,
  farmId: ID.required(),
  channel: Joi.string().valid(...CHANNELS).required(),
  language: LANG.required(),
  startAt: Joi.date().iso().raw().required(),
  preferredExpertId: ID,
});

export const confirmBody = Joi.object({
  holdId: ID.required(),
  intents: Joi.array().items(Joi.string().max(40)).max(10).unique().default([]),
  question: Joi.string().trim().max(500).allow(null, ''),
  quantity: Joi.number().integer().min(1).max(1_000_000).required(),
  quantityUnit: Joi.string().trim().max(20).allow(null),
  timeframe: Joi.string().max(40).allow(null),
  consents: Joi.object({ routing: Joi.boolean().required(), shareWithBrand: Joi.boolean().required(), recording: Joi.boolean().required() }).required(),
});

export const pageQuery = Joi.object(PAGE);

// ── vendor: reps (#117–#119) ──

export const weekQuery = Joi.object({ weekStart: DATE.required(), repId: ID });

export const availabilityBody = Joi.object({
  windows: Joi.array()
    .items(Joi.object({ weekday: Joi.number().integer().min(0).max(6).required(), start: HHMM.required(), end: HHMM.required() }))
    .max(42)
    .required(),
  callTypes: Joi.array().items(Joi.string().valid('VOICE', 'VIDEO', 'FARM_VISIT')).min(1).max(3).unique().required(),
  pinCodes: Joi.array().items(Joi.string().pattern(/^[1-9]\d{5}$/)).max(200).unique().default([]),
  dailyCap: Joi.number().integer().min(1).max(48).required(),
  backupRepId: ID.allow(null),
  reason: Joi.string().trim().max(500),
});

export const leaveBody = Joi.object({ from: DATE.required(), to: DATE.required(), reason: Joi.string().trim().max(200) });

// ── vendor: leads (#184–#199) ──

const LEAD_QUEUE = ['NEW', 'ACKNOWLEDGED', 'BREACHING', 'ESCALATED', 'CALL_DONE', 'CONVERTED', 'CLOSED'];

export const leadsQuery = Joi.object({
  status: Joi.string().valid(...LEAD_QUEUE),
  repId: ID,
  productId: ID,
  territory: TERRITORY,
  q: Joi.string().trim().max(60).allow(''),
  cursor: Joi.string().max(200),
  limit: LIMIT,
});

export const assignBody = Joi.object({ repId: ID.required() });

export const dispositionBody = Joi.object({
  callId: ID,
  disposition: Joi.string().valid(...DISPOSITIONS).required(),
  notes: Joi.string().trim().max(1000).allow('').default(''),
});

export const assistedBody = Joi.object({ quantity: Joi.number().integer().min(1).max(9_999).required(), variantId: ID });

export const otpConfirmBody = Joi.object({ otp: Joi.string().pattern(/^\d{4,8}$/).required() });

export const funnelQuery = Joi.object({ month: MONTH.required(), repId: ID, territory: TERRITORY, productId: ID });

export const exportQuery = Joi.object({ date: DATE.required(), format: Joi.string().valid('CSV', 'PDF').default('CSV') });

export const digestBody = Joi.object({ enabled: Joi.boolean().required() });

export const disputeBody = Joi.object({
  reasonCode: Joi.string().trim().uppercase().pattern(/^[A-Z0-9_]{2,40}$/).required(),
  note: Joi.string().trim().max(500).allow(''),
});

export const disputesQuery = Joi.object({ status: Joi.string().valid('OPEN', 'UNDER_REVIEW', 'ACCEPTED', 'REJECTED'), ...PAGE });

// ── field app (#200–#204) ──

export const onDutyBody = Joi.object({ available: Joi.boolean().required() });

export const rangeQuery = Joi.object({ from: DATE, to: DATE });

// ── FarmX Sales Lead Desk ──

export const deskLeadsQuery = Joi.object({
  vendorId: ID,
  status: Joi.string().valid(...LEAD_QUEUE),
  slaBreached: Joi.boolean(),
  needsAttention: Joi.boolean(),
  q: Joi.string().trim().max(60).allow(''),
  ...PAGE,
});

export const deskReassignBody = Joi.object({ repId: ID.required(), reason: REASON.required() });

export const deskDisputesQuery = Joi.object({ status: Joi.string().valid('OPEN', 'UNDER_REVIEW', 'ACCEPTED', 'REJECTED'), vendorId: ID, ...PAGE });

export const decideBody = Joi.object({ decision: Joi.string().valid('ACCEPTED', 'REJECTED').required(), reason: REASON.required() });
