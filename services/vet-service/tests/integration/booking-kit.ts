import { randomUUID } from 'node:crypto';

import type { Database } from '@farmx/database/client';
import type { FastifyInstance } from 'fastify';
import { expect } from 'vitest';

import { istToUtc } from '../../src/features/availability/availability.rules.js';
import { addDays, todayIst } from '../../src/middleware/http.js';
import { call, data, farmer, newFarm, payments, staff } from './harness.js';

/** IST wall clock `hh:mm` on today + `days` → the UTC ISO slot start. */
export const slotAt = (days: number, hhmm: string) =>
  istToUtc(
    addDays(todayIst(), days),
    Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5)),
  ).toISOString();

const ALL_WEEK = Array.from({ length: 7 }, (_, i) => ({
  weekday: i + 1,
  start: '00:00',
  end: '24:00',
  slotMinutes: 30,
  modes: ['VOICE', 'CHAT'],
}));

/**
 * Booking fixtures shared by the phase 4+ suites: listed vets (linked doctor account, verified
 * registration, rules every day), farmers with a flock, hold → confirm → capture. `cleanup()`
 * deactivates the vets and closes the flocks it made (the shared test DB keeps growing otherwise).
 */
export const bookingKit = (app: () => FastifyInstance, label: string) => {
  const tag = `${label} ${randomUUID().slice(0, 6).toUpperCase()}`;
  const admin = staff(['vets.view', 'vets.manage', 'vets.configure']);
  const checker = staff(['vets.view', 'vets.manage']);
  const node = randomUUID();
  const farms: string[] = [];
  let n = 0;

  const listedVet = async (over: Record<string, unknown> = {}) => {
    n += 1;
    const doctor = staff(['vets.consult']);
    const created = await call(app(), 'POST', '/admin/vet/vets', admin, {
      kind: 'WAREHOUSE',
      nodeId: node,
      name: `Dr. ${tag}-${String(n)}`,
      degrees: ['BVSc'],
      specialities: ['LAYERS'],
      languages: ['EN'],
      territoryCodes: ['WG'],
      serviceTypes: ['PANEL', 'FIELD'],
      modes: ['VOICE', 'CHAT'],
      registrationNo: `${tag.replace(/\W/g, '')}-${String(n)}`,
      council: 'APSVC',
      registrationValidTill: '2030-12-31',
      userId: doctor,
      ...over,
    });
    expect(created.statusCode).toBe(201);
    const vetId = data<{ id: string }>(created).id;
    await call(app(), 'POST', `/admin/vet/vets/${vetId}/verify-registration`, checker);
    await call(
      app(),
      'PUT',
      `/admin/vet/vets/${vetId}/availability`,
      admin,
      { rules: ALL_WEEK },
      { 'if-match': '0' },
    );
    return { vetId, doctor };
  };

  const farmerWithFlock = async () => {
    const f = farmer();
    const farmId = newFarm(f, 'ACTIVE', { territoryCode: 'WG', productionTypes: ['LAYER'] });
    farms.push(farmId);
    const shed = data<{ id: string }>(
      await call(app(), 'POST', `/vet/farms/${farmId}/sheds`, f, {
        name: 'Shed 1',
        housing: 'CAGE',
      }),
    );
    const flock = data<{ id: string }>(
      await call(app(), 'POST', `/vet/sheds/${shed.id}/flocks`, f, {
        birdType: 'LAYER',
        placedOn: addDays(todayIst(), -60),
        ageAtPlacementDays: 126,
        initialStrength: 15200,
      }),
    );
    return { f, farmId, flockId: flock.id, shedId: shed.id };
  };

  const capture = async (consultationId: string, amountPaise = 29900) => {
    const p = payments.created.get(consultationId);
    await app().diContainer.resolve('runInTransaction')((tx) =>
      app()
        .diContainer.resolve('consultationsLifecycle')
        .onCaptured(
          tx,
          {
            paymentId: p?.paymentId ?? randomUUID(),
            paymentNo: 'TXN-1',
            referenceType: 'CONSULTATION',
            referenceId: consultationId,
            userId: p?.userId ?? randomUUID(),
            amountPaise,
            expectedPaise: amountPaise,
            currency: 'INR',
            method: 'upi',
            providerPaymentId: 'pay_1',
          },
          randomUUID(),
        ),
    );
  };

  /** Hold → confirm → capture: a BOOKED consult. */
  const booked = async (
    who: { f: string; farmId: string; flockId: string },
    vetId: string,
    slotStart: string,
  ) => {
    const h = await call(
      app(),
      'POST',
      '/vet/consultations/holds',
      who.f,
      { farmId: who.farmId, vetId, slotStart, flockId: who.flockId, mode: 'VOICE' },
      { 'idempotency-key': `hold-${randomUUID()}` },
    );
    expect(h.statusCode).toBe(201);
    const hold = data<{ consultationId: string; feeQuoteVersion: number }>(h);
    const c = await call(
      app(),
      'POST',
      `/vet/consultations/${hold.consultationId}/confirm`,
      who.f,
      {
        feeQuoteVersion: hold.feeQuoteVersion,
      },
    );
    expect(c.statusCode).toBe(200);
    await capture(hold.consultationId);
    return hold.consultationId;
  };

  /** Move a consult's slot relative to now (minutes), e.g. to start / end it in tests. */
  const reslot = async (
    db: Database,
    id: string,
    fromMin: number,
    toMin: number,
  ): Promise<void> => {
    await db.consultation.update({
      where: { id },
      data: {
        slotStart: new Date(Date.now() + fromMin * 60_000),
        slotEnd: new Date(Date.now() + toMin * 60_000),
        blockedUntil: new Date(Date.now() + toMin * 60_000),
      },
    });
  };

  const cleanup = async (db: Database) => {
    await db.flock.updateMany({
      where: { farmId: { in: farms }, status: 'ACTIVE' },
      data: { status: 'CLOSED', closedAt: new Date() },
    });
    await db.vet.updateMany({
      where: {
        name: { startsWith: `Dr. ${tag}` },
        status: { in: ['ACTIVE', 'ON_LEAVE', 'BLOCKED'] },
      },
      data: { status: 'INACTIVE' },
    });
  };

  return { admin, node, listedVet, farmerWithFlock, capture, booked, reslot, cleanup };
};
