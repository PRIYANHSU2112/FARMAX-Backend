import { createLogger } from '@farmx/common/logger';
import { createDatabaseClient } from '@farmx/database/client';
import { afterAll, describe, expect, it } from 'vitest';

import { AdjustmentsRepository } from '../../src/features/adjustments/adjustments.repository.js';
import { MembershipRepository } from '../../src/features/membership/membership.repository.js';
import { ReferralsRepository } from '../../src/features/referrals/referrals.repository.js';

const URL = process.env.WALLET_IT_DATABASE_URL;

/** D-76 #74: each queue's SQL runs on real Postgres (the numbers are covered by the routes test). */
describe.skipIf(URL === undefined)('approval SLA reads (Postgres)', () => {
  const db = createDatabaseClient({
    url: URL ?? '',
    logger: createLogger({ service: 'wallet-it', level: 'silent' }),
  });
  afterAll(() => db.$disconnect());

  it('wallet adjustments, programme drafts and referrals on hold', async () => {
    const gte = new Date(Date.now() - 92 * 86_400_000);
    const lt = new Date();
    for (const rows of [
      await new AdjustmentsRepository({ db }).slaRows(gte, lt),
      await new MembershipRepository({ db }).programSlaRows(gte, lt),
      await new ReferralsRepository({ db }).holdSlaRows(gte, lt),
    ]) {
      expect(Array.isArray(rows)).toBe(true);
      for (const r of rows) expect(r.enteredAt).toBeInstanceOf(Date);
    }
  });
});
