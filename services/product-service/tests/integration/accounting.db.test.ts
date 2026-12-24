import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';

const DB_URL = process.env.PRODUCT_IT_DATABASE_URL;
const TOKEN = 'it-internal-token-0123456789abcdef0123456789';

/** D-84: HSN, GST rate and unit code of every variant for accounting-service. */
describe.skipIf(DB_URL === undefined)('items feed against Postgres', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL: DB_URL,
      INTERNAL_SERVICE_TOKEN: TOKEN,
    });
    await app.ready();
  });
  afterAll(() => app.close());

  it("a variant's own HSN and rate win over the product's; the unit code travels along", async () => {
    const db = app.diContainer.resolve('db');
    const actor = randomUUID();
    const code = randomUUID().slice(-10).toUpperCase();
    const lookup = await db.productLookup.findFirstOrThrow();
    const product = await db.product.create({
      data: {
        name: `IT accounting ${code}`,
        slug: `it-accounting-${code.toLowerCase()}`,
        productCode: `IT-${code}`,
        categoryId: randomUUID(),
        brandId: randomUUID(),
        brandName: 'IT brand',
        hsnCode: '30024200',
        gstRate: 5,
        createdByUserId: actor,
        updatedByUserId: actor,
      },
    });
    const variant = (sku: string, extra: object) =>
      db.productVariant.create({
        data: {
          productId: product.id,
          sku,
          name: '1000 doses',
          packSize: 1000,
          packUnitId: lookup.id,
          mrp: 120,
          createdByUserId: actor,
          updatedByUserId: actor,
          ...extra,
        },
      });
    const a = await variant(`IT-A-${code}`, { uqc: 'BTL' });
    const b = await variant(`IT-B-${code}`, { hsnCode: '23099010', gstRate: 18 });
    const read = (after = '') =>
      app.inject({
        method: 'GET',
        url: `/internal/products/accounting?limit=500${after}`,
        headers: { 'x-internal-token': TOKEN },
      });
    const from = `${new Date(a.updatedAt.getTime() - 1).toISOString()}_${a.id}`;
    const res = await read(`&after=${from}`);
    expect(res.statusCode, res.body).toBe(200);
    const items = res.json<{ data: { items: { id: string }[] } }>().data.items;
    expect(items.find((i) => i.id === a.id)).toMatchObject({
      sku: a.sku,
      name: `${product.name} 1000 doses`,
      hsnCode: '30024200',
      gstRateBp: 500,
      uqc: 'BTL',
      active: true,
    });
    expect(items.find((i) => i.id === b.id)).toMatchObject({
      hsnCode: '23099010',
      gstRateBp: 1800,
      uqc: null,
    });
    await db.productVariant.deleteMany({ where: { productId: product.id } });
    await db.product.delete({ where: { id: product.id } });
  });
});
