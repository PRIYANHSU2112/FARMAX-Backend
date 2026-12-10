import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LlmClient, ToolCall, TurnInput, TurnOutput } from '../../src/adapters/llm.js';
import { DB_URL, buildTestApp, call, customer, data, errorOf, staff } from './harness.js';

const P1 = '0193a5f2-7c1e-7b2a-9f00-000000000001';
const V25 = '0193a5f2-7c1e-7b2a-9f00-0000000000a1';

describe('assistant routes (no database)', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildTestApp({}, { ASSISTANT_ENABLED: 'false' });
  });
  afterAll(async () => {
    await app.close();
  });
  const msg = () => ({ clientMessageId: randomUUID(), text: 'breeding ke product dikhao' });

  it('customers only: no token → 401, staff → 403 (send and read routes)', async () => {
    expect((await call(app, 'POST', '/assistant/messages', null, msg())).statusCode).toBe(401);
    expect(
      (await call(app, 'POST', '/assistant/messages', staff(['search.admin']), msg())).statusCode,
    ).toBe(403);
    expect((await call(app, 'GET', '/assistant/conversations', staff([]))).statusCode).toBe(403);
  });

  it('kill switch → 503 ASSISTANT_DISABLED (not retryable)', async () => {
    const res = await call(app, 'POST', '/assistant/messages', customer(), msg());
    expect(res.statusCode).toBe(503);
    expect(errorOf(res).details).toMatchObject({ reason: 'ASSISTANT_DISABLED', retryable: false });
  });

  it('422 on a bad body', async () => {
    const bad = [
      { clientMessageId: 'x', text: 'hi' },
      { clientMessageId: randomUUID(), text: '' },
      { clientMessageId: randomUUID(), text: 'a'.repeat(501) },
    ];
    for (const body of bad)
      expect((await call(app, 'POST', '/assistant/messages', customer(), body)).statusCode).toBe(
        422,
      );
  });
});

const d = DB_URL === undefined ? describe.skip : describe;

const tc = (name: string, args: Record<string, unknown>): ToolCall => ({
  id: `c-${name}-${randomUUID()}`,
  name,
  args,
});
const reply = (text: string): TurnOutput => ({
  stop: 'end',
  text,
  items: [{ kind: 'assistant', text, calls: [] }],
  usage: { calls: 1, input: 10, output: 5, cacheRead: 0 },
  model: 'fake-model',
});

d('assistant on a real Postgres (local 5433 only)', () => {
  let app: FastifyInstance;
  let db: FastifyInstance['diContainer']['cradle']['db'];
  let script: (input: TurnInput) => Promise<TurnOutput>;
  const llm = {
    provider: 'anthropic',
    enabled: true,
    runTurn: vi.fn((i: TurnInput) => script(i)),
  } satisfies LlmClient;
  const appApi = {
    productPage: vi.fn(() =>
      Promise.resolve({
        ok: true,
        data: {
          isPrescriptionRequired: false,
          variants: [
            {
              id: V25,
              name: '25 kg',
              packSize: '25',
              packUnit: { label: 'kg' },
              mrp: '1200.00',
              sellingPrice: null,
              minOrderQty: 1,
              maxOrderQty: 10,
            },
          ],
        },
      }),
    ),
    addToCart: vi.fn(() => Promise.resolve({ ok: true, data: { itemCount: 1, line: { qty: 2 } } })),
    myOrders: vi.fn(() => Promise.resolve({ ok: true, data: [] })),
  };
  const searchService = {
    search: vi.fn(() =>
      Promise.resolve({
        groups: [
          {
            items: [
              {
                id: P1,
                title: 'Breeder Feed',
                subtitle: 'Godrej',
                facts: { isPrescriptionRequired: false },
              },
            ],
          },
        ],
      }),
    ),
  };
  const searchAndAdd = async (i: TurnInput) => {
    await i.exec(tc('search_products', { query: 'breeder feed' }));
    return i.exec(tc('add_to_cart', { product_id: P1, variant_id: V25, quantity: 2 }));
  };
  const send = (user: string, body: Record<string, unknown>) =>
    call(app, 'POST', '/assistant/messages', user, {
      clientMessageId: randomUUID(),
      text: 'breeding ke product',
      ...body,
    });

  beforeAll(async () => {
    app = await buildTestApp({ llm, appApi, searchService });
    db = app.diContainer.resolve('db');
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('a turn shows products; a retry replays it; a different body with the same id → 422', async () => {
    script = async (i) => {
      await i.exec(tc('search_products', { query: 'breeder feed' }));
      await i.exec(tc('show_products', { product_ids: [P1] }));
      return reply('Yeh breeder feed dekhiye.');
    };
    const user = customer();
    const body = { clientMessageId: randomUUID(), text: 'breeding ke product' };
    const first = await call(app, 'POST', '/assistant/messages', user, body);
    expect(first.statusCode).toBe(200);
    const turn = data<{
      conversationId: string;
      text: string;
      blocks: unknown[];
      replayed: boolean;
    }>(first);
    expect(turn).toMatchObject({
      text: 'Yeh breeder feed dekhiye.',
      blocks: [{ type: 'products', productIds: [P1] }],
      replayed: false,
    });

    const again = await call(app, 'POST', '/assistant/messages', user, body);
    expect(data(again)).toMatchObject({ text: turn.text, replayed: true });
    expect(llm.runTurn).toHaveBeenCalledTimes(1);
    expect(
      (await call(app, 'POST', '/assistant/messages', user, { ...body, text: 'kuch aur' }))
        .statusCode,
    ).toBe(422);

    // Second turn sees the first turn's tool results as history (pehla wala → known product).
    script = (i) => {
      expect(i.history.filter((h) => h.kind === 'user')).toHaveLength(2);
      return Promise.resolve(reply('Kaunsa pack?'));
    };
    expect(
      (await send(user, { conversationId: turn.conversationId, text: 'pehla wala 2 bag' }))
        .statusCode,
    ).toBe(200);

    const list = data<{ id: string; lastUserText: string }[]>(
      await call(app, 'GET', '/assistant/conversations', user),
    );
    expect(list).toEqual([
      expect.objectContaining({ id: turn.conversationId, lastUserText: 'pehla wala 2 bag' }),
    ]);
    const msgs = await call(
      app,
      'GET',
      `/assistant/conversations/${turn.conversationId}/messages`,
      user,
    );
    expect(data<unknown[]>(msgs)).toHaveLength(2);
    // Another farmer cannot read or write it.
    const other = customer();
    expect(
      (await call(app, 'GET', `/assistant/conversations/${turn.conversationId}/messages`, other))
        .statusCode,
    ).toBe(404);
    expect((await send(other, { conversationId: turn.conversationId })).statusCode).toBe(404);
  });

  it('two messages at once in one conversation → exactly one 409 TURN_IN_PROGRESS', async () => {
    script = () => Promise.resolve(reply('ok'));
    const user = customer();
    const { conversationId } = data<{ conversationId: string }>(await send(user, {}));
    script = async () => {
      await new Promise((r) => setTimeout(r, 300));
      return reply('ok');
    };
    const results = await Promise.all([
      send(user, { conversationId }),
      send(user, { conversationId }),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(errorOf(results.find((r) => r.statusCode === 409)!).code).toBe('TURN_IN_PROGRESS');
  });

  it('a crash after the cart add: the retry never adds again (fixed "cart check" + CHECKOUT)', async () => {
    script = async (i) => {
      await searchAndAdd(i);
      throw new Error('provider dropped the connection');
    };
    const user = customer();
    const body = { clientMessageId: randomUUID(), text: 'pehla wala 2 bag' };
    const failed = await call(app, 'POST', '/assistant/messages', user, body);
    expect(failed.statusCode).toBe(503);
    expect(errorOf(failed).details).toMatchObject({
      reason: 'ASSISTANT_UNAVAILABLE',
      retryable: true,
    });

    const retry = await call(app, 'POST', '/assistant/messages', user, body);
    expect(retry.statusCode).toBe(200);
    expect(data(retry)).toMatchObject({
      blocks: [{ type: 'button', action: 'CHECKOUT' }],
      cartChanged: true,
    });
    expect(data<{ text: string }>(retry).text).toContain('Cart check karein');
    expect(llm.runTurn).toHaveBeenCalledTimes(1);
    expect(appApi.addToCart).toHaveBeenCalledTimes(1);
  });

  it('a failed turn without a cart attempt runs again on retry', async () => {
    script = () => Promise.reject(new Error('timeout'));
    const user = customer();
    const body = { clientMessageId: randomUUID(), text: 'Ranikhet ka vaccine kab dein?' };
    expect((await call(app, 'POST', '/assistant/messages', user, body)).statusCode).toBe(503);
    script = () => Promise.resolve(reply('Vet se poochhiye.'));
    const retry = await call(app, 'POST', '/assistant/messages', user, body);
    expect(data(retry)).toMatchObject({ text: 'Vet se poochhiye.', replayed: false });
  });

  it('a lost lease stops the turn before the cart call', async () => {
    const user = customer();
    script = async (i) => {
      await i.exec(tc('search_products', { query: 'feed' }));
      await db.$executeRaw`UPDATE assistant_conversations SET "turnLeaseToken" = NULL WHERE "userId" = ${user}::uuid`;
      await i.exec(tc('add_to_cart', { product_id: P1, variant_id: V25, quantity: 1 }));
      return reply('added');
    };
    expect((await send(user, {})).statusCode).toBe(503);
    expect(appApi.addToCart).not.toHaveBeenCalled();
    const turn = await db.assistantTurn.findFirstOrThrow({ where: { userId: user } });
    expect(turn).toMatchObject({ status: 'FAILED', errorCode: 'LEASE_LOST', sideEffects: [] });
  });

  it('DELETE while a turn is running → 409; after it → deleted', async () => {
    const user = customer();
    script = () => Promise.resolve(reply('ok'));
    const { conversationId } = data<{ conversationId: string }>(await send(user, {}));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    script = async () => {
      started();
      await gate;
      return reply('ok');
    };
    const pending = send(user, { conversationId });
    await running;
    const busy = await call(app, 'DELETE', `/assistant/conversations/${conversationId}`, user);
    expect(busy.statusCode).toBe(409);
    release();
    expect((await pending).statusCode).toBe(200);
    expect(
      (await call(app, 'DELETE', `/assistant/conversations/${conversationId}`, user)).statusCode,
    ).toBe(200);
    expect(
      (await call(app, 'GET', `/assistant/conversations/${conversationId}/messages`, user))
        .statusCode,
    ).toBe(404);
  });

  it('user.deleted.v1 removes every conversation; retention drops turns older than 90 days', async () => {
    script = () => Promise.resolve(reply('ok'));
    const gone = customer();
    await send(gone, {});
    await send(gone, {});
    const handlers = app.diContainer.resolve('assistantEventHandlers');
    await handlers['user.deleted.v1']?.({ data: { userId: gone } } as never, db);
    expect(await db.assistantConversation.count({ where: { userId: gone } })).toBe(0);
    expect(await db.assistantTurn.count({ where: { userId: gone } })).toBe(0);

    const old = customer();
    const { conversationId } = data<{ conversationId: string }>(await send(old, {}));
    await db.$executeRaw`UPDATE assistant_turns SET "createdAt" = now() - interval '91 days' WHERE "userId" = ${old}::uuid`;
    await db.$executeRaw`UPDATE assistant_conversations SET "lastMessageAt" = now() - interval '91 days' WHERE id = ${conversationId}::uuid`;
    const fresh = customer();
    await send(fresh, {});
    await app.diContainer.resolve('assistantRepository').purgeOlderThan(90);
    expect(await db.assistantConversation.count({ where: { userId: old } })).toBe(0);
    expect(await db.assistantTurn.count({ where: { userId: fresh } })).toBe(1);
  });
});
