import { readFileSync } from 'node:fs';

import type { EventEnvelope } from '@farmx/infra/events';
import { describe, expect, it } from 'vitest';

import { EVENT_BINDINGS, RULES } from '../../src/features/events/events.rules.js';
import { VET_RULES } from '../../src/features/events/events.vet.js';

const envelope = (type: string, data: object, id = `e-${type}`): EventEnvelope => ({
  id,
  type,
  version: 1,
  occurredAt: new Date().toISOString(),
  source: 'vet-service',
  correlationId: 'c',
  data,
});
const build = (type: string, data: object, id?: string) =>
  RULES[type]?.build(envelope(type, data, id), null) ?? [];
const STATUS = 'vet.consultation_status_changed.v1';
const LAB = 'vet.lab_booking_status_changed.v1';
const consult = {
  consultationId: 'c1',
  consultNo: 'VC-26-0001',
  farmId: 'f',
  farmerUserId: 'u1',
  vetId: 'v1',
  bookingType: 'SCHEDULED',
  mode: 'CHAT',
  from: 'X',
  slotStart: '2026-12-01T05:00:00.000Z',
  reason: null,
};
const lab = {
  bookingId: 'b1',
  bookingNo: 'LT-26-0001',
  farmId: 'f',
  farmerUserId: 'u1',
  vetId: null,
  from: null,
  reasonCode: null,
  by: 'SYSTEM',
};
const notes = { consultationId: 'c1', vetId: 'v1', hoursSinceEnd: 12 };

describe('vet notification rules', () => {
  it('binds every consumed vet event (refund_requested is for payment-service only)', () => {
    for (const t of Object.keys(VET_RULES)) expect(EVENT_BINDINGS).toContain(t);
    expect(EVENT_BINDINGS).not.toContain('vet.refund_requested.v1');
  });

  it('every template key has a migration row, with the same variables', () => {
    const sql = readFileSync(
      new URL(
        '../../../../packages/database/prisma/migrations/20261226190000_vet_notification_templates/migration.sql',
        import.meta.url,
      ),
      'utf8',
    );
    const samples: [string, object][] = [
      ...[
        'BOOKED',
        'ASSIGNED',
        'COMPLETED',
        'CANCELLED_BY_VET',
        'NO_SHOW_VET',
        'TIMED_OUT',
        'PAYMENT_FAILED',
      ].map((to): [string, object] => [STATUS, { ...consult, to }]),
      ['vet.consultation_reminder.v1', { ...consult, minutesBefore: 15, whatsapp: false }],
      [
        'vet.chat_message_unread.v1',
        { conversationId: 'k', userId: 'u1', role: 'FARMER', unread: 2, lastSeq: 9 },
      ],
      ['vet.notes_reminder.v1', { ...notes, vetUserId: 'vu', stage: 1, overdue: false }],
      ['vet.notes_reminder.v1', { ...notes, stage: 3, overdue: true }],
      [
        'vet.prescription_issued.v1',
        {
          rxId: 'r',
          rxNo: 'RX-26-0001',
          farmId: 'f',
          farmerUserId: 'u1',
          vetId: 'v',
          consultationId: null,
          itemCount: 2,
          isAntimicrobial: false,
          validTill: '2026-12-30',
        },
      ],
      [
        'vet.rx_reminder.v1',
        { rxId: 'r', rxNo: 'RX-26-0001', farmId: 'f', farmerUserId: 'u1', stage: 1 },
      ],
      [
        'vet.repeat_cycle_due.v1',
        {
          planId: 'p',
          cycleId: 'y',
          cycleNo: 2,
          rxId: 'r',
          farmerUserId: 'u1',
          dueOn: '2026-12-06',
          cutoffAt: '',
        },
      ],
      ...[
        'AWAITING_FARMER_CONSENT',
        'PICKUP_SCHEDULED',
        'SAMPLE_REJECTED',
        'RESULT_READY',
        'PAYMENT_FAILED',
        'CANCELLED',
      ].map((to): [string, object] => [LAB, { ...lab, to }]),
      [LAB, { ...lab, to: 'DECLINED', reasonCode: 'EXPIRED' }],
    ];
    for (const [type, data] of samples) {
      const drafts = build(type, data);
      expect(drafts, type).toHaveLength(1);
      const key = drafts[0]?.templateKey ?? '';
      const at = sql.indexOf(`'${key}', 'IN_APP'`);
      expect(at, `template ${key}`).toBeGreaterThan(0);
      const vars = /'(\[\{.*?\}\])'/.exec(sql.slice(at))?.[1] ?? '[]';
      const names = (JSON.parse(vars) as { name: string }[]).map((v) => v.name);
      expect(Object.keys(drafts[0]?.vars ?? {}).sort(), key).toEqual(names.sort());
    }
  });

  it('a farmer is never told about their own lab action; a farmer decline is silent', () => {
    expect(build(LAB, { ...lab, to: 'CANCELLED', by: 'FARMER' })).toEqual([]);
    expect(build(LAB, { ...lab, to: 'DECLINED', by: 'STAFF' })).toEqual([]);
    expect(build(STATUS, { ...consult, to: 'IN_PROGRESS' })).toEqual([]);
  });

  it('dedupe: redelivery is silent, a new slot notifies again', () => {
    const booked = (slotStart: string, id: string) =>
      build(STATUS, { ...consult, to: 'BOOKED', slotStart }, id)[0]?.dedupeKey;
    expect(booked('s1', 'e1')).toBe(booked('s1', 'e2'));
    expect(booked('s2', 'e3')).not.toBe(booked('s1', 'e1'));
  });

  it('vets get chat pushes in the staff app; overdue notes go to the vet desk; an unlinked vet gets none', () => {
    expect(
      build('vet.chat_message_unread.v1', {
        conversationId: 'k',
        userId: 'vu',
        role: 'VET',
        unread: 1,
        lastSeq: 1,
      })[0],
    ).toMatchObject({
      app: 'ADMIN',
      audience: { kind: 'users', userIds: ['vu'] },
    });
    expect(
      build('vet.notes_reminder.v1', { ...notes, stage: 3, overdue: true })[0]?.audience,
    ).toEqual({ kind: 'permission', permission: 'vets.manage' });
    expect(build('vet.notes_reminder.v1', { ...notes, stage: 1, overdue: false })).toEqual([]);
  });

  it('D-81: vet pushes follow recipientApp (VET app or web panel); P1 events reach the right app', () => {
    const chat = { conversationId: 'k', userId: 'vu', role: 'VET', unread: 1, lastSeq: 1 };
    expect(build('vet.chat_message_unread.v1', { ...chat, recipientApp: 'VET' })[0]?.app).toBe(
      'VET',
    );
    expect(build('vet.chat_message_unread.v1', { ...chat, recipientApp: 'INTERNAL' })[0]?.app).toBe(
      'ADMIN',
    );
    const remind = { ...notes, vetUserId: 'vu', stage: 1, overdue: false, recipientApp: 'VET' };
    expect(build('vet.notes_reminder.v1', remind)[0]).toMatchObject({
      app: 'VET',
      category: 'ACCOUNT',
    });
    expect(build('vet.notes_reminder.v1', { ...remind, stage: 3, overdue: true })[0]?.app).toBe(
      'ADMIN',
    );

    const app = { applicationId: 'a1', applicantUserId: 'u9', resubmitted: false };
    expect(build('vet.application_submitted.v1', { ...app, source: 'VET_APP' })[0]).toMatchObject({
      app: 'ADMIN',
      audience: { kind: 'permission', permission: 'vets.manage' },
    });
    const decided = (source: string, status: string) =>
      build('vet.application_decided.v1', { ...app, source, status, vetId: null })[0];
    expect(decided('VET_APP', 'APPROVED')).toMatchObject({
      app: 'VET',
      templateKey: 'vet.application_approved',
      audience: { kind: 'users', userIds: ['u9'] },
    });
    expect(decided('FARMER_APP', 'NEEDS_CHANGES')).toMatchObject({
      app: 'CUSTOMER',
      templateKey: 'vet.application_needs_changes',
    });
    const reg = { vetId: 'v1', userId: 'vu', validTill: '2027-01-20' };
    expect(
      build('vet.registration_expiring.v1', { ...reg, recipientApp: 'VET', daysLeft: 7 })[0],
    ).toMatchObject({ app: 'VET', priority: 'HIGH' });
    expect(
      build('vet.registration_expiring.v1', { ...reg, recipientApp: 'INTERNAL', daysLeft: 30 })[0],
    ).toMatchObject({ app: 'ADMIN', priority: 'NORMAL' });
  });

  it('D-81: every new template key has a migration row with the same variables', () => {
    const sql = readFileSync(
      new URL(
        '../../../../packages/database/prisma/migrations/20261231610030_d81_vet_app_notification_templates/migration.sql',
        import.meta.url,
      ),
      'utf8',
    );
    const app = { applicationId: 'a1', applicantUserId: 'u9', resubmitted: false, vetId: null };
    const samples: [string, object][] = [
      ['vet.application_submitted.v1', { ...app, source: 'VET_APP' }],
      ...['APPROVED', 'REJECTED', 'NEEDS_CHANGES'].map((status): [string, object] => [
        'vet.application_decided.v1',
        { ...app, source: 'VET_APP', status },
      ]),
      [
        'vet.registration_expiring.v1',
        { vetId: 'v', userId: 'u', recipientApp: 'VET', validTill: '2027-01-20', daysLeft: 1 },
      ],
    ];
    for (const [type, data] of samples) {
      const draft = build(type, data)[0];
      const key = draft?.templateKey ?? '';
      const at = sql.indexOf(`'${key}', 'IN_APP'`);
      expect(at, `template ${key}`).toBeGreaterThan(0);
      const row = sql.slice(at).split('(gen_random_uuid()')[0] ?? '';
      const vars = /'(\[.*?\])'/.exec(row)?.[1] ?? '[]';
      const names = (JSON.parse(vars) as { name: string }[]).map((v) => v.name);
      expect(Object.keys(draft?.vars ?? {}).sort(), key).toEqual(names.sort());
    }
  });
  it('D-81 P4: only a MISSED in-app call notifies, the callee, in their app; template row matches', () => {
    const call = {
      sessionId: 's1',
      consultationId: 'c1',
      farmId: 'f1',
      vetId: 'v1',
      mode: 'VIDEO',
      callerUserId: 'caller',
      calleeUserId: 'callee',
      connectedSec: 0,
      endedAt: '2026-12-22T06:00:45.000Z',
    };
    for (const status of ['ENDED', 'DECLINED', 'BUSY', 'CANCELLED', 'FAILED'])
      expect(
        build('vet.rtc_session_changed.v1', {
          ...call,
          status,
          callerRole: 'VET',
          calleeApp: 'CUSTOMER',
        }),
      ).toEqual([]);
    const farmer = build('vet.rtc_session_changed.v1', {
      ...call,
      status: 'MISSED',
      callerRole: 'VET',
      calleeApp: 'CUSTOMER',
    });
    expect(farmer).toHaveLength(1);
    expect(farmer[0]).toMatchObject({
      app: 'CUSTOMER',
      templateKey: 'vet.call_missed',
      priority: 'HIGH',
      vars: { mode: 'video' },
      audience: { kind: 'users', userIds: ['callee'] },
    });
    for (const [calleeApp, app] of [
      ['VET', 'VET'],
      ['INTERNAL', 'ADMIN'],
    ])
      expect(
        build('vet.rtc_session_changed.v1', {
          ...call,
          status: 'MISSED',
          callerRole: 'FARMER',
          calleeApp,
        })[0],
      ).toMatchObject({ app });
    const sql = readFileSync(
      new URL(
        '../../../../packages/database/prisma/migrations/20261231610110_d81_vet_call_missed_template/migration.sql',
        import.meta.url,
      ),
      'utf8',
    );
    expect(sql).toContain(`'vet.call_missed', 'IN_APP'`);
    expect(sql).toContain('[{"name":"mode","type":"string","maxLength":5}]');
  });
});
