import Joi from 'joi';

import { AMOUNT, EXPECTED_VERSION, ID, PAGE, REASON, idParams } from '../../middleware/http.js';

const STATUSES = ['PENDING_APPROVAL', 'APPROVED', 'PAID', 'REJECTED', 'CANCELLED'] as const;

export const listAdjustmentsSchema = {
  querystring: Joi.object({
    status: Joi.string().valid(...STATUSES),
    kind: Joi.string().valid('CREDIT', 'MAKE_GOOD', 'WALLET_REFUND'),
    advertiserId: ID,
    bookingId: ID,
    ...PAGE,
  }),
};

export const adjustmentIdSchema = idParams;

const onlyFor = (kind: 'CREDIT' | 'WALLET_REFUND') => ({
  is: kind,
  then: Joi.required(),
  otherwise: Joi.forbidden(),
});

/**
 * One object (admin forms build from it): CREDIT needs bookingId + target, WALLET_REFUND needs
 * advertiserId. Make-goods (free days with seats) come with the booking tools (later phase).
 */
export const createAdjustmentSchema = {
  body: Joi.object({
    kind: Joi.string().valid('CREDIT', 'WALLET_REFUND').required(),
    bookingId: ID.when('kind', onlyFor('CREDIT')).description('CREDIT: the paid booking'),
    target: Joi.string()
      .valid('WALLET', 'SOURCE')
      .when('kind', onlyFor('CREDIT'))
      .description('CREDIT: WALLET = ad wallet cash, SOURCE = back to the card / UPI that paid'),
    advertiserId: ID.when('kind', onlyFor('WALLET_REFUND')).description(
      'WALLET_REFUND: whose wallet cash is paid out',
    ),
    amount: AMOUNT.required().description(
      'Rupees. CREDIT: whole rupees, GST included (the credit note total). WALLET_REFUND: at most the wallet cash.',
    ),
    reason: REASON.required(),
  }),
};

export const approveSchema = {
  ...idParams,
  body: Joi.object({ expectedVersion: EXPECTED_VERSION, note: REASON }),
};

export const rejectSchema = {
  ...idParams,
  body: Joi.object({ expectedVersion: EXPECTED_VERSION, note: REASON.required() }),
};

export const markPaidSchema = {
  ...idParams,
  body: Joi.object({
    expectedVersion: EXPECTED_VERSION,
    utr: Joi.string()
      .trim()
      .pattern(/^[A-Za-z0-9]{6,40}$/)
      .required()
      .description('Bank transfer reference (UTR)'),
  }),
};

export const cancelSchema = {
  ...idParams,
  body: Joi.object({ expectedVersion: EXPECTED_VERSION, reason: REASON.required() }),
};
