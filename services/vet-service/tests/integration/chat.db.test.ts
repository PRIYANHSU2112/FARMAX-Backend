import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';

import type { Database } from '@farmx/database/client';
import type { FastifyInstance } from 'fastify';
import type Joi from 'joi';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';

import { HeaderSchema, MessageSchema } from '../../src/features/chat/index.js';
import { bookingKit, slotAt } from './booking-kit.js';
import { DB_URL, buildTestApp, call, data, errorOf, farmer, farms, pushes } from './harness.js';

/**
 * D-63 phase 4 against Postgres + a real WebSocket: CONSULT_BOOKED opens the chat, gap-free seq
 * under ×10 parallel senders, clientMessageId replay (×5), history afterSeq / beforeSeq, receipts
 * monotonic, sync cursor, IDOR (farmer / vet / frames), DM window, outbox relay (at least once,
 * retry), offline push decision, socket ack / replay / receipts / typing not echoed, reconnect with
 * 150 messages caught up in order.
 */
const suite = DB_URL === undefined ? describe.skip : describe;

let app: FastifyInstance;
let db: Database;
let base = '';
const kit = bookingKit(() => app, 'Chat');

interface Frame {
  type: string;
  id?: string;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
}

/** A socket client that collects frames and awaits replies / pushes. */
class Client {
  readonly frames: Frame[] = [];
  private n = 0;

  private constructor(readonly ws: WebSocket) {
    ws.on('message', (raw: WebSocket.RawData) => {
      this.frames.push(JSON.parse((raw as Buffer).toString('utf8')) as Frame);
    });
  }

  static async open(token: string): Promise<Client> {
    const res = await call(app, 'POST', '/vet/chat/connect-token', token);
    const path = data<{ path: string }>(res).path.replace('/v1', '');
    return Client.connect(`${base}${path}`);
  }

  static async openVet(token: string): Promise<Client> {
    const res = await call(app, 'POST', '/vet/doctor/chat/connect-token', token);
    const path = data<{ path: string }>(res).path.replace('/v1', '');
    return Client.connect(`${base}${path}`);
  }

  private static connect(url: string): Promise<Client> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.once('open', () => {
        resolve(new Client(ws));
      });
      ws.once('unexpected-response', (_req, res) => {
        reject(new Error(`HTTP ${String(res.statusCode)}`));
      });
      ws.once('error', reject);
    });
  }

  request(type: string, payload?: unknown): Promise<Frame> {
    const id = `c${String((this.n += 1))}`;
    this.ws.send(JSON.stringify({ id, type, ...(payload === undefined ? {} : { data: payload }) }));
    return this.waitFor((f) => f.id === id);
  }

  async waitFor(match: (f: Frame) => boolean, timeoutMs = 3000): Promise<Frame> {
    const started = Date.now();
    for (;;) {
      const found = this.frames.find(match);
      if (found !== undefined) return found;
      if (Date.now() - started > timeoutMs)
        throw new Error(`timeout; frames: ${JSON.stringify(this.frames.map((f) => f.type))}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  close(): void {
    this.ws.close();
  }
}

const conforms = (schema: Joi.Schema, value: unknown) => {
  const { error } = schema.validate(value, { allowUnknown: false });
  expect(error?.message).toBeUndefined();
};

const drain = () => app.diContainer.resolve('realtimeService').drain();

suite('vet-service phase 4: chat (Postgres + WebSocket)', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    db = app.diContainer.resolve('db');
    await app.listen({ port: 0, host: '127.0.0.1' });
    base = `ws://127.0.0.1:${String((app.server.address() as AddressInfo).port)}`;
  });
  afterAll(async () => {
    await kit.cleanup(db);
    await app.close();
  });

  /** A booked consult → its conversation id (opened by the CONSULT_BOOKED card). */
  const consulted = async () => {
    const v = await kit.listedVet();
    const who = await kit.farmerWithFlock();
    const consultationId = await kit.booked(who, v.vetId, slotAt(3, '10:00'));
    const list = data<{ conversationId: string; vet: { vetId: string } }[]>(
      await call(app, 'GET', '/vet/me/doctors', who.f),
    );
    const conv = list.find((c) => c.vet.vetId === v.vetId);
    expect(conv).toBeDefined();
    return { ...v, ...who, consultationId, conversationId: conv?.conversationId ?? '' };
  };

  const send = (
    token: string,
    conversationId: string,
    body: string,
    clientMessageId = `m-${randomUUID()}`,
    doctor = false,
  ) =>
    call(
      app,
      'POST',
      `/vet/${doctor ? 'doctor/' : ''}conversations/${conversationId}/messages`,
      token,
      {
        clientMessageId,
        body,
      },
    );

  it('a booked consult opens the chat with a CONSULT_BOOKED card; both sides see it; Figma shapes', async () => {
    const c = await consulted();
    const header = data(await call(app, 'GET', `/vet/conversations/${c.conversationId}`, c.f));
    conforms(HeaderSchema, header);
    expect(header).toMatchObject({ canMessage: true, lastSeq: 1 });
    const page = data<{ messages: { kind: string; card: { type: string } | null }[] }>(
      await call(app, 'GET', `/vet/conversations/${c.conversationId}/messages`, c.f),
    );
    expect(page.messages[0]).toMatchObject({
      kind: 'SYSTEM_CARD',
      card: { type: 'CONSULT_BOOKED' },
    });
    for (const m of page.messages) conforms(MessageSchema, m);
    const vetList = data<{ conversationId: string }[]>(
      await call(app, 'GET', '/vet/doctor/conversations', c.doctor),
    );
    expect(vetList.map((x) => x.conversationId)).toContain(c.conversationId);
  });

  it('race: ×10 parallel senders on both sides → gap-free seq; ×5 same clientMessageId → one message', async () => {
    const c = await consulted();
    const res = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        i % 2 === 0
          ? send(c.f, c.conversationId, `farmer ${String(i)}`)
          : send(c.doctor, c.conversationId, `vet ${String(i)}`, undefined, true),
      ),
    );
    expect(res.every((r) => r.statusCode === 200)).toBe(true);
    const seqs = res
      .map((r) => data<{ message: { seq: number } }>(r).message.seq)
      .sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 10 }, (_, i) => i + 2));

    const id = `same-${randomUUID()}`;
    const again = await Promise.all(
      Array.from({ length: 5 }, () => send(c.f, c.conversationId, 'hello', id)),
    );
    const ids = new Set(
      again.map((r) => data<{ message: { messageId: string } }>(r).message.messageId),
    );
    expect(ids.size).toBe(1);
    expect(again.filter((r) => data<{ replayed: boolean }>(r).replayed)).toHaveLength(4);
    expect(await db.chatMessage.count({ where: { conversationId: c.conversationId } })).toBe(12);
  });

  it('history afterSeq / beforeSeq; receipts are monotonic; sync returns the changed chat', async () => {
    const c = await consulted();
    for (let i = 0; i < 5; i += 1) await send(c.f, c.conversationId, `m${String(i)}`);
    const after = data<{ messages: { seq: number }[]; hasMore: boolean }>(
      await call(
        app,
        'GET',
        `/vet/conversations/${c.conversationId}/messages?afterSeq=2&limit=2`,
        c.f,
      ),
    );
    expect(after.messages.map((m) => m.seq)).toEqual([3, 4]);
    expect(after.hasMore).toBe(true);
    const before = data<{ messages: { seq: number }[] }>(
      await call(
        app,
        'GET',
        `/vet/conversations/${c.conversationId}/messages?beforeSeq=4&limit=2`,
        c.f,
      ),
    );
    expect(before.messages.map((m) => m.seq)).toEqual([2, 3]);

    const r = (type: string, seq: number) =>
      call(app, 'POST', `/vet/doctor/conversations/${c.conversationId}/receipts`, c.doctor, {
        type,
        seq,
      });
    expect(data(await r('READ', 4))).toMatchObject({ lastReadSeq: 4, lastDeliveredSeq: 4 });
    expect(data(await r('READ', 2))).toMatchObject({ lastReadSeq: 4 });
    expect(data(await r('DELIVERED', 99))).toMatchObject({ lastDeliveredSeq: 6, lastReadSeq: 4 });

    const s1 = data<{ items: { conversationId: string }[]; cursor: string }>(
      await call(app, 'GET', '/vet/me/chat/sync', c.f),
    );
    expect(s1.items.map((x) => x.conversationId)).toContain(c.conversationId);
    const s2 = data<{ items: unknown[] }>(
      await call(app, 'GET', `/vet/me/chat/sync?cursor=${s1.cursor}`, c.f),
    );
    expect(s2.items).toHaveLength(0);
    await send(c.doctor, c.conversationId, 'new', undefined, true);
    const s3 = data<{ items: { conversationId: string; unread: number }[] }>(
      await call(app, 'GET', `/vet/me/chat/sync?cursor=${s1.cursor}`, c.f),
    );
    expect(s3.items.map((x) => x.conversationId)).toEqual([c.conversationId]);
  });

  it('IDOR + rules: other farmer / other vet → 404; never consulted → 409; DM window closed → 409', async () => {
    const c = await consulted();
    const other = farmer();
    for (const res of [
      await call(app, 'GET', `/vet/conversations/${c.conversationId}`, other),
      await call(app, 'GET', `/vet/conversations/${c.conversationId}/messages`, other),
      await send(other, c.conversationId, 'hi'),
    ])
      expect(res.statusCode).toBe(404);
    const otherVet = await kit.listedVet();
    expect(
      (await call(app, 'GET', `/vet/doctor/conversations/${c.conversationId}`, otherVet.doctor))
        .statusCode,
    ).toBe(404);
    const start = await call(app, 'POST', '/vet/conversations', c.f, {
      farmId: c.farmId,
      vetId: otherVet.vetId,
    });
    expect(errorOf(start).details?.reason).toBe('NOT_CONSULTED');
    expect(
      (await call(app, 'POST', '/vet/conversations', c.f, { farmId: c.farmId, vetId: c.vetId }))
        .statusCode,
    ).toBe(200);

    const old = new Date(Date.now() - 200 * 86_400_000);
    await db.consultation.update({
      where: { id: c.consultationId },
      data: {
        slotStart: old,
        slotEnd: new Date(old.getTime() + 1_800_000),
        blockedUntil: new Date(old.getTime() + 1_800_000),
        createdAt: old,
      },
    });
    expect(errorOf(await send(c.f, c.conversationId, 'late')).details?.reason).toBe(
      'DM_WINDOW_CLOSED',
    );
    expect(
      (await call(app, 'GET', `/vet/conversations/${c.conversationId}/messages`, c.f)).statusCode,
    ).toBe(200);
  });

  it('outbox: relay publishes once, retries a failed publish; offline push only while undelivered', async () => {
    const c = await consulted();
    await drain();
    const hub = app.diContainer.resolve('realtimeHub');
    const real = hub.deliver.bind(hub);
    let fail = true;
    hub.deliver = (...args: Parameters<typeof hub.deliver>) => {
      if (fail) {
        fail = false;
        return Promise.reject(new Error('redis down'));
      }
      return real(...args);
    };
    const pushedBefore = pushes.length;
    const sent = await send(c.doctor, c.conversationId, 'Give 1 ml per 4 L water', undefined, true);
    expect(sent.statusCode).toBe(200);
    await drain();
    const retry = await db.vetOutbox.findFirst({
      where: { attempts: { gt: 0 }, publishedAt: null },
      orderBy: { id: 'desc' },
    });
    expect(retry?.lastError).toMatch(/redis down/);
    await db.vetOutbox.updateMany({
      where: { publishedAt: null },
      data: { nextAttemptAt: new Date() },
    });
    await drain();
    hub.deliver = real;
    expect(await db.vetOutbox.count({ where: { publishedAt: null } })).toBe(0);
    expect(pushes.slice(pushedBefore).some((p) => p.conversationId === c.conversationId)).toBe(
      true,
    );

    const chat = app.diContainer.resolve('chatService');
    const farmerUser = c.f;
    expect(await chat.offlineCheck(c.conversationId, farmerUser)).toEqual({ reschedule: false });
    expect(
      await db.outboxEvent.count({
        where: {
          type: 'vet.chat_message_unread.v1',
          payload: { path: ['data', 'conversationId'], equals: c.conversationId },
        },
      }),
    ).toBe(1);
    const header = data<{ lastSeq: number }>(
      await call(app, 'GET', `/vet/conversations/${c.conversationId}`, c.f),
    );
    await call(app, 'POST', `/vet/conversations/${c.conversationId}/receipts`, c.f, {
      type: 'DELIVERED',
      seq: header.lastSeq,
    });
    await chat.offlineCheck(c.conversationId, farmerUser);
    expect(
      await db.outboxEvent.count({
        where: {
          type: 'vet.chat_message_unread.v1',
          payload: { path: ['data', 'conversationId'], equals: c.conversationId },
        },
      }),
    ).toBe(1);
  });

  it('socket: send + replay ack, message.new to the other side, receipts, typing not echoed, per-frame access', async () => {
    const c = await consulted();
    const fc = await Client.open(c.f);
    const vc = await Client.openVet(c.doctor);
    try {
      expect(
        (await fc.request('conv.subscribe', { conversationId: c.conversationId, afterSeq: 0 }))
          .type,
      ).toBe('ack');
      expect((await vc.request('conv.subscribe', { conversationId: c.conversationId })).type).toBe(
        'ack',
      );
      const ack = await vc.request('message.send', {
        conversationId: c.conversationId,
        clientMessageId: 'ws-msg-0001',
        body: 'Isolate Shed 3',
      });
      expect(ack.data).toMatchObject({ replayed: false });
      const replay = await vc.request('message.send', {
        conversationId: c.conversationId,
        clientMessageId: 'ws-msg-0001',
        body: 'Isolate Shed 3',
      });
      expect(replay.data).toMatchObject({ replayed: true });
      await drain();
      const pushed = await fc.waitFor(
        (f) => f.type === 'message.new' && f.data?.body === 'Isolate Shed 3',
      );
      const seq = pushed.data?.seq as number;
      await fc.request('message.read', { conversationId: c.conversationId, seq });
      await drain();
      await vc.waitFor((f) => f.type === 'receipt' && f.data?.lastReadSeq === seq);
      await vc.request('typing', { conversationId: c.conversationId, state: 'start' });
      await fc.waitFor((f) => f.type === 'typing');
      expect(vc.frames.some((f) => f.type === 'typing')).toBe(false);

      const intruder = await Client.open(farmer());
      const denied = await intruder.request('conv.subscribe', { conversationId: c.conversationId });
      expect(denied.type).toBe('error');
      expect(denied.error?.code).toBe('NOT_FOUND');
      intruder.close();
    } finally {
      fc.close();
      vc.close();
    }
  });

  it('farm owner changed (#11 / #45): access and sockets end at once, no offline push; an old event cannot lock the new owner out', async () => {
    const c = await consulted();
    const fc = await Client.open(c.f);
    const closed = new Promise<number>((resolve) =>
      fc.ws.once('close', (code: number) => {
        resolve(code);
      }),
    );
    expect((await fc.request('conv.subscribe', { conversationId: c.conversationId })).type).toBe(
      'ack',
    );
    expect((await send(c.f, c.conversationId, 'before')).statusCode).toBe(200);

    // farm-service moved the farm; the cached decision (60 s) would still allow the old owner.
    const buyer = farmer();
    const farm = farms.get(c.farmId);
    if (farm === undefined) throw new Error('no farm');
    farms.set(c.farmId, { ...farm, owner: { ...farm.owner, userId: buyer } });
    const chat = app.diContainer.resolve('chatService');
    await chat.onFarmChanged({ farmId: c.farmId, ownerUserId: buyer, status: 'ACTIVE' });
    expect(await closed).toBeGreaterThanOrEqual(4000);
    expect((await send(c.f, c.conversationId, 'after')).statusCode).toBe(404);
    expect((await call(app, 'GET', `/vet/conversations/${c.conversationId}`, c.f)).statusCode).toBe(
      404,
    );

    const before = await db.outboxEvent.count({ where: { type: 'vet.chat_message_unread.v1' } });
    await send(c.doctor, c.conversationId, 'for the old owner?', undefined, true);
    await chat.offlineCheck(c.conversationId, c.f);
    expect(await db.outboxEvent.count({ where: { type: 'vet.chat_message_unread.v1' } })).toBe(
      before,
    );

    // A late, older snapshot naming the previous owner changes nothing: access is re-decided live.
    await chat.onFarmChanged({ farmId: c.farmId, ownerUserId: c.f, status: 'ACTIVE' });
    expect((await send(c.f, c.conversationId, 'still out')).statusCode).toBe(404);
  });

  it('reconnect: 150 messages sent while offline arrive in order (100 on subscribe + REST paging)', async () => {
    const c = await consulted();
    const header = data<{ lastSeq: number }>(
      await call(app, 'GET', `/vet/conversations/${c.conversationId}`, c.f),
    );
    const from = header.lastSeq;
    for (let i = 0; i < 150; i += 1)
      await send(
        c.doctor,
        c.conversationId,
        `dose ${String(i)}`,
        `bulk-${String(i).padStart(4, '0')}-${randomUUID().slice(0, 8)}`,
        true,
      );
    const fc = await Client.open(c.f);
    try {
      const ack = await fc.request('conv.subscribe', {
        conversationId: c.conversationId,
        afterSeq: from,
      });
      const first = (ack.data?.messages as { seq: number }[]).map((m) => m.seq);
      expect(first).toHaveLength(100);
      expect(ack.data?.hasMore).toBe(true);
      const rest = data<{ messages: { seq: number }[]; hasMore: boolean }>(
        await call(
          app,
          'GET',
          `/vet/conversations/${c.conversationId}/messages?afterSeq=${String(first.at(-1))}&limit=100`,
          c.f,
        ),
      );
      const all = [...first, ...rest.messages.map((m) => m.seq)];
      expect(all).toEqual(Array.from({ length: 150 }, (_, i) => from + 1 + i));
      expect(rest.hasMore).toBe(false);
    } finally {
      fc.close();
    }
  });
});
