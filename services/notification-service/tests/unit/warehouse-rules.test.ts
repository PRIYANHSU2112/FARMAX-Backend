import { readFileSync } from 'node:fs';

import { TRACKING_URL_MASK, type EventEnvelope } from '@farmx/infra/events';
import { describe, expect, it } from 'vitest';

import { EVENT_BINDINGS, RULES } from '../../src/features/events/events.rules.js';

const build = (type: string, data: object) =>
  RULES[type]?.build(
    {
      id: `e-${type}`,
      type,
      version: 1,
      occurredAt: new Date().toISOString(),
      source: 'warehouse-service',
      correlationId: 'c',
      data,
    } satisfies EventEnvelope,
    null,
  ) ?? [];

const alert = (severity: string) => ({
  alertId: 'a1',
  warehouseId: 'w1',
  type: 'LOW_STOCK',
  severity,
  title: 'Low stock: Vaccine X',
  detail: '12 left, min 50',
  deepLink: '/alerts/a1',
  raisedAt: 'x',
});

describe('warehouse event rules (D-74)', () => {
  it('binds all three events, each with a seeded template', () => {
    const sql = readFileSync(
      new URL(
        '../../../../packages/database/prisma/migrations/20261231290000_notification_d74_warehouse_inbox/migration.sql',
        import.meta.url,
      ),
      'utf8',
    );
    const samples: [string, object][] = [
      ['warehouse.alert_raised.v1', alert('HIGH')],
      [
        'warehouse.user_notice.v1',
        {
          userId: 'u1',
          warehouseId: 'w1',
          kind: 'TASK_ASSIGNED',
          refNo: 'PA-2612-0001',
          title: 'T',
          body: 'B',
          deepLink: null,
        },
      ],
      [
        'warehouse.bins_frozen.v1',
        {
          countId: 'c1',
          countNo: 'CC-2612-0001',
          warehouseId: 'w1',
          binCodes: ['A1', 'A2'],
          frozenBy: 'u',
          frozenAt: 'x',
        },
      ],
    ];
    for (const [type, data] of samples) {
      expect(EVENT_BINDINGS).toContain(type);
      const drafts = build(type, data);
      expect(drafts, type).toHaveLength(1);
      expect(sql).toContain(`'${drafts[0]?.templateKey ?? '?'}'`);
      expect(drafts[0]?.app).toBe('WAREHOUSE');
      expect(drafts[0]?.data).toMatchObject({ warehouseId: 'w1' });
    }
  });

  it('alerts: only HIGH / CRITICAL, scoped to the warehouse, CRITICAL needs acknowledgement', () => {
    expect(build('warehouse.alert_raised.v1', alert('MEDIUM'))).toHaveLength(0);
    const [high] = build('warehouse.alert_raised.v1', alert('HIGH'));
    expect(high).toMatchObject({
      kind: 'ALERT',
      priority: 'HIGH',
      requiresAck: false,
      tags: ['LOW_STOCK'],
      audience: { kind: 'permission', permission: 'inventory.view', warehouseId: 'w1' },
    });
    expect(build('warehouse.alert_raised.v1', alert('CRITICAL'))[0]).toMatchObject({
      priority: 'CRITICAL',
      requiresAck: true,
    });
  });

  it('frozen bins list at most 5 codes', () => {
    const codes = Array.from({ length: 8 }, (_, i) => `B${String(i)}`);
    const [d] = build('warehouse.bins_frozen.v1', {
      countId: 'c1',
      countNo: 'CC-1',
      warehouseId: 'w1',
      binCodes: codes,
      frozenBy: 'u',
      frozenAt: 'x',
    });
    expect(d?.vars).toMatchObject({ bins: 'B0, B1, B2, B3, B4 +3 more' });
  });
});

describe('shipment messages (D-75 W11.13)', () => {
  const order = { orderId: 'o1', orderNo: 'ORD-26-0000001', userId: 'u1' };
  const run = (type: string, data: object, id = 'e1') =>
    RULES[type]?.build(
      {
        id,
        type,
        version: 1,
        occurredAt: new Date().toISOString(),
        source: 'warehouse-service',
        correlationId: 'c',
        data,
      } satisfies EventEnvelope,
      order,
    ) ?? [];
  const status = (to: string) => ({
    shipmentId: 's1',
    shipmentNo: 'SHP-2612-0001',
    orderId: 'o1',
    orderNo: order.orderNo,
    warehouseId: 'w1',
    from: 'READY_TO_DISPATCH',
    to,
    at: '2026-12-10T05:00:00.000Z',
    orderShipments: [],
  });

  it('dispatched: push + SMS with the masked link (never a token); the shipment id rides in the deep link', () => {
    const [n] = run('shipment.status_changed.v1', status('DISPATCHED'));
    expect(n).toMatchObject({
      templateKey: 'shipment.dispatched',
      channels: ['PUSH', 'SMS'],
      priority: 'HIGH',
      vars: { orderNo: order.orderNo, trackingUrl: TRACKING_URL_MASK },
      data: { entityType: 'order', entityId: 'o1', shipmentId: 's1' },
      audience: { kind: 'users', userIds: ['u1'] },
    });
    // Delivered: push only, no link.
    const [d] = run('shipment.status_changed.v1', status('DELIVERED'));
    expect(d).toMatchObject({ channels: ['PUSH'], priority: 'NORMAL' });
    expect(d?.vars).not.toHaveProperty('trackingUrl');
  });

  it('notify requested: one message per request on the asked channel; the slot label only for slot_confirmed', () => {
    const req = (template: string, channel: string, slotLabel: string | null) => ({
      shipmentId: 's1',
      shipmentNo: 'SHP-2612-0001',
      orderId: 'o1',
      orderNo: order.orderNo,
      template,
      channel,
      slotLabel,
      requestedAt: 'x',
    });
    const [a] = run('shipment.notify_requested.v1', req('shipment.slot_confirmed', 'SMS', '11 Dec, 10:00-14:00'), 'e1');
    const [b] = run('shipment.notify_requested.v1', req('shipment.dispatched', 'PUSH', null), 'e2');
    expect(a).toMatchObject({
      templateKey: 'shipment.slot_confirmed',
      channels: ['SMS'],
      priority: 'HIGH',
      dedupeKey: 'shipment.notify:e1',
      vars: { slotLabel: '11 Dec, 10:00-14:00', trackingUrl: TRACKING_URL_MASK },
    });
    expect(b).toMatchObject({ templateKey: 'shipment.dispatched', channels: ['PUSH'], dedupeKey: 'shipment.notify:e2' });
    expect(b?.vars).not.toHaveProperty('slotLabel');
  });

  it('every shipment SMS template declares trackingUrl as optional (unknown variables are refused)', () => {
    const sql = readFileSync(
      new URL(
        '../../../../packages/database/prisma/migrations/20261231330040_notification_shipment_tracking/migration.sql',
        import.meta.url,
      ),
      'utf8',
    );
    for (const key of ['shipment.dispatched', 'shipment.slot_confirmed']) expect(sql).toContain(`'${key}', 'SMS'`);
    expect(sql.match(/"name":"trackingUrl","type":"string","maxLength":200,"required":false/g)).toHaveLength(4);
  });

  it('D-77: an escalated exception pushes the rule permission at its warehouse, once per level', () => {
    const ev = {
      exceptionId: 'x1',
      exNo: 'EX-2612-0001',
      warehouseId: 'w1',
      type: 'TRANSFER_VARIANCE',
      severity: 'CRITICAL',
      level: 2,
      permission: 'inventory.exception_approve',
      title: 'Transfer short by 2 cartons',
      auto: true,
      escalatedAt: 'x',
    };
    expect(EVENT_BINDINGS).toContain('warehouse.exception_escalated.v1');
    const [d] = build('warehouse.exception_escalated.v1', ev);
    expect(d).toMatchObject({
      audience: { kind: 'permission', permission: 'inventory.exception_approve', warehouseId: 'w1' },
      templateKey: 'warehouse.alert_raised',
      dedupeKey: 'warehouse.exception:x1:2',
      priority: 'CRITICAL',
      requiresAck: true,
    });
    expect(build('warehouse.exception_escalated.v1', { ...ev, severity: 'LOW' })[0]?.priority).toBe('HIGH');
  });

  it('D-77: SOR return due warns the RTV desk at the warehouse; an RTV draft is HIGH', () => {
    const ev = {
      vendorId: 'v1',
      warehouseId: 'w1',
      step: 'DUE',
      batches: 3,
      units: 40,
      firstDueOn: '2026-12-20',
      rtvIds: [],
    };
    expect(EVENT_BINDINGS).toContain('warehouse.sor_return_due.v1');
    const [d] = build('warehouse.sor_return_due.v1', ev);
    expect(d).toMatchObject({
      audience: { kind: 'permission', permission: 'receiving.debit_note_manage', warehouseId: 'w1' },
      templateKey: 'warehouse.alert_raised',
      priority: 'NORMAL',
      vars: { title: '3 SOR batch(es) due for return' },
    });
    expect(d?.dedupeKey).toMatch(/^warehouse\.sor:v1:w1:DUE:\d{4}-\d{2}-\d{2}$/);
    const [r] = build('warehouse.sor_return_due.v1', { ...ev, step: 'RTV', rtvIds: ['r1', 'r2'] });
    expect(r).toMatchObject({ priority: 'HIGH', vars: { title: 'Return to vendor drafted for 2 SOR batch(es)' } });
  });

  it('D-77: settlement exposure alert pushes finance in the admin console, once per day', () => {
    expect(EVENT_BINDINGS).toContain('settlement.exposure_alert.v1');
    const [d] = build('settlement.exposure_alert.v1', {
      day: '2026-12-11',
      exposurePaise: '1250000000',
      ceilingPaise: '1000000000',
      vendors: 4,
    });
    expect(d).toMatchObject({
      app: 'ADMIN',
      audience: { kind: 'permission', permission: 'settlements.approve' },
      dedupeKey: 'settlement.exposure:2026-12-11',
      vars: { title: 'Vendor payouts owed ₹1,25,00,000, above the ₹1,00,00,000 limit' },
    });
  });
});
