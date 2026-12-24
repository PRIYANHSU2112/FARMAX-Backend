import { readFileSync } from 'node:fs';

import type { EventEnvelope } from '@farmx/infra/events';
import { describe, expect, it } from 'vitest';

import { EVENT_BINDINGS, RULES } from '../../src/features/events/events.rules.js';

const envelope = (type: string, data: object, id = `e-${type}`): EventEnvelope => ({
  id,
  type,
  version: 1,
  occurredAt: new Date().toISOString(),
  source: 'logistics-service',
  correlationId: 'c',
  data,
});
const build = (type: string, data: object, id?: string) =>
  RULES[type]?.build(envelope(type, data, id), null) ?? [];

const samples: [string, object][] = [
  [
    'logistics.trip_assigned.v1',
    {
      tripId: 't',
      tripNo: 'TRP-1',
      driverId: 'd',
      userId: 'u',
      warehouseId: 'w',
      plannedDepartAt: null,
      at: 'x',
    },
  ],
  ...['APPROVED', 'REJECTED', 'DUE_SOON', 'EXPIRED'].map((change): [string, object] => [
    'logistics.document_status_changed.v1',
    {
      documentId: 'doc',
      ownerType: 'DRIVER',
      ownerId: 'd',
      userId: 'u',
      docType: 'PUC',
      change,
      validUntil: '2027-01-01',
    },
  ]),
  ...['ACCEPTED', 'REJECTED'].map((status): [string, object] => [
    'logistics.custody_changed.v1',
    {
      custodyId: 'c',
      tripId: 't',
      kind: 'DROP',
      stopRef: 'w',
      status,
      driverId: 'd',
      vehicleId: null,
      assignmentVersion: 1,
      packageIds: [],
      userId: 'u',
      at: 'x',
    },
  ]),
  ...['APPROVED', 'PAID', 'ON_HOLD', 'PAYOUT_FAILED'].map((status): [string, object] => [
    'logistics.statement_status_changed.v1',
    {
      statementId: 's',
      driverId: 'd',
      userId: 'u',
      date: '2026-12-03',
      status,
      payablePaise: 1_48_210_50,
      at: 'x',
    },
  ]),
  ...['ACTIVE', 'FAILED', 'AWAITING_APPROVAL', 'REJECTED'].map((status): [string, object] => [
    'logistics.bank_account_status_changed.v1',
    {
      bankAccountId: 'b',
      driverId: 'd',
      userId: 'u',
      status,
      isChange: status !== 'FAILED',
      at: 'x',
    },
  ]),
  [
    'logistics.exception_raised.v1',
    {
      exceptionId: 'x',
      type: 'PAYOUT_FAILED',
      severity: 'HIGH',
      refType: 'statement',
      refId: 's',
      warehouseId: 'w',
      driverId: 'd',
      tripId: null,
      shipmentId: null,
    },
  ],
];

describe('logistics notification rules (D-67 Phase 8)', () => {
  it('binds every logistics event and has a seeded template for every key', () => {
    const sql = readFileSync(
      new URL(
        '../../../../packages/database/prisma/migrations/20261231170000_notification_logistics/migration.sql',
        import.meta.url,
      ),
      'utf8',
    );
    for (const [type, data] of samples) {
      expect(EVENT_BINDINGS).toContain(type);
      const drafts = build(type, data);
      expect(drafts, type).toHaveLength(1);
      expect(sql, drafts[0]?.templateKey).toContain(`'${drafts[0]?.templateKey ?? '?'}'`);
    }
  });

  it('drivers get pushes in the driver app; a bank change is a mandatory security notice', () => {
    const [paid] = build('logistics.statement_status_changed.v1', samples[8]?.[1] ?? {});
    expect(paid).toMatchObject({
      app: 'LOGISTICS',
      audience: { kind: 'users', userIds: ['u'] },
      category: 'PAYMENT',
      templateKey: 'logistics.statement_paid',
      vars: { amount: '₹1,48,210.50', date: '2026-12-03' },
    });
    // D-84: the bank sent the payment back.
    const [back] = build('logistics.statement_status_changed.v1', {
      ...samples[8]?.[1],
      status: 'PAYMENT_RETURNED',
    });
    expect(back).toMatchObject({
      templateKey: 'logistics.statement_payout_failed',
      priority: 'HIGH',
    });
    const [change] = build('logistics.bank_account_status_changed.v1', {
      bankAccountId: 'b',
      driverId: 'd',
      userId: 'u',
      status: 'AWAITING_APPROVAL',
      isChange: true,
      at: 'x',
    });
    expect(change).toMatchObject({ category: 'SECURITY', priority: 'CRITICAL' });
  });

  it('skips drivers without the app, submissions, low exceptions; routes money alerts to finance', () => {
    expect(
      build('logistics.statement_status_changed.v1', {
        statementId: 's',
        driverId: 'd',
        userId: null,
        date: 'x',
        status: 'PAID',
        payablePaise: 1,
        at: 'x',
      }),
    ).toEqual([]);
    expect(
      build('logistics.statement_status_changed.v1', {
        statementId: 's',
        driverId: 'd',
        userId: 'u',
        date: 'x',
        status: 'DRAFT',
        payablePaise: 1,
        at: 'x',
      }),
    ).toEqual([]);
    expect(
      build('logistics.document_status_changed.v1', {
        documentId: 'doc',
        ownerType: 'DRIVER',
        ownerId: 'd',
        userId: 'u',
        docType: 'PAN',
        change: 'SUBMITTED',
        validUntil: null,
      }),
    ).toEqual([]);
    const ex = (type: string, severity: string, warehouseId: string | null) =>
      build('logistics.exception_raised.v1', {
        exceptionId: 'x',
        type,
        severity,
        refType: 'r',
        refId: 'r',
        warehouseId,
        driverId: null,
        tripId: null,
        shipmentId: null,
      })[0];
    expect(ex('LONG_SHIFT', 'MEDIUM', 'w')).toBeUndefined();
    expect(ex('TEMP_EXCURSION', 'HIGH', 'w')).toMatchObject({
      app: 'WAREHOUSE',
      audience: { kind: 'permission', permission: 'logistics.exceptions_manage', warehouseId: 'w' },
    });
    expect(ex('PAYOUT_QUEUED_LOW_BALANCE', 'HIGH', null)).toMatchObject({
      app: 'ADMIN',
      audience: { kind: 'permission', permission: 'logistics.statements_approve' },
    });
  });
});
