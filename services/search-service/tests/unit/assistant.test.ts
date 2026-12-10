import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  type Item,
  type Provider,
  type Step,
  type ToolCall,
  type TurnInput,
  TurnDeadlineError,
  callTimeout,
  runLoop,
} from '../../src/adapters/llm.js';
import { echoContent, toAnthropicMessages } from '../../src/adapters/llm-anthropic.js';
import { toOpenAiMessages } from '../../src/adapters/llm-openai.js';
import type { AppApi } from '../../src/adapters/owners.js';
import {
  FIXED,
  MAX_POLICIES_BYTES,
  POLICIES_FILE,
  buildSystemPrompt,
  loadPolicies,
  todayBlock,
} from '../../src/features/assistant/assistant.prompt.js';
import { maskChat } from '../../src/features/assistant/assistant.service.js';
import {
  DISPLAY_ONLY,
  type Intent,
  TOOL_DEFS,
  TurnTools,
  knownProducts,
} from '../../src/features/assistant/assistant.tools.js';

const P1 = '0193a5f2-7c1e-7b2a-9f00-000000000001';
const P_RX = '0193a5f2-7c1e-7b2a-9f00-000000000002';
const V25 = '0193a5f2-7c1e-7b2a-9f00-0000000000a1';
const V50 = '0193a5f2-7c1e-7b2a-9f00-0000000000a2';

describe('system prompt (option A policies)', () => {
  const prompt = buildSystemPrompt({
    assistantName: 'FarmX Sahayak',
    appName: 'FarmX',
    policies: '## Returns\nWithin 7 days. Template {{NOT_A_SLOT}} stays.',
  });

  it('fills every placeholder and keeps policy text verbatim', () => {
    expect(prompt).toContain('You are FarmX Sahayak, the in-app assistant of FarmX');
    expect(prompt).toContain(
      '<app_policies>\n## Returns\nWithin 7 days. Template {{NOT_A_SLOT}} stays.',
    );
    expect(prompt).not.toMatch(/\{\{(ASSISTANT_NAME|APP_NAME|APP_POLICIES|TODAY)\}\}/);
  });

  it('has no kb_search tool rule and asks for the reply next to show_* calls', () => {
    expect(prompt).not.toContain('kb_search');
    expect(prompt).toContain('answer only from <app_policies>');
    expect(prompt).toContain(
      'Write your reply in the same message as show_products / show_button.',
    );
  });

  it('every tool the prompt names is defined, and only those', () => {
    const names = TOOL_DEFS.map((t) => t.name).sort();
    expect(names).toEqual([
      'add_to_cart',
      'my_orders',
      'search_products',
      'show_button',
      'show_products',
    ]);
    for (const n of names) expect(prompt).toContain(n === 'my_orders' ? 'my_orders' : n);
    // Strict-mode subset: no numeric / length keywords in the schemas sent to the model.
    expect(JSON.stringify(TOOL_DEFS)).not.toMatch(
      /"(minimum|maximum|minLength|maxLength|minItems|maxItems)"/,
    );
  });

  it("today's date is India time, in its own block", () => {
    // 2026-12-05 20:00 UTC = 6 Dec 01:30 IST
    expect(todayBlock(new Date('2026-12-05T20:00:00Z'))).toBe(
      '<context>\nToday: Sunday, 6 December 2026\n</context>',
    );
  });

  it('missing policies file → "None yet." (never invented)', () => {
    const p = loadPolicies(resolve('does-not-exist.md'));
    expect(p).toMatchObject({ text: 'None yet.', present: false });
    expect(p.hash).toHaveLength(64);
  });

  it('the shipped app-policies.md (when present) stays under 60 KB (else move to A+)', () => {
    const file = resolve(process.cwd(), POLICIES_FILE);
    if (existsSync(file)) expect(statSync(file).size).toBeLessThanOrEqual(MAX_POLICIES_BYTES);
  });

  it('fixed replies follow the user script', () => {
    expect(FIXED.sorry('दवाई चाहिए')).toMatch(/[ऀ-ॿ]/);
    expect(FIXED.checkCart('2 bag add karo')).toContain('Cart check karein');
  });
});

describe('maskChat', () => {
  it('hides phones, emails, UPI handles and long digit runs but keeps quantities', () => {
    const out = maskChat('mera number 98765 43210, upi ramesh@okaxis, mail a@b.in, 50 kg ke 2 bag');
    expect(out).not.toMatch(/98765|ramesh|okaxis|a@b\.in/);
    expect(out).toContain('50 kg ke 2 bag');
  });
});

const call = (name: string, args: Record<string, unknown>, id = `c-${name}`): ToolCall => ({
  id,
  name,
  args,
});

describe('provider mappings', () => {
  const items: Item[] = [
    { kind: 'user', text: 'breeding ke product' },
    { kind: 'assistant', text: '', calls: [call('search_products', { query: 'breeder feed' })] },
    { kind: 'results', results: [{ id: 'c-search_products', content: '{}', isError: false }] },
    { kind: 'assistant', text: 'Yeh hain.', calls: [call('show_products', { product_ids: [P1] })] },
    {
      kind: 'results',
      results: [{ id: 'c-show_products', content: '{"ok":true}', isError: false }],
    },
    { kind: 'user', text: 'pehla wala 2 bag' },
  ];

  it('Anthropic: tool results and the next user text merge into one user message', () => {
    const msgs = toAnthropicMessages(items);
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
    const last = msgs.at(-1)?.content as { type: string }[];
    expect(last.map((b) => b.type)).toEqual(['tool_result', 'text']);
  });

  it('OpenAI: one tool message per result, arguments as JSON text', () => {
    const msgs = toOpenAiMessages(items);
    expect(msgs.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
      'tool',
      'user',
    ]);
    expect(JSON.stringify(msgs[1])).toContain('"arguments":"{\\"query\\":\\"breeder feed\\"}"');
  });

  it('echo after a server-side fallback drops thinking / tool_use before the last fallback block', () => {
    const content = [
      { type: 'thinking', thinking: '' },
      { type: 'text', text: 'partial' },
      { type: 'fallback', from: { model: 'a' }, to: { model: 'b' } },
      { type: 'thinking', thinking: '' },
      { type: 'tool_use', id: 't', name: 'x', input: {} },
    ] as never[];
    expect(echoContent(content).map((b: { type: string }) => b.type)).toEqual([
      'text',
      'fallback',
      'thinking',
      'tool_use',
    ]);
  });
});

/** Scripted provider: returns the steps in order and records what the loop pushed. */
const scripted = (steps: Partial<Step>[]) => {
  const pushed: string[] = [];
  let i = 0;
  const provider: Provider<null> = {
    begin: () => null,
    step: () => {
      const s = steps[i++];
      if (s === undefined) throw new Error('no more steps');
      return Promise.resolve({
        kind: 'ok',
        text: '',
        calls: [],
        raw: null,
        usage: { input: 10, output: 5, cacheRead: 100 },
        model: 'm',
        ...s,
      });
    },
    pushAssistant: () => pushed.push('assistant'),
    pushResults: () => pushed.push('results'),
  };
  return { provider, pushed, calls: () => i };
};

const turnInput = (exec: TurnInput['exec'], deadline = Date.now() + 40_000): TurnInput => ({
  system: 's',
  today: 't',
  history: [{ kind: 'user', text: 'hi' }],
  tools: TOOL_DEFS,
  exec,
  displayOnly: DISPLAY_ONLY,
  signal: new AbortController().signal,
  deadline,
});
const okExec: TurnInput['exec'] = (c) =>
  Promise.resolve({ id: c.id, content: '{"ok":true}', isError: false });

describe('runLoop', () => {
  it('text + only show_* calls ends the turn without another model call', async () => {
    const s = scripted([
      { calls: [call('search_products', { query: 'feed' })] },
      { text: 'Yeh products hain.', calls: [call('show_products', { product_ids: [P1] })] },
    ]);
    const out = await runLoop(s.provider, turnInput(okExec));
    expect(out).toMatchObject({ stop: 'end', text: 'Yeh products hain.' });
    expect(s.calls()).toBe(2);
    // Saved items stay well-paired: the show call has its "ok" result.
    expect(out.items.map((i) => i.kind)).toEqual(['assistant', 'results', 'assistant', 'results']);
    expect(out.usage).toEqual({ calls: 2, input: 20, output: 10, cacheRead: 200 });
  });

  it('show_* without text (Opus progress block) or with an error result → normal extra call', async () => {
    const s = scripted([
      { calls: [call('show_button', { action: 'VET_CALL' })] },
      { text: 'Vet se baat karein.' },
    ]);
    const out = await runLoop(s.provider, turnInput(okExec));
    expect(out.stop).toBe('end');
    expect(s.calls()).toBe(2);
    expect(s.pushed).toEqual(['assistant', 'results']);

    const failing: TurnInput['exec'] = (c) =>
      Promise.resolve({ id: c.id, content: '{"error_code":"UNKNOWN_PRODUCT"}', isError: true });
    const s2 = scripted([
      { text: 'Dekhiye.', calls: [call('show_products', { product_ids: [P1] })] },
      { text: 'Maaf kijiye.' },
    ]);
    expect((await runLoop(s2.provider, turnInput(failing))).text).toBe('Maaf kijiye.');
    expect(s2.calls()).toBe(2);
  });

  it('stops after 5 model calls, on refusal and on an empty answer', async () => {
    const loop = Array.from({ length: 6 }, () => ({
      calls: [call('my_orders', { tab: 'active', limit: 3 })],
    }));
    expect((await runLoop(scripted(loop).provider, turnInput(okExec))).stop).toBe('too_many_calls');
    expect((await runLoop(scripted([{ kind: 'refusal' }]).provider, turnInput(okExec))).stop).toBe(
      'refusal',
    );
    expect((await runLoop(scripted([{ text: '' }]).provider, turnInput(okExec))).stop).toBe(
      'empty',
    );
  });

  it('each call gets min(20 s, time left); under 1 s left → deadline error', async () => {
    expect(callTimeout(100_000, 0)).toBe(20_000);
    expect(callTimeout(5_000, 0)).toBe(5_000);
    expect(() => callTimeout(500, 0)).toThrow(TurnDeadlineError);
    await expect(
      runLoop(scripted([{}]).provider, turnInput(okExec, Date.now() + 200)),
    ).rejects.toThrow(TurnDeadlineError);
  });
});

/** A search hit + product page for P1 (25 kg / 50 kg) and an Rx product. */
const harness = (
  cart: () => Promise<unknown> = () =>
    Promise.resolve({ ok: true, data: { itemCount: 1, line: { qty: 2 } } }),
) => {
  const order: string[] = [];
  const intents: Intent[] = [];
  const appApi = {
    productPage: vi.fn((id: string) =>
      Promise.resolve({
        ok: true,
        data: {
          isPrescriptionRequired: id === P_RX,
          variants: [
            {
              id: V25,
              name: '25 kg',
              packSize: '25',
              packUnit: { label: 'kg' },
              mrp: '1200.00',
              sellingPrice: '1100.00',
              minOrderQty: 1,
              maxOrderQty: 10,
              availability: { inStock: true },
            },
            {
              id: V50,
              name: '50 kg',
              packSize: '50',
              packUnit: { label: 'kg' },
              mrp: '2300.00',
              sellingPrice: null,
              minOrderQty: 1,
              maxOrderQty: null,
            },
          ],
        },
      }),
    ),
    addToCart: vi.fn(() => {
      order.push('cart');
      return cart();
    }),
    myOrders: vi.fn(() =>
      Promise.resolve({
        ok: true,
        data: [
          {
            orderNo: 'ORD-26-1',
            status: 'CONFIRMED',
            paymentStatus: 'PAID',
            placedAt: 'x',
            grandTotal: '2200.00',
            itemCount: 1,
            firstItemName: 'Feed',
            shippingAddress: 'SECRET',
          },
        ],
      }),
    ),
  };
  const deps = {
    appApi: appApi as unknown as AppApi,
    metrics: { assistantToolCalls: { inc: vi.fn() } } as never,
    search: vi.fn(() =>
      Promise.resolve({
        items: [
          {
            id: P1,
            title: 'Breeder Feed',
            subtitle: 'Godrej',
            facts: { isPrescriptionRequired: false, minPrice: '1100.00', maxPrice: '2300.00' },
          },
          {
            id: P_RX,
            title: 'Enrofloxacin',
            subtitle: 'Vetmed',
            facts: { isPrescriptionRequired: true },
          },
        ],
      }),
    ),
    recordIntent: vi.fn((i: Intent) => {
      order.push('intent');
      intents.push(i);
      return Promise.resolve();
    }),
    settleIntent: vi.fn(() => Promise.resolve()),
  };
  const tools = new TurnTools(
    deps,
    { userId: 'u1', auth: 'Bearer t', clientIp: '203.0.113.9' },
    new Map(),
    new AbortController().signal,
  );
  return { tools, deps, appApi, order, intents };
};

const body = (r: { content: string }) => JSON.parse(r.content) as Record<string, unknown>;

describe('TurnTools guards', () => {
  it('search_products returns pack sizes with ids and forwards the farmer IP', async () => {
    const h = harness();
    const r = await h.tools.exec(call('search_products', { query: 'breeder feed' }));
    const products = body(r).products as {
      product_id: string;
      prescription_required: boolean;
      variants: { pack_size: string; price: string }[];
    }[];
    expect(products.map((p) => p.product_id)).toEqual([P1, P_RX]);
    expect(products[0]?.variants.map((v) => [v.pack_size, v.price])).toEqual([
      ['25 kg', '1100.00'],
      ['50 kg', '2300.00'],
    ]);
    expect(products[1]?.prescription_required).toBe(true);
    expect(h.appApi.productPage).toHaveBeenCalledWith(P1, '203.0.113.9', expect.anything());
  });

  it('show_products accepts only searched ids; show_button dedupes', async () => {
    const h = harness();
    expect((await h.tools.exec(call('show_products', { product_ids: [P1] }))).isError).toBe(true);
    await h.tools.exec(call('search_products', { query: 'feed' }));
    expect((await h.tools.exec(call('show_products', { product_ids: [P1] }))).isError).toBe(false);
    await h.tools.exec(call('show_button', { action: 'CHECKOUT' }));
    await h.tools.exec(call('show_button', { action: 'CHECKOUT' }));
    expect(h.tools.blocks).toEqual([
      { type: 'products', productIds: [P1] },
      { type: 'button', action: 'CHECKOUT' },
    ]);
  });

  it('add_to_cart: unknown ids, Rx, quantity bounds and bad args never reach the cart', async () => {
    const h = harness();
    await h.tools.exec(call('search_products', { query: 'feed' }));
    const code = async (args: Record<string, unknown>) =>
      body(await h.tools.exec(call('add_to_cart', args))).error_code;
    expect(await code({ product_id: P_RX, variant_id: V25, quantity: 1 })).toBe('RX_REQUIRED');
    expect(await code({ product_id: P1, variant_id: P1, quantity: 1 })).toBe('UNKNOWN_VARIANT');
    expect(await code({ product_id: P1, variant_id: V25, quantity: 11 })).toBe('QTY_LIMIT');
    expect(await code({ product_id: P1, variant_id: V25, quantity: 0 })).toBe('BAD_ARGS');
    expect(await code({ product_id: P1, variant_id: V25, qty: 2 })).toBe('BAD_ARGS');
    expect(h.appApi.addToCart).not.toHaveBeenCalled();
    expect(h.intents).toEqual([]);
  });

  it('add_to_cart writes the intent BEFORE the cart call, settles it, and adds once per turn', async () => {
    const h = harness();
    await h.tools.exec(call('search_products', { query: 'feed' }));
    const r = await h.tools.exec(
      call('add_to_cart', { product_id: P1, variant_id: V50, quantity: 2 }),
    );
    expect(body(r)).toMatchObject({ ok: true, added_quantity: 2, quantity_in_cart: 2 });
    expect(h.order).toEqual(['intent', 'cart']);
    expect(h.intents).toEqual([{ variantId: V50, quantity: 2, status: 'PENDING' }]);
    expect(h.deps.settleIntent).toHaveBeenCalledWith(V50, 'DONE');
    expect(h.tools.cartChanged).toBe(true);
    const again = await h.tools.exec(
      call('add_to_cart', { product_id: P1, variant_id: V50, quantity: 2 }),
    );
    expect(body(again).error_code).toBe('ALREADY_ADDED');
    expect(h.appApi.addToCart).toHaveBeenCalledTimes(1);
  });

  it('cart network failure leaves the intent PENDING (unknown outcome); a 4xx settles FAILED', async () => {
    const lost = harness(() => Promise.reject(new Error('socket hang up')));
    await lost.tools.exec(call('search_products', { query: 'feed' }));
    const r = await lost.tools.exec(
      call('add_to_cart', { product_id: P1, variant_id: V25, quantity: 1 }),
    );
    expect(body(r).error_code).toBe('CART_UNCONFIRMED');
    expect(lost.deps.settleIntent).not.toHaveBeenCalled();

    const stock = harness(() =>
      Promise.resolve({
        ok: false,
        status: 422,
        code: 'OUT_OF_STOCK',
        message: 'This item is out of stock',
      }),
    );
    await stock.tools.exec(call('search_products', { query: 'feed' }));
    const r2 = await stock.tools.exec(
      call('add_to_cart', { product_id: P1, variant_id: V25, quantity: 1 }),
    );
    expect(body(r2)).toEqual({ error_code: 'OUT_OF_STOCK', message: 'This item is out of stock' });
    expect(stock.deps.settleIntent).toHaveBeenCalledWith(V25, 'FAILED');
  });

  it('a lost lease stops the turn before the cart call', async () => {
    const h = harness();
    h.deps.recordIntent.mockRejectedValueOnce(new Error('lease lost'));
    await h.tools.exec(call('search_products', { query: 'feed' }));
    await expect(
      h.tools.exec(call('add_to_cart', { product_id: P1, variant_id: V25, quantity: 1 })),
    ).rejects.toThrow('lease lost');
    expect(h.appApi.addToCart).not.toHaveBeenCalled();
  });

  it('my_orders is compact: no address reaches the model', async () => {
    const h = harness();
    const r = await h.tools.exec(call('my_orders', { tab: 'active', limit: 3 }));
    expect(r.content).not.toContain('SECRET');
    expect(body(r).orders).toEqual([
      {
        order_no: 'ORD-26-1',
        status: 'CONFIRMED',
        payment_status: 'PAID',
        placed_at: 'x',
        total: '2200.00',
        item_count: 1,
        first_item: 'Feed',
      },
    ]);
  });

  it('replayed history: earlier search results are trusted again, errors are not', async () => {
    const h = harness();
    const searched = await h.tools.exec(call('search_products', { query: 'feed' }, 'c1'));
    const known = knownProducts([
      { kind: 'user', text: 'feed' },
      {
        kind: 'assistant',
        text: '',
        calls: [
          call('search_products', { query: 'feed' }, 'c1'),
          call('search_products', { query: 'x' }, 'c2'),
        ],
      },
      {
        kind: 'results',
        results: [
          searched,
          { id: 'c2', content: '{"products":[{"product_id":"evil"}]}', isError: true },
        ],
      },
    ]);
    expect([...known.keys()]).toEqual([P1, P_RX]);
    expect(known.get(P1)?.variants?.get(V25)).toEqual({ min: 1, max: 10 });
  });
});
