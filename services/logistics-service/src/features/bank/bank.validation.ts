import Joi from 'joi';

import { ID, PAGE, REASON, RECEIPT } from '../../middleware/http.js';

const NAME = Joi.string()
  .trim()
  .min(2)
  .max(120)
  .pattern(/^[A-Za-z][A-Za-z .'-]*$/)
  .messages({ 'string.pattern.base': "letters, spaces and . ' - only" });
const IFSC = Joi.string()
  .uppercase()
  .pattern(/^[A-Z]{4}0[A-Z0-9]{6}$/)
  .messages({ 'string.pattern.base': 'must be an 11-character IFSC (e.g. SBIN0001234)' });

export const ifscParams = { params: Joi.object({ code: IFSC.required() }) };
export const bankBody = {
  body: Joi.object({
    accountType: Joi.string().valid('BANK_ACCOUNT', 'VPA').required(),
    accountName: NAME.required(),
    ifsc: IFSC.when('accountType', {
      is: 'BANK_ACCOUNT',
      then: Joi.required(),
      otherwise: Joi.forbidden(),
    }),
    accountNumber: Joi.string()
      .pattern(/^\d{9,18}$/)
      .when('accountType', { is: 'BANK_ACCOUNT', then: Joi.required(), otherwise: Joi.forbidden() })
      .messages({ 'string.pattern.base': 'must be 9–18 digits' }),
    confirmAccountNumber: Joi.any()
      .valid(Joi.ref('accountNumber'))
      .when('accountType', { is: 'BANK_ACCOUNT', then: Joi.required(), otherwise: Joi.forbidden() })
      .messages({ 'any.only': 'must match the account number' }),
    vpa: Joi.string()
      .pattern(/^[A-Za-z0-9._-]{2,256}@[A-Za-z]{2,64}$/)
      .when('accountType', { is: 'VPA', then: Joi.required(), otherwise: Joi.forbidden() }),
    passbookReceipt: RECEIPT,
  }),
};
export const bankListQuery = {
  querystring: Joi.object({
    status: Joi.string().valid(
      'VALIDATING',
      'AWAITING_APPROVAL',
      'ACTIVE',
      'REPLACED',
      'FAILED',
      'REJECTED',
    ),
    driverId: ID,
    ...PAGE,
  }),
};
export const bankParams = { params: Joi.object({ id: ID.required() }) };
export const bankRejectBody = { ...bankParams, body: Joi.object({ reason: REASON.required() }) };
