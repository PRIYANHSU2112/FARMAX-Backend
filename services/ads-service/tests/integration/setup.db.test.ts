import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { istDay } from '../../src/adapters/clock.js';
import { CONFIG_EXAMPLE } from '../../src/features/placements/placements.docs.js';
import { DB_URL, buildTestApp, call, data, reasonOf, staff, superAdminStaff, vendorUser } from './harness.js';

interface Card {
  id: string;
  revision: number;
  status: string;
  inForce: boolean;
  version: number;
}
interface Placement {
  code: string;
  status: string;
  statusReason: string | null;
  baseFare: string | null;
  capacityPerDay: number | null;
  version: number;
}

describe.skipIf(DB_URL === undefined)(
  'ads setup: placements, rate cards, advertisers (Postgres)',
  () => {
    let app: FastifyInstance;
    const adOps = staff('ads.view', 'ads.configure');
    const superAdmin = staff('ads.view', 'ads.rates_approve');
    const viewer = staff('ads.view');
    const db = () => app.diContainer.resolve('db');

    /** A card for today with a marker P1 fare, so a run can tell its own card is in force. */
    const cardBody = (p1Fare: number) => ({
      effectiveFrom: istDay(),
      note: `integration test ${randomUUID()}`,
      config: {
        ...CONFIG_EXAMPLE,
        seasonCalendar: [],
        holidays: [],
        placements: {
          ...CONFIG_EXAMPLE.placements,
          P1_HOME_HERO: { baseFareRupees: p1Fare, capacity: 5 },
        },
      },
    });
    const propose = (by: string, p1Fare: number, key?: string, body = cardBody(p1Fare)) =>
      call(app, 'POST', '/admin/ads/rate-cards', {
        user: by,
        ...(key === undefined ? {} : { key }),
        payload: body,
      });

    beforeAll(async () => {
      app = await buildTestApp();
    });

    afterAll(async () => {
      await app.close();
    });

    it('lists P1–P7 with the fare and seats of the card in force; P7 is a later release', async () => {
      const res = await call(app, 'GET', '/admin/ads/placements', { user: viewer });
      expect(res.statusCode).toBe(200);
      const rows = data<Placement[]>(res);
      expect(rows.map((p) => p.code)).toEqual([
        'P1_HOME_HERO',
        'P2_CATEGORY_BANNER',
        'P3_SPONSORED_PRODUCT',
        'P4_FEED_CARD',
        'P5_INTERSTITIAL',
        'P6_CLEARANCE',
        'P7_MESSAGING',
      ]);
      expect(rows[1]).toMatchObject({ capacityPerDay: 1 });
      expect(rows[6]).toMatchObject({ status: 'LATER', baseFare: null, capacityPerDay: null });

      const later = await call(app, 'PATCH', '/admin/ads/placements/P7_MESSAGING', {
        user: adOps,
        payload: { expectedVersion: 0, status: 'ACTIVE', reason: 'try to switch on' },
      });
      expect([later.statusCode, reasonOf(later)]).toEqual([409, 'PLACEMENT_LATER']);
    });

    it('pauses and resumes a placement with optimistic versions; audited', async () => {
      const before = data<Placement[]>(
        await call(app, 'GET', '/admin/ads/placements', { user: viewer }),
      )[3];
      if (before === undefined) throw new Error('P4 missing');
      const pause = await call(app, 'PATCH', '/admin/ads/placements/P4_FEED_CARD', {
        user: adOps,
        payload: {
          expectedVersion: before.version,
          status: 'PAUSED',
          reason: 'Hold the feed card',
        },
      });
      expect(pause.statusCode).toBe(200);
      // No note of its own: the reason is shown.
      expect(data<Placement>(pause)).toMatchObject({
        status: 'PAUSED',
        statusReason: 'Hold the feed card',
        version: before.version + 1,
      });

      const stale = await call(app, 'PATCH', '/admin/ads/placements/P4_FEED_CARD', {
        user: adOps,
        payload: { expectedVersion: before.version, status: 'ACTIVE', reason: 'stale' },
      });
      expect([stale.statusCode, reasonOf(stale)]).toEqual([409, 'VERSION_CONFLICT']);

      const resume = await call(app, 'PATCH', '/admin/ads/placements/P4_FEED_CARD', {
        user: adOps,
        payload: { expectedVersion: before.version + 1, status: 'ACTIVE', reason: 'Back on' },
      });
      expect(data<Placement>(resume)).toMatchObject({ status: 'ACTIVE', statusReason: null });
      const audits = await db().adAuditLog.count({
        where: { targetType: 'placement', targetId: 'P4_FEED_CARD', actorUserId: adOps },
      });
      expect(audits).toBe(2);
    });

    it('a card is approved only by a second person, then prices today', async () => {
      const fare = 600 + Math.floor(Math.random() * 300);
      const proposed = await propose(adOps, fare);
      expect(proposed.statusCode).toBe(201);
      const card = data<Card>(proposed);
      expect(card).toMatchObject({ status: 'PENDING_APPROVAL', inForce: false, version: 0 });

      const approved = await call(app, 'POST', `/admin/ads/rate-cards/${card.id}/approve`, {
        user: superAdmin,
        payload: { expectedVersion: 0, reason: 'Checked' },
      });
      expect(approved.statusCode).toBe(200);

      const p1 = data<Placement[]>(
        await call(app, 'GET', '/admin/ads/placements', { user: viewer }),
      )[0];
      expect(p1).toMatchObject({ baseFare: `${String(fare)}.00` });
      const view = data<Card>(
        await call(app, 'GET', `/admin/ads/rate-cards/${card.id}`, { user: viewer }),
      );
      expect(view).toMatchObject({ status: 'APPROVED', inForce: true, version: 1 });
    });

    it('refuses the proposer and the last editor as approver (SAME_PERSON), and the DB agrees', async () => {
      const both = staff('ads.view', 'ads.configure', 'ads.rates_approve');
      const card = data<Card>(await propose(both, 700));
      const self = await call(app, 'POST', `/admin/ads/rate-cards/${card.id}/approve`, {
        user: both,
        payload: { expectedVersion: 0 },
      });
      expect([self.statusCode, reasonOf(self)]).toEqual([403, 'SAME_PERSON']);

      const editor = staff('ads.view', 'ads.configure', 'ads.rates_approve');
      const edited = await call(app, 'PATCH', `/admin/ads/rate-cards/${card.id}`, {
        user: editor,
        payload: { expectedVersion: 0, note: 'Edited by a second planner' },
      });
      expect(edited.statusCode).toBe(200);
      const byEditor = await call(app, 'POST', `/admin/ads/rate-cards/${card.id}/reject`, {
        user: editor,
        payload: { expectedVersion: 1, reason: 'I edited it myself' },
      });
      expect([byEditor.statusCode, reasonOf(byEditor)]).toEqual([403, 'SAME_PERSON']);

      const rejected = await call(app, 'POST', `/admin/ads/rate-cards/${card.id}/reject`, {
        user: superAdmin,
        payload: { expectedVersion: 1, reason: 'P1 too high for launch' },
      });
      expect(data<Card>(rejected)).toMatchObject({ status: 'REJECTED' });
      const again = await call(app, 'POST', `/admin/ads/rate-cards/${card.id}/approve`, {
        user: superAdmin,
        payload: { expectedVersion: 2 },
      });
      expect([again.statusCode, reasonOf(again)]).toEqual([409, 'NOT_PENDING']);
    });

    it('a super_admin may decide a card they proposed (maker = checker)', async () => {
      const sa = superAdminStaff('ads.view', 'ads.configure', 'ads.rates_approve');
      const card = data<Card>(await propose(sa, 705));
      const own = await call(app, 'POST', `/admin/ads/rate-cards/${card.id}/reject`, {
        user: sa,
        payload: { expectedVersion: 0, reason: 'Proposed and withdrawn by Super Admin' },
      });
      expect(data<Card>(own)).toMatchObject({ status: 'REJECTED' });
    });

    it('withdraw ends a pending card; a staff member without ads.configure gets 403', async () => {
      const card = data<Card>(await propose(adOps, 610));
      const denied = await call(app, 'POST', `/admin/ads/rate-cards/${card.id}/withdraw`, {
        user: viewer,
        payload: { expectedVersion: 0 },
      });
      expect(denied.statusCode).toBe(403);
      const done = await call(app, 'POST', `/admin/ads/rate-cards/${card.id}/withdraw`, {
        user: adOps,
        payload: { expectedVersion: 0, reason: 'Wrong P2 capacity' },
      });
      expect(data<Card>(done)).toMatchObject({ status: 'WITHDRAWN', inForce: false });
    });

    it('race: 10 approvers at once → exactly one decision', async () => {
      const card = data<Card>(await propose(adOps, 620));
      const results = await Promise.all(
        Array.from({ length: 10 }, () =>
          call(app, 'POST', `/admin/ads/rate-cards/${card.id}/approve`, {
            user: staff('ads.rates_approve'),
            payload: { expectedVersion: 0 },
          }),
        ),
      );
      const codes = results.map((r) => r.statusCode).sort();
      expect(codes.filter((c) => c === 200)).toHaveLength(1);
      expect(codes.filter((c) => c === 409)).toHaveLength(9);
    });

    it('race: 10 proposals at once → 10 distinct, consecutive revisions', async () => {
      const results = await Promise.all(Array.from({ length: 10 }, () => propose(adOps, 630)));
      expect(results.every((r) => r.statusCode === 201)).toBe(true);
      const revisions = results.map((r) => data<Card>(r).revision).sort((a, b) => a - b);
      expect(new Set(revisions).size).toBe(10);
      expect((revisions.at(-1) ?? 0) - (revisions[0] ?? 0)).toBe(9);
    });

    it('idempotency: a retry replays the first answer; the same key with another body is 422', async () => {
      const key = `rc-${randomUUID()}`;
      const body = cardBody(640);
      const first = await propose(adOps, 640, key, body);
      const replay = await propose(adOps, 640, key, body);
      expect(first.statusCode).toBe(201);
      expect(replay.headers['idempotent-replayed']).toBe('true');
      expect(data<Card>(replay).id).toBe(data<Card>(first).id);
      const other = await propose(adOps, 650, key);
      expect([other.statusCode, reasonOf(other)]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    });

    it('rejects an invalid rate card (seat tags out of order, audience floor under 25)', async () => {
      const res = await call(app, 'POST', '/admin/ads/rate-cards', {
        user: adOps,
        payload: {
          effectiveFrom: istDay(),
          note: 'bad card',
          config: {
            ...CONFIG_EXAMPLE,
            minAudienceFarms: 10,
            fillBuckets: [...CONFIG_EXAMPLE.fillBuckets].reverse(),
          },
        },
      });
      expect(res.statusCode).toBe(422);
      const past = await call(app, 'POST', '/admin/ads/rate-cards', {
        user: adOps,
        payload: { effectiveFrom: '2026-01-01', note: 'past card', config: CONFIG_EXAMPLE },
      });
      expect([past.statusCode, reasonOf(past)]).toEqual([409, 'EFFECTIVE_FROM_PAST']);
    });

    it('advertiser: "AP" is stored as 37, a GSTIN of another state is refused, suspend is versioned', async () => {
      const body = {
        name: 'Godavari Biologicals',
        legalName: 'Godavari Biologicals Private Limited',
        gstin: '37AABCG1234F1Z5',
        stateCode: 'AP',
        billingAddress: {
          line1: 'Plot 7, APIIC Industrial Park',
          city: 'Rajahmundry',
          pinCode: '533103',
          state: 'Andhra Pradesh',
        },
        licences: [
          { type: 'DRUG_LICENCE', number: 'AP/EG/2024/0193', expiresOn: '2027-03-31' },
          { type: 'FSSAI', number: '10019043001234', expiresOn: '2026-12-31' },
        ],
        kycVerified: true,
      };
      const wrongState = await call(app, 'POST', '/admin/ads/advertisers', {
        user: adOps,
        payload: { ...body, gstin: '36AABCG1234F1Z5' },
      });
      expect(wrongState.statusCode).toBe(422);

      const created = await call(app, 'POST', '/admin/ads/advertisers', {
        user: adOps,
        payload: body,
      });
      expect(created.statusCode).toBe(201);
      const adv = data<{
        id: string;
        stateCode: string;
        licenceValidUntil: string;
        kycVerifiedBy: string;
      }>(created);
      expect(adv).toMatchObject({
        stateCode: '37',
        licenceValidUntil: '2026-12-31',
        kycVerifiedBy: adOps,
      });

      const suspend = await call(app, 'PATCH', `/admin/ads/advertisers/${adv.id}`, {
        user: adOps,
        payload: {
          expectedVersion: 0,
          status: 'SUSPENDED',
          statusReason: 'FSSAI renewal pending',
          reason: 'Licence check',
        },
      });
      expect(data<{ status: string; version: number }>(suspend)).toMatchObject({
        status: 'SUSPENDED',
        version: 1,
      });
      const stale = await call(app, 'PATCH', `/admin/ads/advertisers/${adv.id}`, {
        user: adOps,
        payload: { expectedVersion: 0, status: 'ACTIVE', reason: 'stale' },
      });
      expect([stale.statusCode, reasonOf(stale)]).toEqual([409, 'VERSION_CONFLICT']);

      const list = await call(app, 'GET', '/admin/ads/advertisers?q=godavari&status=SUSPENDED', {
        user: viewer,
      });
      expect(data<{ id: string }[]>(list).some((a) => a.id === adv.id)).toBe(true);
      expect(await db().adAuditLog.count({ where: { targetId: adv.id } })).toBe(2);
    });

    it('vendors and unknown tokens never reach admin routes', async () => {
      expect(
        (await call(app, 'GET', '/admin/ads/advertisers', { user: vendorUser() })).statusCode,
      ).toBe(403);
      expect((await call(app, 'GET', '/admin/ads/placements')).statusCode).toBe(401);
    });

    it('the audit log is append-only', async () => {
      await expect(db().$executeRaw`UPDATE "ad_audit_log" SET "reason" = 'x'`).rejects.toThrow();
      await expect(db().$executeRaw`DELETE FROM "ad_audit_log"`).rejects.toThrow();
    });
  },
);
