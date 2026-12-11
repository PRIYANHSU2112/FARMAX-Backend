import { createLogger } from '@farmx/common/logger';
import { createDatabaseClient } from '@farmx/database/client';
import { afterAll, describe, expect, it } from 'vitest';

import { ContentRepository } from '../../src/features/content/content.repository.js';
import { FarmsRepository } from '../../src/features/farms/farms.repository.js';
import { KycRepository } from '../../src/features/kyc/kyc.repository.js';
import { ReviewRepository } from '../../src/features/review/review.repository.js';

const URL = process.env.FARM_IT_DATABASE_URL;

/** D-76 #74: each queue's SQL runs on real Postgres (the numbers are covered by the routes test). */
describe.skipIf(URL === undefined)('approval SLA reads (Postgres)', () => {
  const db = createDatabaseClient({
    url: URL ?? '',
    logger: createLogger({ service: 'farm-it', level: 'silent' }),
  });
  afterAll(() => db.$disconnect());

  it('duplicate cases, KYC documents, invoice names and content in review', async () => {
    const gte = new Date(Date.now() - 92 * 86_400_000);
    const lt = new Date();
    for (const rows of [
      await new ReviewRepository({ db }).slaRows(gte, lt),
      await new KycRepository({ db }).slaRows(gte, lt),
      await new FarmsRepository({ db }).invoiceNameSlaRows(gte, lt),
      await new ContentRepository({ db }).reviewSlaRows(gte, lt),
    ]) {
      expect(Array.isArray(rows)).toBe(true);
      for (const r of rows) expect(r.enteredAt).toBeInstanceOf(Date);
    }
  });
});
