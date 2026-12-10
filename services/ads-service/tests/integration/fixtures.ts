import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { expect } from 'vitest';

import type { AudienceFilter, BrandProduct } from '../../src/adapters/catalog-clients.js';
import { adReceipt, call, data } from './harness.js';

/** Shared stand-ins of the ads DB tests (farm / product / payment clients, ids, helpers). */
export const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
export const KEY = () => `it-${randomUUID()}`;
export const SIGNED = {
  providerOrderId: 'order_1',
  providerPaymentId: 'pay_1',
  signature: 'a'.repeat(64),
};

/** Every run uses its own mandals, so seats sold by earlier runs never collide. */
export const run = randomUUID().slice(0, 8);
export const mandal = (n: string) => `TST:${run}-${n}`;
export const brandId = randomUUID();
export const productId = randomUUID();
export const variantId = randomUUID();

export const product: BrandProduct = {
  id: productId,
  name: 'Lasota vaccine',
  slug: 'lasota-vaccine',
  categoryId: randomUUID(),
  brand: { id: brandId, name: 'Godavari Bio' },
  isPrescriptionRequired: false,
  imageUrl: null,
  priceRange: { min: null, max: null },
  variants: [
    {
      id: variantId,
      name: '500 doses',
      isB2cEligible: true,
      mrp: '450.00',
      sellingPrice: '420.00',
      isActive: true,
      availability: { inStock: true },
    },
  ],
};

/** payment-service stand-in: verify captures the whole amount; closeRefund always closes. */
export const gateway = new Map<string, number>();
export const fakes = {
  farmClient: {
    territories: () => Promise.resolve([]),
    audienceCount: (f: AudienceFilter) =>
      Promise.resolve({
        reachable: 150 * f.mandalKeys.length,
        optedOut: 5,
        byMandal: f.mandalKeys.map((mandalKey) => ({ mandalKey, farms: 150 })),
      }),
  },
  productClient: {
    brandProducts: (_b: string[], _p: unknown, ids?: string[]) =>
      Promise.resolve({
        items: ids?.includes(productId) === false ? [] : [product],
        nextCursor: null,
      }),
  },
  paymentClient: {
    create: (input: { referenceId: string; amountPaise: number; expiresAt: Date }) => {
      const paymentId = randomUUID();
      gateway.set(paymentId, input.amountPaise);
      return Promise.resolve({
        paymentId,
        paymentNo: 'PAY-IT',
        status: 'PENDING',
        provider: 'MOCK',
        keyId: 'rzp_test',
        providerOrderId: `order_${input.referenceId.slice(0, 8)}`,
        amountPaise: input.amountPaise,
        amount: '0',
        currency: 'INR',
        expiresAt: input.expiresAt.toISOString(),
      });
    },
    verify: (paymentId: string) =>
      Promise.resolve({
        id: paymentId,
        referenceId: null,
        status: 'CAPTURED',
        amountPaise: gateway.get(paymentId) ?? 0,
        capturedPaise: gateway.get(paymentId) ?? 0,
        failureCode: null,
      }),
    closeRefund: () => Promise.resolve({ status: 'CLOSED' }),
  },
};

/** One READY creative per vendor user (every upload placement sized right), made once. */
const creatives = new Map<string, string>();
export const readyCreative = async (
  app: FastifyInstance,
  user: string,
  headline = 'Aids protection for broiler flocks',
): Promise<string> => {
  const cached = creatives.get(`${user}:${headline}`);
  if (cached !== undefined) return cached;
  const created = await call(app, 'POST', '/vendor/ads/creatives', {
    user,
    key: KEY(),
    payload: {
      name: `IT ${run}`,
      source: 'STUDIO',
      format: 'IMAGE',
      productId,
      variantId,
      layers: { headline, cta: 'VIEW_PRODUCT', textBoxes: [{ x: 0.05, y: 0.1, w: 0.4, h: 0.2 }] },
    },
  });
  expect(created.statusCode).toBe(201);
  const c = data<{ id: string; version: number }>(created);
  const sized = await call(app, 'PUT', `/vendor/ads/creatives/${c.id}/renditions`, {
    user,
    key: KEY(),
    payload: {
      expectedVersion: c.version,
      items: (
        [
          ['P1_HOME_HERO', 2400, 1200],
          ['P2_CATEGORY_BANNER', 2400, 600],
          ['P4_FEED_CARD', 1200, 1500],
          ['P5_INTERSTITIAL', 1080, 1920],
        ] as const
      ).map(([placementCode, width, height]) => ({
        placementCode,
        receipt: adReceipt(user, { width, height }),
      })),
    },
  });
  expect(data<{ status: string }>(sized).status).toBe('READY');
  creatives.set(`${user}:${headline}`, c.id);
  return c.id;
};
