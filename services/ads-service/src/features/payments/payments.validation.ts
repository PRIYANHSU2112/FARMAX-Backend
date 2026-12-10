import Joi from 'joi';

import { AMOUNT, VERIFY_BODY, idParams } from '../../middleware/http.js';

/** ₹1,000 … ₹1 crore per top-up (payment-service caps one payment at ₹1 crore). */
export const startTopupSchema = {
  body: Joi.object({
    amount: AMOUNT.required()
      .custom((v: string) => {
        const n = Number(v);
        if (n < 1_000 || n > 10_000_000) throw new Error('must be ₹1,000 to ₹1,00,00,000');
        return v;
      })
      .description('Rupees'),
  }),
};

export const verifyTopupSchema = { ...idParams, body: VERIFY_BODY };

export const mockPaySchema = {
  ...idParams,
  body: Joi.object({ outcome: Joi.string().valid('succeed', 'fail').default('succeed') }),
};
