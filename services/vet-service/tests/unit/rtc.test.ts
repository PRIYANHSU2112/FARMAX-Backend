import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { ringJobId } from '../../src/adapters/rtc-timers.js';
import {
  createRtc,
  mediaKeys,
  newChannel,
  newUid,
  verifyAgoraSignature,
} from '../../src/adapters/rtc.js';
import { callsOf } from '../../src/features/vetapp/vetapp.mappers.js';

const SECRET = 'm'.repeat(40);

describe('in-app calls (D-81 P4)', () => {
  it('media key + salt: the same for both participants of a session, different per session', () => {
    const a = mediaKeys(SECRET, 'session-a');
    expect(mediaKeys(SECRET, 'session-a')).toEqual(a);
    expect(mediaKeys(SECRET, 'session-b').key).not.toBe(a.key);
    expect(mediaKeys('x'.repeat(40), 'session-a').key).not.toBe(a.key);
    expect(a.mode).toBe('AES_256_GCM2');
    expect(a.key).toMatch(/^[0-9a-f]{64}$/);
    expect(Buffer.from(a.salt, 'base64')).toHaveLength(32);
  });

  it('Agora webhook signature: HMAC-SHA256 of the raw body, nothing else passes', () => {
    const raw = Buffer.from('{"noticeId":"n1","eventType":104}');
    const sig = createHmac('sha256', SECRET).update(raw).digest('hex');
    expect(verifyAgoraSignature(SECRET, raw, sig)).toBe(true);
    expect(verifyAgoraSignature(SECRET, raw, sig.toUpperCase())).toBe(true);
    expect(verifyAgoraSignature(SECRET, Buffer.from(`${raw.toString()} `), sig)).toBe(false);
    expect(verifyAgoraSignature(SECRET, raw, undefined)).toBe(false);
    expect(verifyAgoraSignature(undefined, raw, sig)).toBe(false);
  });

  it('Agora tokens: AccessToken2 from the official builder; none / mock / missing keys', () => {
    const agora = createRtc({
      RTC_PROVIDER: 'agora',
      AGORA_APP_ID: 'a'.repeat(32),
      AGORA_APP_CERTIFICATE: 'b'.repeat(32),
    } as never);
    expect(agora?.name).toBe('agora');
    expect(agora?.token(newChannel(), 1234, 3600)).toMatch(/^007/);
    expect(createRtc({ RTC_PROVIDER: 'none' } as never)).toBeNull();
    expect(createRtc({ RTC_PROVIDER: 'agora' } as never)).toBeNull();
    expect(createRtc({ RTC_PROVIDER: 'mock' } as never)?.token('c1', 7, 60)).toBe('mock.c1.7.60');
  });

  it('channel names, uids and the ring job id (BullMQ refuses ":")', () => {
    expect(newChannel()).toMatch(/^[0-9a-f]{32}$/);
    expect(newChannel()).not.toBe(newChannel());
    for (let i = 0; i < 200; i += 1) {
      const uid = newUid();
      expect(uid).toBeGreaterThan(0);
      expect(uid).toBeLessThan(2 ** 31);
    }
    expect(ringJobId('0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9501')).not.toContain(':');
  });

  it('call log: in-app outcomes map to the app, a cancelled ring is dropped, oldest first', () => {
    const at = (m: number) => new Date(Date.UTC(2026, 11, 22, 6, m));
    expect(
      callsOf([
        { id: 'r2', status: 'MISSED', connectedSec: 0, createdAt: at(5), mode: 'VIDEO' },
        { id: 'p1', status: 'COMPLETED', connectedSec: 300, createdAt: at(1) },
        { id: 'r1', status: 'ENDED', connectedSec: 42, createdAt: at(3), mode: 'VIDEO' },
        { id: 'r3', status: 'CANCELLED', connectedSec: 0, createdAt: at(6), mode: 'VOICE' },
        { id: 'r4', status: 'DECLINED', connectedSec: 0, createdAt: at(7), mode: 'VOICE' },
      ]).map((c) => [c.id, c.mode, c.outcome, c.seconds]),
    ).toEqual([
      ['p1', 'VOICE', 'COMPLETED', 300],
      ['r1', 'VIDEO', 'COMPLETED', 42],
      ['r2', 'VIDEO', 'NO_ANSWER', 0],
      ['r4', 'VOICE', 'DECLINED', 0],
    ]);
  });
});
