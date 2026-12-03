import { ConflictError } from '@farmx/common/errors';
import Joi from 'joi';

/** Joi primitives shared by search-service features. */
export const ID = Joi.string().guid({ version: ['uuidv7', 'uuidv4'] });
export const REASON = Joi.string().trim().min(5).max(500);
export const LIMIT = (max: number, fallback: number) =>
  Joi.number().integer().min(1).max(max).default(fallback);

/** 409 with a machine-readable reason (clients branch on `details.reason`). */
export const conflict = (reason: string, message: string) =>
  new ConflictError(message, { details: { reason } });
