import { generateKeyPairSync, verify } from 'node:crypto';

import { createLogger } from '@farmx/common/logger';
import { describe, expect, it, vi } from 'vitest';

import { ApnsVoipProvider } from '../../src/adapters/providers/apns.js';
import { fcmMessage } from '../../src/adapters/providers/fcm.js';
import type { PushResult } from '../../src/adapters/providers/types.js';
import {
  type UrgentPushJob,
  UrgentPushService,
} from '../../src/features/notifications/notifications.urgent.js';

const logger = createLogger({ service: 'test', level: 'silent', appEnv: 'local', version: '0' });
const result = (over: Partial<PushResult> = {}): PushResult => ({
  sent: 1,
  providerMessageId: 'm',
  invalidTokenIds: [],
  retryable: false,
  error: null,
  ...over,
});

describe('D-81 urgent push lane', () => {
  it('FCM: an urgent message is data-only with TTL and collapse key; a normal one keeps its banner', () => {
    const base = { tokens: [], title: 'T', body: 'B', data: { a: '1' } };
    expect(
      fcmMessage('tok', { ...base, urgent: { ttlSeconds: 40, collapseKey: 'ring-s1' } }),
    ).toEqual({
      token: 'tok',
      data: { a: '1' },
      android: { priority: 'HIGH', ttl: '40s', collapse_key: 'ring-s1' },
    });
    expect(fcmMessage('tok', base)).toMatchObject({ notification: { title: 'T', body: 'B' } });
  });

  it('APNs: the provider token is an ES256 JWT that verifies with the key, cached for 50 min', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const apns = new ApnsVoipProvider(
      {
        keyId: 'ABCDEFGHIJ',
        teamId: 'TEAM123456',
        privateKeyBase64: Buffer.from(pem).toString('base64'),
        topic: 'com.farmx.vet.voip',
        production: false,
        timeoutMs: 1000,
      },
      logger,
    );
    const now = Date.now();
    const jwt = apns.providerToken(now);
    const [h = '', c = '', s = ''] = jwt.split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({
      alg: 'ES256',
      kid: 'ABCDEFGHIJ',
    });
    expect(JSON.parse(Buffer.from(c, 'base64url').toString())).toMatchObject({ iss: 'TEAM123456' });
    expect(
      verify(
        'sha256',
        Buffer.from(`${h}.${c}`),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(s, 'base64url'),
      ),
    ).toBe(true);
    expect(apns.providerToken(now + 49 * 60_000)).toBe(jwt);
    expect(apns.providerToken(now + 51 * 60_000)).not.toBe(jwt);
  });

  const service = (tokens: { id: string; token: string; kind: 'FCM' | 'APNS_VOIP' }[]) => {
    const push = {
      name: 'fcm',
      send: vi.fn<(req: unknown) => Promise<ReturnType<typeof result>>>(async () => result()),
    };
    const voip = {
      name: 'apns-voip',
      send: vi.fn<(req: unknown) => Promise<ReturnType<typeof result>>>(async () => result()),
    };
    const devicesService = {
      urgentTargets: vi.fn(async () => tokens),
      revokeDead: vi.fn(async () => {}),
    };
    const add = vi.fn(async () => ({}));
    const s = new UrgentPushService({
      devicesService,
      providers: { push, voip, email: null, sms: null },
      queues: { queue: () => ({ add }) },
      logger,
    } as unknown as ConstructorParameters<typeof UrgentPushService>[0]);
    return { s, push, voip, devicesService, add };
  };
  const job = (ttlMs: number): UrgentPushJob => ({
    userIds: ['u1'],
    app: 'VET',
    type: 'vet.call.ring',
    data: { sessionId: 's1' },
    collapseKey: 'ring-s1',
    expiresAt: new Date(Date.now() + ttlMs).toISOString(),
  });

  it('sends FCM and VoIP tokens to their providers, revokes dead tokens, drops a late ring', async () => {
    const { s, push, voip, devicesService } = service([
      { id: 'd1', token: 'f', kind: 'FCM' },
      { id: 'd2', token: 'v', kind: 'APNS_VOIP' },
    ]);
    push.send.mockResolvedValueOnce(result({ invalidTokenIds: ['d1'], sent: 0 }));
    expect(await s.send(job(40_000))).toEqual({ sent: 1 });
    expect(push.send.mock.calls[0]?.[0]).toMatchObject({
      tokens: [{ id: 'd1' }],
      data: { sessionId: 's1', type: 'vet.call.ring' },
      urgent: { collapseKey: 'ring-s1' },
    });
    expect(voip.send.mock.calls[0]?.[0]).toMatchObject({ tokens: [{ id: 'd2' }] });
    expect(devicesService.revokeDead).toHaveBeenCalledWith(['d1']);

    expect(await s.send(job(-1))).toEqual({ sent: 0 });
    expect(devicesService.urgentTargets).toHaveBeenCalledTimes(1);
  });

  it('throws (BullMQ retries) only when nothing was sent and a retry may help', async () => {
    const { s, push } = service([{ id: 'd1', token: 'f', kind: 'FCM' }]);
    push.send.mockResolvedValueOnce(
      result({ sent: 0, retryable: true, error: { code: 'UNAVAILABLE', message: '' } }),
    );
    await expect(s.send(job(40_000))).rejects.toThrow('UNAVAILABLE');
  });

  it('enqueues with the idempotency key as the job id and an absolute expiry', async () => {
    const { s, add } = service([]);
    const out = await s.enqueue({
      userIds: ['u1'],
      app: 'VET',
      type: 'vet.call.ring',
      data: {},
      ttlSeconds: 45,
      collapseKey: 'ring-s1',
      idempotencyKey: 'rtc-ring-s1-1',
    });
    expect(add).toHaveBeenCalledWith(
      'urgent',
      expect.objectContaining({ expiresAt: out.expiresAt }),
      expect.objectContaining({ jobId: 'rtc-ring-s1-1' }),
    );
  });
});
