import { describe, expect, it } from 'vitest';

import { canonicalJson, hmacJson, sameSignature } from '../../src/adapters/jcs.js';
import { receiptProblem } from '../../src/adapters/media-client.js';
import { requireBookableMode } from '../../src/adapters/modes.js';
import { MockTelephony } from '../../src/adapters/telephony.js';
import { allowedFrom, canMove } from '../../src/adapters/transitions.js';
import { ruleCovers } from '../../src/features/availability/availability.rules.js';
import { CALL_RANK, STATUS_OF_EVENT } from '../../src/features/calls/calls.types.js';
import {
  docNo,
  farmerCancelRefund,
  istTimeOf,
  istYear,
  paiseOf,
  violationOf,
  waitMinutesOf,
} from '../../src/features/consultations/consultations.rules.js';
import { CONSULTATION_TRANSITIONS as T } from '../../src/features/consultations/consultations.transitions.js';

describe('document numbers + money', () => {
  it('VC-yy-NNNN, growing past 9999', () => {
    expect(docNo('VC', 2026, 618)).toBe('VC-26-0618');
    expect(docNo('RX', 2026, 12345)).toBe('RX-26-12345');
  });
  it('IST year turns at IST midnight, not UTC', () => {
    expect(istYear(new Date('2026-12-31T18:29:59.000Z'))).toBe(2026);
    expect(istYear(new Date('2026-12-31T18:30:00.000Z'))).toBe(2027);
  });
  it('paise are exact (no float)', () => {
    expect(paiseOf('299.00')).toBe(29900);
    expect(paiseOf('0.10')).toBe(10);
    expect(() => paiseOf('299.1')).toThrow();
  });
  it('IST chip time', () => {
    expect(istTimeOf(new Date('2026-12-01T06:00:00.000Z'))).toBe('11:30');
  });
});

describe('farmer cancel refund window', () => {
  const base = { now: new Date('2026-12-01T00:00:00.000Z'), fullRefundMinutes: 120, fee: '299.00' };
  it('instant waiting / assigned → full', () => {
    expect(farmerCancelRefund({ ...base, status: 'WAITING', slotStart: null })).toBe('299.00');
    expect(farmerCancelRefund({ ...base, status: 'ASSIGNED', slotStart: null })).toBe('299.00');
  });
  it('booked: full only inside the window', () => {
    const early = new Date('2026-12-01T02:00:00.000Z');
    const late = new Date('2026-12-01T01:59:00.000Z');
    expect(farmerCancelRefund({ ...base, status: 'BOOKED', slotStart: early })).toBe('299.00');
    expect(farmerCancelRefund({ ...base, status: 'BOOKED', slotStart: late })).toBeNull();
  });
  it('nothing paid yet → no refund', () => {
    expect(farmerCancelRefund({ ...base, status: 'HOLD', slotStart: null })).toBeNull();
    expect(farmerCancelRefund({ ...base, status: 'PENDING_PAYMENT', slotStart: null })).toBeNull();
  });
});

describe('constraint mapping (savepoint helper)', () => {
  it('23P01 / the no-overlap constraint → EXCLUSION', () => {
    expect(
      violationOf(
        new Error('conflicting key value violates exclusion constraint "consultations_no_overlap"'),
      ),
    ).toEqual({ kind: 'EXCLUSION' });
    const e = Object.assign(new Error('raw query failed'), { meta: { code: '23P01' } });
    expect(violationOf(e)?.kind).toBe('EXCLUSION');
  });
  it('23505 / P2002 → UNIQUE with the text', () => {
    const e = Object.assign(new Error('Unique constraint failed on the fields: (`farmerUserId`)'), {
      code: 'P2002',
    });
    const v = violationOf(e);
    expect(v?.kind).toBe('UNIQUE');
  });
  it('anything else → null (rethrown)', () => {
    expect(violationOf(new Error('connection reset'))).toBeNull();
  });
});

describe('instant wait estimate', () => {
  const s = { assignStartMinutes: 5, instantSlotMinutes: 20 };
  it('null when nobody is online', () => {
    expect(waitMinutesOf(0, 0, s)).toBeNull();
    expect(waitMinutesOf(3, null, s)).toBeNull();
  });
  it('free vets → the accept window; a full round adds a session', () => {
    expect(waitMinutesOf(1, 3, s)).toBe(5);
    expect(waitMinutesOf(3, 3, s)).toBe(25);
    expect(waitMinutesOf(6, 3, s)).toBe(45);
  });
});

describe('consultation state machine', () => {
  it('late capture is system-only (#15)', () => {
    expect(canMove(T, 'PAYMENT_FAILED', 'BOOKED')).toBe(false);
    expect(canMove(T, 'PAYMENT_FAILED', 'BOOKED', 'LATE_CAPTURE')).toBe(true);
  });
  it('re-queue is system-only (#39)', () => {
    expect(allowedFrom(T, 'WAITING')).toEqual(['PENDING_PAYMENT']);
    expect(allowedFrom(T, 'WAITING', 'ASSIGN_TIMEOUT').sort()).toEqual([
      'ASSIGNED',
      'PENDING_PAYMENT',
    ]);
  });
  it('terminal states have no way out', () => {
    for (const s of [
      'COMPLETED',
      'EXPIRED',
      'TIMED_OUT',
      'CANCELLED_BY_FARMER',
      'NO_SHOW_VET',
    ] as const)
      expect(T.edges.some((e) => e.from === s)).toBe(false);
  });
});

describe('availability rule cover (BOOKINGS_AFFECTED)', () => {
  // Tue 2026-12-01 09:00–13:00 IST, 30-minute slots, VOICE + CHAT.
  const rules = [
    {
      weekday: 2,
      startMinute: 540,
      endMinute: 780,
      slotMinutes: 30,
      modes: ['VOICE', 'CHAT'] as const,
      validFrom: null,
      validTo: null,
    },
  ];
  const at = (iso: string, mins = 30) => ({
    start: new Date(iso),
    end: new Date(new Date(iso).getTime() + mins * 60_000),
  });
  it('covered inside the window and mode', () => {
    expect(
      ruleCovers(rules, ['VOICE', 'CHAT'], { ...at('2026-12-01T06:00:00.000Z'), mode: 'VOICE' }),
    ).toBe(true);
  });
  it('outside the window, another weekday, or a mode the rule lacks → not covered', () => {
    expect(ruleCovers(rules, ['VOICE'], { ...at('2026-12-01T07:30:00.000Z'), mode: 'VOICE' })).toBe(
      false,
    );
    expect(ruleCovers(rules, ['VOICE'], { ...at('2026-12-02T06:00:00.000Z'), mode: 'VOICE' })).toBe(
      false,
    );
    expect(
      ruleCovers(rules, ['VOICE', 'VIDEO'], { ...at('2026-12-01T06:00:00.000Z'), mode: 'VIDEO' }),
    ).toBe(false);
  });
});

describe('modes before payment (#55)', () => {
  it('VIDEO needs in-app calls (D-81 P4); VOICE needs in-app calls or a vendor', () => {
    expect(() => {
      requireBookableMode({ TELEPHONY_PROVIDER: 'none', RTC_PROVIDER: 'agora' }, 'VIDEO');
    }).not.toThrow();
    expect(() => {
      requireBookableMode({ TELEPHONY_PROVIDER: 'none', RTC_PROVIDER: 'agora' }, 'VOICE');
    }).not.toThrow();
    expect(() => {
      requireBookableMode({ TELEPHONY_PROVIDER: 'mock', RTC_PROVIDER: 'none' }, 'VIDEO');
    }).toThrow(/VIDEO/);
    expect(() => {
      requireBookableMode({ TELEPHONY_PROVIDER: 'mock' }, 'VIDEO');
    }).toThrow(/VIDEO/);
    expect(() => {
      requireBookableMode({ TELEPHONY_PROVIDER: 'none' }, 'VOICE');
    }).toThrow();
    expect(() => {
      requireBookableMode({ TELEPHONY_PROVIDER: 'mock' }, 'VOICE');
    }).not.toThrow();
    expect(() => {
      requireBookableMode({ TELEPHONY_PROVIDER: 'none' }, 'CHAT');
    }).not.toThrow();
  });
});

describe('signed webhooks (canonical JSON)', () => {
  it('the signature ignores key order', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
    expect(hmacJson('s'.repeat(32), { a: 1, b: 2 })).toBe(hmacJson('s'.repeat(32), { b: 2, a: 1 }));
  });
  it('mock vendor verifies its own signature only', () => {
    const tel = new MockTelephony('k'.repeat(32));
    const ev = { callId: 'mock_1', event: 'ANSWERED', occurredAt: '2026-12-01T06:00:00.000Z' };
    expect(tel.verify(ev, tel.sign(ev))).toBe(true);
    expect(tel.verify({ ...ev, event: 'COMPLETED' }, tel.sign(ev))).toBe(false);
    expect(tel.verify(ev, undefined)).toBe(false);
    expect(new MockTelephony(undefined).verify(ev, tel.sign(ev))).toBe(false);
    expect(sameSignature('ab'.repeat(32), 'zz')).toBe(false);
  });
  it('call events only move forward', () => {
    expect(CALL_RANK[STATUS_OF_EVENT.COMPLETED]).toBeGreaterThan(
      CALL_RANK[STATUS_OF_EVENT.ANSWERED],
    );
    expect(CALL_RANK[STATUS_OF_EVENT.RINGING]).toBeLessThan(CALL_RANK[STATUS_OF_EVENT.NO_ANSWER]);
  });
});

describe('vet_clinical receipts', () => {
  const now = 1_000;
  const p = (over: Record<string, unknown>) => ({
    purpose: 'vet_clinical',
    key: 'k',
    uploaderId: 'u',
    kind: 'video' as const,
    mime: 'video/mp4',
    size: 40 * 1024 * 1024,
    fileName: null,
    scanStatus: 'UNSCANNED' as const,
    exp: 2_000,
    ...over,
  });
  it('MP4 ≤ 50 MB accepted for consultations only', () => {
    expect(receiptProblem(p({}), 'u', now, true, 'vet_clinical')).toBeNull();
    expect(receiptProblem(p({ size: 51 * 1024 * 1024 }), 'u', now, true, 'vet_clinical')).toMatch(
      /50 MB/,
    );
    expect(receiptProblem(p({ purpose: 'vet_document' }), 'u', now, true, 'vet_document')).toMatch(
      /JPEG/,
    );
  });
  it('another purpose / uploader is refused', () => {
    expect(receiptProblem(p({}), 'other', now, true, 'vet_clinical')).toMatch(
      /not uploaded by you/,
    );
    expect(receiptProblem(p({}), 'u', now, true, 'vet_document')).toMatch(/vet document/);
  });
});

describe('config: vet telephony is separate from call-service', () => {
  const base = {
    DATABASE_URL: 'postgresql://farmx:farmx@localhost:5432/farmx',
    JWT_PUBLIC_KEY: Buffer.from('key').toString('base64'),
    RX_SIGNING_KEYS: 'k1:prod-signing-secret-0123456789abcdef0123',
    RX_SIGNING_KID: 'k1',
    VET_WS_ORIGINS: 'https://app.farmx.in',
  };
  it('prod ignores the shared TELEPHONY_PROVIDER (call-service vendor) → VOICE off', async () => {
    const { loadConfig } = await import('../../src/config/index.js');
    const cfg = loadConfig({
      ...base,
      APP_ENV: 'prod',
      NODE_ENV: 'production',
      TELEPHONY_PROVIDER: 'exotel',
    });
    expect(cfg.TELEPHONY_PROVIDER).toBe('none');
  });
  it('dev defaults to mock; prod refuses VET_TELEPHONY_PROVIDER=mock', async () => {
    const { loadConfig } = await import('../../src/config/index.js');
    expect(
      loadConfig({ ...base, APP_ENV: 'dev', NODE_ENV: 'development' }).TELEPHONY_PROVIDER,
    ).toBe('mock');
    expect(() =>
      loadConfig({
        ...base,
        APP_ENV: 'prod',
        NODE_ENV: 'production',
        VET_TELEPHONY_PROVIDER: 'mock',
      }),
    ).toThrow();
  });
});
