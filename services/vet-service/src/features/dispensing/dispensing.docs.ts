import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_FARMER, AUTH_STAFF_GLOBAL, adminTag, farmerTag } from '../../docs/shared.js';

export const DISPENSING_AREA = 'Prescription cart';
const tag = farmerTag(DISPENSING_AREA);
const aTag = adminTag(DISPENSING_AREA);

/** C-19c Prescription cart: what "Add all to cart" did. */
export const AddToCartSchema = Joi.object({
  rxId: Joi.string().required(),
  rxNo: Joi.string().allow(null).required(),
  banners: Joi.array()
    .items(
      Joi.object({
        type: Joi.string()
          .valid('ADDED', 'SUBSTITUTION', 'ALREADY_BOUGHT', 'OUT_OF_STOCK')
          .required(),
        text: Joi.string().required(),
      }),
    )
    .required(),
  lines: Joi.array()
    .items(
      Joi.object({
        rxItemId: Joi.string().required(),
        variantId: Joi.string().required(),
        name: Joi.string().required(),
        pack: Joi.string().required().description('"1 kg"'),
        manufacturer: Joi.string().allow(null).required(),
        packs: Joi.number().integer().required(),
        unitPrice: Joi.valid(null).required().description('Priced by the cart (order-service)'),
        lineTotal: Joi.valid(null).required(),
        prescribedQty: Joi.string().required(),
        packsAdded: Joi.number().integer().required(),
        roundingQty: Joi.string()
          .required()
          .description('Overage of the rounding (≤ one smallest pack)'),
        substituted: Joi.boolean().required(),
      }),
    )
    .required(),
  safeDateNote: Joi.object({ lastDoseOn: Joi.string(), meatSafeFrom: Joi.string() })
    .allow(null)
    .required(),
}).meta({ className: 'VetRxAddToCart' });

export const dispensingDocs = {
  addToCart: {
    tag,
    summary: 'Add all to cart (C-19c)',
    description:
      'For each line, the quantity still to buy is rounded to in-stock packs near the farm (fewest packs, least overage, never more than one smallest pack over the prescription). If the prescribed product is out of stock, the same medicine + strength + form from another maker is added (recorded; the vet is notified) with a SUBSTITUTION banner. The lines go into the order-service cart linked to the Rx ("the order stays linked to RX-2296"); totals, GST and checkout are the normal cart. Auto-repeat Rx → 409 `USE_REPEAT_CYCLE`.',
    auth: AUTH_FARMER,
    errors: [404, 409, 503],
    success: { status: 200, description: 'Added', data: AddToCartSchema },
  },
  cartView: {
    tag,
    summary: 'Prescription block of the cart',
    description:
      'Per line: prescribed, dispensed, in checkout and remaining quantities; substitutions so far.',
    auth: AUTH_FARMER,
    errors: [404],
    success: { status: 200, description: 'Rx cart view' },
  },
  exceptions: {
    tag: aTag,
    summary: 'Dispense exceptions (admin queue)',
    description:
      'OVER_CAP_LATE_COMMIT (paid after release, prescription used up), RX_TERMINAL (confirmed after the Rx was cancelled / superseded / expired), OVER_REVERSAL (a cancellation larger than what was left). Refund the order line in the order admin, then resolve here.',
    auth: AUTH_STAFF_GLOBAL,
    permission: 'vets.view',
    success: { status: 200, description: 'Page', paginated: true },
  },
  resolve: {
    tag: aTag,
    summary: 'Resolve a dispense exception',
    description: 'Records what was done (e.g. the refund reference). Once only.',
    auth: AUTH_STAFF_GLOBAL,
    permission: 'vets.manage',
    errors: [409],
    success: { status: 200, description: 'Resolved' },
  },
  substitutions: {
    tag: aTag,
    summary: 'Substitutions',
    description: 'Every prescribed product replaced by an equivalent at add-to-cart.',
    auth: AUTH_STAFF_GLOBAL,
    permission: 'vets.view',
    success: { status: 200, description: 'Page', paginated: true },
  },
} satisfies Record<string, RouteDocs>;
