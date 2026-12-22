import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { ValidationError } from '@farmx/common/errors';
import { io as connect, type Socket } from 'socket.io-client';
import { afterEach, describe, expect, it } from 'vitest';

import type { RealtimeClient } from '../connection.js';
import { RealtimeHub } from '../hub.js';
import type { FrameHandlers } from '../server.js';
import { type RealtimeAck, SocketIoRealtimeServer } from '../socketio.js';
import type { ConnectTokens, RealtimePrincipal } from '../tokens.js';

const logger = { warn: () => undefined, error: () => undefined, debug: () => undefined } as never;
/** Redis is "down": counters and rate limits fail open, as in production. */
const redis = () =>
  ({
    multi: () => {
      throw new Error('down');
    },
    pipeline: () => ({ expire: () => undefined, exec: () => Promise.resolve([]) }),
  }) as never;

const principal = (userId: string, tags: string[] = []): RealtimePrincipal => ({
  userId,
  userType: 'VET',
  sessionId: `s-${userId}`,
  app: 'VET',
  tags,
});
/** Token "t:<userId>" → that user, once (single use, like ConnectTokens). */
const tokens = () => {
  const used = new Set<string>();
  return {
    consume: (token: string) => {
      if (!token.startsWith('t:') || used.has(token)) return Promise.resolve(null);
      used.add(token);
      return Promise.resolve(principal(token.slice(2), ['vet']));
    },
  } as unknown as ConnectTokens;
};

const handlers: FrameHandlers<RealtimeClient> = {
  'room.join': {
    parse: (d) => {
      const room = (d as { room?: unknown } | undefined)?.room;
      if (typeof room !== 'string')
        throw new ValidationError([{ path: 'data.room', message: 'required' }]);
      return room;
    },
    handle: (conn, room: string) => ({ joined: conn.join(room) }),
  },
  whoami: { handle: (conn) => ({ userId: conn.principal.userId, vet: conn.hasTag('vet') }) },
};

const open: { http: Server; server: SocketIoRealtimeServer }[] = [];
const clients: Socket[] = [];

async function start(hub: RealtimeHub, revalidate?: () => Promise<boolean>) {
  const http = createServer();
  const server = new SocketIoRealtimeServer({
    path: '/vet/socket.io',
    logger,
    redis,
    hub,
    tokens: tokens(),
    handlers,
    allowedOrigins: ['https://admin.farmx.example'],
    keys: { connections: (u) => `c:${u}`, rateLimit: (u) => `r:${u}` },
    ...(revalidate === undefined ? {} : { revalidate, limits: { revalidateMs: 50 } }),
  });
  server.attach(http);
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  open.push({ http, server });
  return `http://127.0.0.1:${String((http.address() as AddressInfo).port)}`;
}

function client(url: string, token: string, origin?: string): Socket {
  const socket = connect(url, {
    path: '/vet/socket.io',
    transports: ['websocket'],
    auth: { token },
    reconnection: false,
    ...(origin === undefined ? {} : { extraHeaders: { origin } }),
  });
  clients.push(socket);
  return socket;
}

const connected = (s: Socket) =>
  new Promise<void>((resolve, reject) => {
    s.once('ready', () => {
      resolve();
    });
    s.once('connect_error', reject);
  });
const ack = (s: Socket, type: string, data?: unknown) =>
  s.timeout(2000).emitWithAck(type, data) as Promise<RealtimeAck>;
const next = (s: Socket, event: string) =>
  new Promise<unknown>((resolve) =>
    s.once(event, (d: unknown) => {
      resolve(d);
    }),
  );

afterEach(async () => {
  for (const c of clients.splice(0)) c.disconnect();
  for (const { http, server } of open.splice(0)) {
    await server.close();
    await new Promise((r) => http.close(r));
  }
});

describe('Socket.IO realtime server', () => {
  it('authenticates once per token, acks handlers and maps errors', async () => {
    const url = await start(new RealtimeHub({ redis, channel: 'c', logger, transport: 'local' }));
    const a = client(url, 't:u1');
    await connected(a);
    expect(await ack(a, 'whoami')).toEqual({ ok: true, data: { userId: 'u1', vet: true } });
    expect(await ack(a, 'room.join', {})).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_ERROR' },
    });
    expect(await ack(a, 'nope', {})).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });

    const replay = client(url, 't:u1'); // the same token again
    await expect(connected(replay)).rejects.toMatchObject({ data: { code: 'UNAUTHORIZED' } });
    const browser = client(url, 't:u9', 'https://evil.example');
    await expect(connected(browser)).rejects.toBeDefined();
  });

  it('fans out through one hub to sockets on every server, and leaves rooms on access loss', async () => {
    const hub = new RealtimeHub({ redis, channel: 'c', logger, transport: 'local' });
    const [one, two] = [await start(hub), await start(hub)]; // two "replicas", one hub
    const vet = client(one, 't:vet');
    const farmer = client(two, 't:farmer');
    await Promise.all([connected(vet), connected(farmer)]);
    await ack(vet, 'room.join', { room: 'conv:1' });
    await ack(farmer, 'room.join', { room: 'conv:1' });

    const both = Promise.all([next(vet, 'message.new'), next(farmer, 'message.new')]);
    await hub.deliver('conv:1', 'message.new', { seq: 1 });
    expect(await both).toEqual([{ seq: 1 }, { seq: 1 }]);

    await hub.deliverLeave('vet', ['conv:1']); // the consult went to another vet
    const farmerOnly = next(farmer, 'message.new');
    let vetGot = false;
    vet.on('message.new', () => (vetGot = true));
    await hub.deliver('conv:1', 'message.new', { seq: 2 });
    expect(await farmerOnly).toEqual({ seq: 2 });
    await new Promise((r) => setTimeout(r, 50));
    expect(vetGot).toBe(false);

    await hub.deliver('user:farmer', 'badges', { chats: 1 }); // the automatic user room
    expect(await next(farmer, 'badges')).toEqual({ chats: 1 });
  });

  it('tells a revoked socket why, then closes it', async () => {
    let valid = true;
    const url = await start(
      new RealtimeHub({ redis, channel: 'c', logger, transport: 'local' }),
      () => Promise.resolve(valid),
    );
    const s = client(url, 't:u2');
    await connected(s);
    const revoked = next(s, 'session.revoked');
    const gone = next(s, 'disconnect');
    valid = false;
    expect(await revoked).toMatchObject({ code: 4001 });
    await gone;
  });
});
