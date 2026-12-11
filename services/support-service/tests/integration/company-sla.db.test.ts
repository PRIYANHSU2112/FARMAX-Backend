import { randomUUID } from 'node:crypto';

import { createLogger } from '@farmx/common/logger';
import { approvalSlaOf } from '@farmx/common/metrics';
import { createDatabaseClient } from '@farmx/database/client';
import { afterAll, describe, expect, it } from 'vitest';

import { CompanyRepository } from '../../src/features/company/company.repository.js';

const URL = process.env.SUPPORT_IT_DATABASE_URL;

/** D-76 #74 against real Postgres, without the app (its harness needs Redis). */
describe.skipIf(URL === undefined)('partner applications SLA (Postgres)', () => {
  const db = createDatabaseClient({
    url: URL ?? '',
    logger: createLogger({ service: 'support-it', level: 'silent' }),
  });
  const repo = new CompanyRepository({ db } as never);
  afterAll(() => db.$disconnect());

  it('entry day, one working day; open applications counted now', async () => {
    // A Monday in 2040+ so no other row shares the dates (2040-01-02 is a Monday).
    const monday = new Date(
      Date.UTC(2040, 0, 2) + Math.floor(Math.random() * 2000) * 7 * 86_400_000,
    );
    const day = (n: number) =>
      new Date(monday.getTime() + n * 86_400_000).toISOString().slice(0, 10);
    const ist = (n: number, hhmm: string) => new Date(`${day(n)}T${hhmm}:00+05:30`);
    const range = { from: day(0), to: day(0) };
    const sla = () => approvalSlaOf(range, (gte, lt) => repo.slaRows(gte, lt));
    const before = await sla();
    const reviewedBy = randomUUID();
    const app = (d: object) =>
      db.companyApplication.create({
        data: {
          applicantUserId: randomUUID(),
          businessName: 'SLA test traders',
          applicationType: 'DEALER',
          ...d,
        },
      });
    await app({
      status: 'APPROVED',
      createdAt: ist(0, '10:00'),
      reviewedBy,
      reviewedAt: ist(0, '12:00'),
    });
    await app({
      status: 'REJECTED',
      createdAt: ist(0, '10:00'),
      reviewedBy,
      reviewedAt: ist(2, '10:00'),
    });
    await app({ createdAt: ist(0, '11:00') });
    const r = await sla();
    expect([r.entered, r.inSla, r.missed, r.inSlaPct]).toEqual([3, 1, 1, 50]);
    expect(r.open - before.open).toBe(1);
    expect(r.overdue - before.overdue).toBe(0);
  });
});
