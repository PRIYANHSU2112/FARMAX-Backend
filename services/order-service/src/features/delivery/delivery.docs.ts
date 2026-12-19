import type { RouteDocs } from '@farmx/common/server';

export const DELIVERY_TAG = 'Delivery';

export const DELIVERY_DOCS = {
  check: {
    tag: DELIVERY_TAG,
    summary: 'Check delivery to a PIN',
    description:
      'Product page / PIN box (D-80). `deliverable` = an ACTIVE warehouse in the seller state has a lane to the PIN; `expectedBy` = today (India) + the lane days; `estimated` = the PIN has no centroid (district average km). `startingFeePaise` = the full delivery fee (before GST, before any free-delivery benefit) for ONE pack of `variantId` (or the default weight) from the nearest warehouse; `null` until the delivery fee engine is on and rates are published. `stock` (with `variantId` only): IN_STOCK / OUT_OF_STOCK / NOT_SERVICEABLE at that PIN, UNKNOWN when inventory is slow (150 ms). The cart and checkout recompute everything; this is a hint. Public, 60 requests per minute per IP.',
    auth: 'none (public)',
    rateLimit: '60 per IP per minute',
    success: {
      status: 200,
      description: 'Delivery to the PIN',
      example: {
        success: true,
        data: {
          pinCode: '534101',
          deliverable: true,
          deliveryDays: 2,
          expectedBy: '2026-12-20',
          estimated: false,
          startingFeePaise: 4_900,
          minimumFeePaise: 4_900,
          stock: { variantId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d5e6f', status: 'IN_STOCK' },
        },
      },
    },
    errors: [422, 429],
  },
} satisfies Record<string, RouteDocs>;
