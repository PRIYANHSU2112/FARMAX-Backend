import { describe, expect, it } from 'vitest';

import { analyse, startOfIstDay } from '../../src/features/vetapp/vetapp.analytics.js';
import {
  birdTypesOf,
  consultOf,
  labBookingsOf,
  labResultOf,
  medicineOf,
  messageOf,
  mortalityOf,
  notesDueHours,
  rxOf,
} from '../../src/features/vetapp/vetapp.mappers.js';

const T = (s: string) => new Date(s);
const day = (deaths: number, birds = 1000) => ({ date: '2026-12-01', deaths, birds });

describe('vetapp mappers (D-81)', () => {
  it('maps farm production types to bird types', () => {
    expect(birdTypesOf(['LAYER', 'BROILER_BREEDER', 'LAYER_BREEDER', 'HATCHERY'])).toEqual([
      'LAYER',
      'BREEDER',
    ]);
  });

  it('flags rising mortality like the app', () => {
    const flat = [...Array<number>(7).fill(1), 1, 1, 1].map((d) => day(d));
    expect(mortalityOf(flat).rising).toBe(false);
    const rising = [...Array<number>(7).fill(1), 5, 6, 7].map((d) => day(d));
    const m = mortalityOf(rising);
    expect(m.rising).toBe(true);
    expect(m.last).toBeCloseTo(0.6, 5);
  });

  it('builds a consult with the timeline, latest consent and no null optionals', () => {
    const c = consultOf(
      {
        id: 'c1',
        consultNo: 'VC-1',
        status: 'COMPLETED',
        bookingType: 'INSTANT',
        mode: 'CHAT',
        farmId: 'f1',
        flockId: null,
        slotStart: T('2026-12-01T05:00:00Z'),
        slotEnd: null,
        firstQueuedAt: null,
        assignedAt: null,
        startedAt: null,
        endedAt: T('2026-12-01T05:20:00Z'),
        createdAt: T('2026-12-01T04:55:00Z'),
        fee: { toString: () => '299.00' },
        observation: null,
      },
      {
        events: [
          { type: 'CREATED', toStatus: null, createdAt: T('2026-12-01T04:55:00Z') },
          { type: 'STATUS_CHANGED', toStatus: 'IN_PROGRESS', createdAt: T('2026-12-01T05:01:00Z') },
          { type: 'PREPARED', toStatus: null, createdAt: T('2026-12-01T05:02:00Z') },
          { type: 'STATUS_CHANGED', toStatus: 'COMPLETED', createdAt: T('2026-12-01T05:20:00Z') },
        ],
        derived: [{ type: 'RX_ISSUED', at: '2026-12-01T05:10:00.000Z' }],
        attachments: [{ id: 'a1', kind: 'IMAGE', fileName: null, url: 'https://x/a1' }],
        consents: [
          { type: 'RX_HISTORY', granted: true },
          { type: 'RX_HISTORY', granted: false },
        ],
        addenda: [],
        followUps: [],
        calls: [
          { id: 'k1', status: 'NO_ANSWER', connectedSec: 0, createdAt: T('2026-12-01T05:03:00Z') },
          { id: 'k2', status: 'RINGING', connectedSec: 0, createdAt: T('2026-12-01T05:04:00Z') },
        ],
      },
    );
    expect(c.events.map((e) => e.type)).toEqual(['CREATED', 'STARTED', 'RX_ISSUED', 'COMPLETED']);
    expect(c.share).toEqual({ purchases: false, rxHistory: false });
    expect(c.fee).toBe(299);
    expect(c.flockId).toBe('');
    expect(c.calls).toEqual([
      { id: 'k1', mode: 'VOICE', at: '2026-12-01T05:03:00.000Z', seconds: 0, outcome: 'NO_ANSWER' },
    ]);
    expect(c.attachments[0]).toEqual({
      id: 'a1',
      kind: 'IMAGE',
      name: 'image',
      uri: 'https://x/a1',
    });
    expect('slotEnd' in c).toBe(false);
    expect('review' in c).toBe(false);
    expect(notesDueHours(c, Date.parse('2026-12-02T05:20:00Z'))).toBe(24);
  });

  it('maps a prescription with ordered lines and calc inputs', () => {
    const rx = rxOf(
      {
        id: 'r1',
        rxNo: 'RX-1',
        farmId: 'f1',
        consultationId: 'c1',
        outsideRxId: null,
        supersedesId: null,
        supersededById: null,
        provisionalDiagnosis: 'CRD',
        validDays: 7,
        notes: null,
        repeatConfig: { everyDays: 30, cycles: 2 },
        status: 'CANCELLED',
        statusReason: 'Wrong farm',
        isAntimicrobial: true,
        createdAt: T('2026-12-01T00:00:00Z'),
        issuedAt: T('2026-12-01T01:00:00Z'),
        validTill: null,
        source: 'PANEL',
      },
      [
        {
          lineNo: 2,
          variantId: 'v2',
          dose: { toString: () => '1.000' },
          doseUnit: 'ML_PER_L_WATER',
          route: 'WATER',
          frequency: 'DAILY',
          durationDays: 5,
          calcInputs: { waterLitresPerDay: '200' },
          withdrawalEggDays: 0,
          withdrawalMeatDays: 5,
          instructions: null,
        },
        {
          lineNo: 1,
          variantId: 'v1',
          dose: { toString: () => '10.000' },
          doseUnit: 'MG_PER_KG_PER_DAY',
          route: 'WATER',
          frequency: 'DAILY',
          durationDays: 5,
          calcInputs: { avgWeightKg: 1.8 },
          withdrawalEggDays: 7,
          withdrawalMeatDays: 7,
          instructions: 'Morning',
        },
      ],
      [{ flockId: 'fl1', affectedCount: 300 }],
      undefined,
    );
    expect(rx.items.map((i) => i.medicineId)).toEqual(['v1', 'v2']);
    expect(rx.items[0]).toMatchObject({ dose: 10, avgWeightKg: 1.8, instructions: 'Morning' });
    expect(rx.items[1]).toMatchObject({ waterLitresPerDay: 200 });
    expect(rx.repeat).toEqual({ everyDays: 30, cycles: 2 });
    expect(rx.cancelReason).toBe('Wrong farm');
    expect('outcome' in rx).toBe(false);
  });

  it('splits a lab booking into one app row per test and maps results', () => {
    const rows = labBookingsOf(
      {
        id: 'b1',
        bookingNo: 'LT-1',
        farmId: 'f1',
        flockId: 'fl1',
        consultationId: null,
        status: 'TESTING',
        note: null,
        createdAt: T('2026-12-01T00:00:00Z'),
        consentExpiresAt: null,
        pickupSlotId: 's1',
        vetSeenAt: null,
      },
      [
        {
          id: 'i1',
          bookingId: 'b1',
          testId: 't1',
          testName: 'ND HI',
          sampleType: 'BLOOD_SERUM',
          price: { toString: () => '450.00' },
          resultTemplate: 'TITRE_DISTRIBUTION',
        },
        {
          id: 'i2',
          bookingId: 'b1',
          testId: 't2',
          testName: 'AST',
          sampleType: 'SWAB',
          price: { toString: () => '900.00' },
          resultTemplate: 'AST_TABLE',
        },
      ],
      [
        {
          itemId: 'i1',
          data: {
            bins: [
              { titre: 4, count: 2 },
              { titre: 6, count: 3 },
            ],
            mean: 5.2,
            cvPct: 18,
            target: 6,
          },
        },
      ],
      T('2026-12-03T04:30:00Z'),
    );
    expect(rows.map((r) => r.lab.id)).toEqual(['b1', 'b1#1']);
    expect(rows[0]?.lab.status).toBe('RESULT_READY');
    expect(rows[0]?.lab.result?.titre).toEqual({
      buckets: [2, 0, 3],
      firstLog2: 4,
      mean: 5.2,
      cv: 18,
      target: 6,
    });
    expect(rows[1]?.lab.status).toBe('TESTING');
    expect(rows[1]?.test).toEqual({ id: 't2', name: 'AST', sample: 'SWAB', price: 900 });
    expect(rows[0]?.lab.pickupAt).toBe('2026-12-03T04:30:00.000Z');
    expect(
      labResultOf('LIMIT_PASS_FAIL', 'Aflatoxin', {
        value: 14,
        limit: 20,
        unit: 'ppb',
        passed: true,
      }).table,
    ).toEqual([{ label: 'Aflatoxin', value: '14 ppb', range: '≤ 20 ppb', ok: true }]);
  });

  it('maps chat messages and system cards', () => {
    const card = messageOf({
      messageId: 'm1',
      seq: 3,
      kind: 'SYSTEM_CARD',
      sender: null,
      body: null,
      card: { type: 'RX_ISSUED', rxId: 'r1', rxNo: 'RX-1' },
      attachments: [],
      createdAt: '2026-12-01T00:00:00.000Z',
    });
    expect(card).toEqual({
      id: 'm1',
      seq: 3,
      from: 'SYSTEM',
      at: '2026-12-01T00:00:00.000Z',
      card: { type: 'RX_ISSUED', refId: 'r1', no: 'RX-1' },
    });
    const mine = messageOf({
      messageId: 'm2',
      seq: 4,
      kind: 'TEXT',
      sender: { role: 'VET' },
      body: 'Hi',
      card: null,
      attachments: [],
      createdAt: '2026-12-01T00:01:00.000Z',
    });
    expect(mine).toMatchObject({ from: 'VET', text: 'Hi', state: 'sent' });
  });

  it('maps a clinical product to a medicine with mg per ml and bird types', () => {
    const m = medicineOf(
      {
        variantId: 'v1',
        productId: 'p1',
        productName: 'Enrocin 10%',
        variantName: '1 L',
        genericName: null,
        manufacturerName: null,
        packSize: '1.000',
        packUnit: 'L',
        dosageForm: 'SOLUTION',
        routes: ['DRINKING_WATER'],
        species: ['BROILER'],
        ingredients: [
          { name: 'Enrofloxacin', strength: '100', unit: 'MG', perQuantity: '1', perUnit: 'ML' },
        ],
        withdrawalMeatDays: 7,
        withdrawalEggDays: null,
        isAntimicrobial: true,
        isPrescriptionRequired: true,
        imageUrl: null,
        isActive: true,
      },
      { BROILER: ['BROILER'], LAYER: ['LAYER'] },
    );
    expect(m).toMatchObject({
      molecule: 'Enrofloxacin',
      strength: { mg: 100, per: 'ML' },
      pack: { size: 1000, unit: 'ML' },
      birdTypes: ['BROILER'],
      eggDays: null,
      defaults: { route: 'WATER', doseUnit: 'ML_PER_L_WATER' },
    });
  });
});

describe('vetapp analytics (server port of analyse)', () => {
  it('counts the current and previous period on IST days', () => {
    const now = Date.parse('2026-12-10T12:00:00Z');
    const c = (iso: string, status: string, extra = {}) => ({
      status,
      mode: 'CHAT' as const,
      fee: 299,
      slotStart: iso,
      createdAt: iso,
      diagnosis: 'CRD',
      ...extra,
    });
    const a = analyse(
      [
        c('2026-12-10T03:00:00Z', 'COMPLETED', { stars: 5 }),
        c('2026-12-09T20:00:00Z', 'COMPLETED', { stars: 3 }),
        c('2026-12-08T03:00:00Z', 'CANCELLED_BY_FARMER'),
        c('2026-12-01T03:00:00Z', 'COMPLETED'),
      ],
      [
        { issuedAt: new Date('2026-12-09T05:00:00Z'), isAntimicrobial: true },
        { issuedAt: new Date('2026-12-09T06:00:00Z'), isAntimicrobial: false },
        { issuedAt: null, isAntimicrobial: true },
      ],
      7,
      now,
    );
    expect(a.cur).toMatchObject({
      completed: 2,
      cancelled: 1,
      fees: 598,
      rating: 4,
      issued: 2,
      antimicrobialPct: 50,
      done: [],
    });
    expect(a.prev.completed).toBe(1);
    expect(a.buckets).toHaveLength(7);
    expect(a.diagnoses).toEqual([{ name: 'CRD', count: 2 }]);
    // 2026-12-09T20:00Z is 01:30 IST on the 10th.
    expect(a.hours[1]).toBe(1);
    expect(startOfIstDay(now)).toBe(Date.parse('2026-12-09T18:30:00Z'));
  });
});
