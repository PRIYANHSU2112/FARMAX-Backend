import { istToday } from '@farmx/common/stats';
import { randomUUID } from 'node:crypto';

import type { RunInTransaction } from '@farmx/database';
import type { Database } from '@farmx/database/client';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ApplicationsService } from '../../src/features/applications/index.js';
import type { VetsService } from '../../src/features/vets/index.js';
import {
  DB_URL,
  buildTestApp,
  call,
  contacts,
  data,
  errorOf,
  farmer,
  staff,
  vetUser,
} from './harness.js';

/**
 * D-81 P1 against Postgres: the FarmX Vet app's Apply wizard (×5 parallel starts → one draft,
 * If-Match, documents, declarations, idempotent submit), staff review (claim, ask for changes,
 * ×3 parallel approvals → one vet linked to the VET account), re-apply rules, a farmer-app
 * application approved with an invite (accept race, other phones get 404), admin invites,
 * app access, and the auth account events.
 */
const suite = DB_URL === undefined ? describe.skip : describe;

let app: FastifyInstance;
let db: Database;
const TAG = randomUUID().slice(0, 6).toUpperCase();
const ADMIN = staff(['vets.view', 'vets.manage', 'vets.configure']);
const CHECKER = staff(['vets.view', 'vets.manage']);
const DECLARATIONS = '2026-12';
const APPROVE = { kind: 'FREELANCE', serviceTypes: ['PANEL'] };
const phoneOf = (userId: string) => contacts.get(userId)?.phone ?? '';

interface Application {
  id: string;
  status: string;
  version: number;
  reason: string | null;
  reapplyAfter: string | null;
  documents: { id: string }[];
}

suite('vet-service D-81: vet applications from the FarmX Vet app, invites (Postgres)', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    db = app.diContainer.resolve('db');
  });

  afterAll(async () => {
    await db.vet.updateMany({
      where: {
        name: { startsWith: `Dr. App ${TAG}` },
        status: { in: ['ACTIVE', 'ON_LEAVE', 'BLOCKED'] },
      },
      data: { status: 'INACTIVE' },
    });
    await app.close();
  });

  let seq = 0;
  const wizard = () => {
    seq += 1;
    return {
      degrees: ['BVSc'],
      specialities: ['BROILER_HEALTH'],
      languages: ['EN'],
      modes: ['VOICE', 'CHAT'],
      registrationNo: `${TAG}-A${String(seq)}`,
      council: 'APSVC',
      registrationValidTill: '2030-06-30',
      currentStep: 3,
    };
  };
  const put = (token: string, body: object, version?: number) =>
    call(
      app,
      'PUT',
      '/vet/onboarding/application',
      token,
      body,
      version === undefined ? {} : { 'if-match': String(version) },
    );
  const current = async (token: string) =>
    data<Application>(await call(app, 'GET', '/vet/onboarding/application', token));
  const upload = (token: string, type = 'CERTIFICATE') =>
    call(app, 'POST', '/vet/onboarding/application/documents', token, {
      type,
      title: 'APSVC registration',
      receipt: `doc${TAG}${String(seq)}.sig`,
    });
  const submit = (token: string, declarationsVersion = DECLARATIONS) =>
    call(app, 'POST', '/vet/onboarding/application/submit', token, { declarationsVersion });
  /** A complete application of a new VET account, submitted. */
  const submitted = async (token: string) => {
    expect(
      (await put(token, { name: `Dr. App ${TAG}-${String(seq + 1)}`, ...wizard() })).statusCode,
    ).toBe(200);
    expect((await upload(token)).statusCode).toBe(201);
    const res = await submit(token);
    expect(res.statusCode).toBe(200);
    return data<Application>(res).id;
  };
  const approve = (id: string, body: object = APPROVE) =>
    call(app, 'POST', `/admin/vet/applications/${id}/approve`, CHECKER, body);

  it('apply: VET accounts only, ×5 parallel starts → one draft, If-Match, documents, declarations, idempotent submit', async () => {
    const retired = await call(app, 'POST', '/vet/applications', farmer(), {});
    expect(retired.statusCode).toBe(410);
    expect(errorOf(retired).details?.reason).toBe('MOVED_TO_VET_APP');
    expect((await call(app, 'GET', '/vet/onboarding/application', farmer())).statusCode).toBe(403);
    expect(errorOf(await put(vetUser(false), { name: 'Dr. Unverified' })).details?.reason).toBe(
      'PHONE_NOT_VERIFIED',
    );

    const me = vetUser();
    expect(await current(me)).toBeNull();
    const starts = await Promise.all(
      Array.from({ length: 5 }, () => put(me, { name: `Dr. App ${TAG}-start` })),
    );
    expect(starts.filter((r) => r.statusCode === 200)).toHaveLength(1);
    // The losers hit the one-open-per-applicant unique (409) or already see the draft (400: If-Match).
    for (const r of starts.filter((x) => x.statusCode !== 200))
      expect([400, 409]).toContain(r.statusCode);
    const draft = data<Application>(starts.find((r) => r.statusCode === 200) ?? starts[0]!);
    expect(draft.status).toBe('DRAFT');
    expect(
      (await call(app, 'GET', `/admin/vet/applications/${draft.id}`, ADMIN)).statusCode,
      'staff never see drafts',
    ).toBe(404);

    expect((await put(me, wizard())).statusCode, 'If-Match is required').toBe(400);
    const saved = data<Application>(await put(me, wizard(), draft.version));
    expect(saved.version).toBe(draft.version + 1);
    expect(errorOf(await put(me, { about: 'stale' }, draft.version)).details?.reason).toBe(
      'VERSION_CONFLICT',
    );

    expect(errorOf(await submit(me, '2020-01')).details?.reason).toBe('DECLARATIONS_OUTDATED');
    const incomplete = await submit(me);
    expect(incomplete.statusCode, 'no certificate yet').toBe(422);

    const files = await Promise.all([upload(me), upload(me, 'EDUCATION'), upload(me, 'EDUCATION')]);
    expect(files.map((r) => r.statusCode)).toEqual([201, 201, 201]);
    expect((await current(me)).documents, 'parallel uploads never lose one').toHaveLength(3);
    expect(
      (await call(app, 'DELETE', `/vet/onboarding/application/documents/${randomUUID()}`, me))
        .statusCode,
    ).toBe(404);
    const extra = data<{ id: string }>(files[2]).id;
    expect(
      (await call(app, 'DELETE', `/vet/onboarding/application/documents/${extra}`, me)).statusCode,
    ).toBe(200);
    expect((await current(me)).documents).toHaveLength(2);

    // 5 submits an hour per account: 2 used above, 3 in parallel here.
    const submits = await Promise.all([submit(me), submit(me), submit(me)]);
    expect(submits.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect(submits.map((r) => data<Application>(r).status)).toEqual([
      'SUBMITTED',
      'SUBMITTED',
      'SUBMITTED',
    ]);
    expect(
      await db.vetAuditLog.count({
        where: { targetId: draft.id, action: 'vet_application.submitted' },
      }),
    ).toBe(1);
    expect(errorOf(await put(me, { about: 'late' }, saved.version)).details?.reason).toBe(
      'NOT_EDITABLE',
    );
  });

  it('review: claim, ask for changes, resubmit, ×3 parallel approvals → one vet on the VET account; app access', async () => {
    const me = vetUser();
    const id = await submitted(me);

    const claimed = await call(app, 'POST', `/admin/vet/applications/${id}/claim`, CHECKER);
    expect(data<{ status: string }>(claimed).status).toBe('UNDER_REVIEW');
    expect(
      (
        await call(app, 'POST', `/admin/vet/applications/${id}/request-changes`, CHECKER, {
          note: 'Upload a clearer certificate',
        })
      ).statusCode,
    ).toBe(200);
    const back = await current(me);
    expect(back).toMatchObject({ status: 'NEEDS_CHANGES', reason: 'Upload a clearer certificate' });
    expect(
      data<Application>(await put(me, { about: 'Ten years with layers' }, back.version)).status,
    ).toBe('NEEDS_CHANGES');
    expect(data<Application>(await submit(me)).status).toBe('SUBMITTED');

    expect(
      (await approve(id, { ...APPROVE, invitePhone: '+919812345678' })).statusCode,
      'a vet-app application links its own applicant',
    ).toBe(422);
    const approvals = await Promise.all([approve(id), approve(id), approve(id)]);
    expect(approvals.filter((r) => r.statusCode === 200)).toHaveLength(1);
    for (const r of approvals.filter((x) => x.statusCode !== 200))
      expect(errorOf(r).details?.reason).toBe('ALREADY_DECIDED');
    const vetId = data<{ vetId: string }>(
      approvals.find((r) => r.statusCode === 200) ?? approvals[0],
    ).vetId;
    const vet = data<{
      linkedUserType: string;
      onboardedVia: string;
      registration: { verified: boolean };
      documents: unknown[];
    }>(await call(app, 'GET', `/admin/vet/vets/${vetId}`, ADMIN));
    expect(vet).toMatchObject({
      linkedUserType: 'VET',
      onboardedVia: 'SELF',
      registration: { verified: true },
    });
    expect(vet.documents).toHaveLength(1);
    expect((await call(app, 'GET', '/vet/doctor/me', me)).statusCode).toBe(200);
    expect((await current(me)).status).toBe('APPROVED');
    expect(errorOf(await put(me, { name: 'Dr. Again' })).details?.reason).toBe('ALREADY_APPROVED');

    const access = (action: string, reason: string) =>
      call(app, 'POST', `/admin/vet/vets/${vetId}/app-access`, ADMIN, { action, reason });
    expect((await access('SUSPEND', 'Lost phone reported')).statusCode).toBe(200);
    const paused = await call(app, 'GET', '/vet/doctor/me', me);
    expect(paused.statusCode).toBe(403);
    expect(errorOf(paused).details?.reason).toBe('APP_ACCESS_SUSPENDED');
    expect(errorOf(await access('SUSPEND', 'Lost phone again')).details?.reason).toBe(
      'ALREADY_SUSPENDED',
    );
    expect((await access('RESTORE', 'Phone found again')).statusCode).toBe(200);
    expect((await call(app, 'GET', '/vet/doctor/me', me)).statusCode).toBe(200);

    const day = istToday();
    const sla = data<{ inSla: number }>(
      await call(app, 'GET', `/admin/vet/applications/sla?from=${day}&to=${day}`, ADMIN),
    );
    expect(sla.inSla).toBeGreaterThanOrEqual(1);
    expect(
      (
        await call(
          app,
          'GET',
          `/admin/vet/applications/sla?from=${day}&to=${day}`,
          staff(['vets.manage']),
        )
      ).statusCode,
    ).toBe(403);
  });

  it('re-apply: WITHDRAWN starts again at once; REJECTED waits reapplyWaitDays', async () => {
    const me = vetUser();
    const first = data<Application>(await put(me, { name: `Dr. App ${TAG}-W`, ...wizard() }));
    const withdrawals = await Promise.all(
      [1, 2, 3].map(() => call(app, 'POST', '/vet/onboarding/application/withdraw', me)),
    );
    expect(withdrawals.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect(
      await db.vetAuditLog.count({
        where: { targetId: first.id, action: 'vet_application.withdrawn' },
      }),
    ).toBe(1);
    const again = data<Application>(await put(me, { name: `Dr. App ${TAG}-W2` }));
    expect(again.id).not.toBe(first.id);
    expect(again.status).toBe('DRAFT');

    const other = vetUser();
    const id = await submitted(other);
    expect(
      (await call(app, 'POST', `/admin/vet/applications/${id}/reject`, CHECKER, {})).statusCode,
    ).toBe(422);
    expect(
      data<{ status: string }>(
        await call(app, 'POST', `/admin/vet/applications/${id}/reject`, CHECKER, {
          reason: 'Registration could not be verified',
        }),
      ).status,
    ).toBe('REJECTED');
    const mine = await current(other);
    expect(mine.reason).toBe('Registration could not be verified');
    expect(mine.reapplyAfter).not.toBeNull();
    expect(errorOf(await put(other, { name: 'Dr. Later' })).details?.reason).toBe('REAPPLY_WAIT');
  });

  it('farmer-app application: approved with an invite to a vet-app number; accept race; other phones get 404', async () => {
    const applicant = farmer();
    const row = await db.vetApplication.create({
      data: {
        applicantUserId: applicant,
        source: 'FARMER_APP',
        status: 'SUBMITTED',
        phone: phoneOf(applicant),
        name: `Dr. App ${TAG}-F`,
        degrees: ['BVSc'],
        specialities: ['BROILER_HEALTH'],
        languages: ['EN'],
        territoryCodes: ['WG'],
        modes: ['VOICE'],
        registrationNo: `${TAG}-F1`,
        council: 'APSVC',
        registrationValidTill: new Date('2030-06-30'),
        submittedAt: new Date(),
        documents: [
          {
            type: 'CERTIFICATE',
            title: 'APSVC registration',
            key: `vet/${TAG}f.pdf`,
            mime: 'application/pdf',
            size: 1,
          },
        ],
      },
    });
    expect(
      errorOf(
        await call(app, 'POST', `/admin/vet/applications/${row.id}/request-changes`, CHECKER, {
          note: 'Please fix the certificate',
        }),
      ).details?.reason,
    ).toBe('NOT_EDITABLE_SOURCE');
    expect((await approve(row.id)).statusCode, 'needs an invite phone or a staff account').toBe(
      422,
    );
    expect(
      errorOf(await approve(row.id, { ...APPROVE, invitePhone: phoneOf(applicant) })).details
        ?.reason,
      "the applicant's farmer number cannot sign in to the vet app",
    ).toBe('PHONE_IN_USE');

    const owner = vetUser();
    const approved = data<{ vetId: string }>(
      await approve(row.id, { ...APPROVE, invitePhone: phoneOf(owner) }),
    );
    const invite = data<{ id: string; vet: { id: string } } | null>(
      await call(app, 'GET', '/vet/onboarding/invite', owner),
    );
    expect(invite?.vet.id).toBe(approved.vetId);
    const inviteId = invite?.id ?? '';
    const stranger = vetUser();
    expect(data(await call(app, 'GET', '/vet/onboarding/invite', stranger))).toBeNull();
    expect(
      (await call(app, 'POST', `/vet/onboarding/invites/${inviteId}/accept`, stranger)).statusCode,
    ).toBe(404);

    const accepts = await Promise.all(
      [1, 2, 3].map(() => call(app, 'POST', `/vet/onboarding/invites/${inviteId}/accept`, owner)),
    );
    expect(accepts.filter((r) => r.statusCode === 200)).toHaveLength(1);
    for (const r of accepts.filter((x) => x.statusCode !== 200))
      expect([404, 409]).toContain(r.statusCode);
    expect(
      data<{ linkedUserType: string }>(
        await call(app, 'GET', `/admin/vet/vets/${approved.vetId}`, ADMIN),
      ).linkedUserType,
    ).toBe('VET');
    expect((await call(app, 'GET', '/vet/doctor/me', owner)).statusCode).toBe(200);
  });

  it('admin invites: one live invite per vet, no farmer numbers, resend, revoke', async () => {
    const vet = data<{ id: string }>(
      await call(app, 'POST', '/admin/vet/vets', ADMIN, {
        kind: 'FREELANCE',
        name: `Dr. App ${TAG}-I`,
        degrees: ['BVSc'],
        specialities: ['LAYERS'],
        languages: ['EN'],
        territoryCodes: ['WG'],
        serviceTypes: ['PANEL'],
        modes: ['VOICE'],
        registrationNo: `${TAG}-I1`,
        council: 'APSVC',
        registrationValidTill: '2030-12-31',
      }),
    );
    const owner = vetUser();
    const created = await call(app, 'POST', '/admin/vet/invites', ADMIN, {
      vetId: vet.id,
      phone: phoneOf(owner),
    });
    expect(created.statusCode).toBe(201);
    const invite = data<{ id: string; status: string; sentCount: number }>(created);
    expect(invite).toMatchObject({ status: 'PENDING', sentCount: 1 });
    expect(
      errorOf(
        await call(app, 'POST', '/admin/vet/invites', ADMIN, {
          vetId: vet.id,
          phone: phoneOf(farmer()),
        }),
      ).details?.reason,
    ).toBe('PHONE_IN_USE');
    expect(
      errorOf(
        await call(app, 'POST', '/admin/vet/invites', ADMIN, {
          vetId: vet.id,
          phone: phoneOf(vetUser()),
        }),
      ).details?.reason,
    ).toBe('INVITE_PENDING');

    expect(
      data<{ sentCount: number }>(
        await call(app, 'POST', `/admin/vet/invites/${invite.id}/resend`, ADMIN),
      ).sentCount,
    ).toBe(2);
    expect((await call(app, 'GET', '/admin/vet/invites', staff(['vets.consult']))).statusCode).toBe(
      403,
    );
    expect(
      data<{ id: string }[]>(
        await call(app, 'GET', `/admin/vet/invites?vetId=${vet.id}`, ADMIN),
      ).map((i) => i.id),
    ).toEqual([invite.id]);
    expect(
      (
        await call(app, 'POST', `/admin/vet/invites/${invite.id}/revoke`, ADMIN, {
          reason: 'Wrong number typed',
        })
      ).statusCode,
    ).toBe(200);
    expect(
      errorOf(await call(app, 'POST', `/admin/vet/invites/${invite.id}/resend`, ADMIN)).details
        ?.reason,
    ).toBe('INVITE_CLOSED');
    expect(
      (await call(app, 'POST', `/vet/onboarding/invites/${invite.id}/accept`, owner)).statusCode,
    ).toBe(404);
  });

  it('auth account events: deletion pending holds the vet, cancel lifts it, deletion anonymizes it', async () => {
    const me = vetUser();
    const vetId = data<{ vetId: string }>(await approve(await submitted(me))).vetId;
    const vets = app.diContainer.resolve<VetsService>('vetsService');
    const run = app.diContainer.resolve<RunInTransaction>('runInTransaction');
    const status = (s: 'PENDING_DELETION' | 'ACTIVE') =>
      run((tx) =>
        vets.onAccountStatus(tx, {
          userId: me,
          previousStatus: s === 'ACTIVE' ? 'PENDING_DELETION' : 'ACTIVE',
          status: s,
          changedByUserId: null,
        }),
      );
    const vetRow = () => db.vet.findUniqueOrThrow({ where: { id: vetId } });

    await status('PENDING_DELETION');
    await status('PENDING_DELETION');
    expect((await vetRow()).accountHold).toBe('PENDING_DELETION');
    expect(
      await db.vetAuditLog.count({ where: { targetId: vetId, action: 'vet.account_hold_set' } }),
      'a replayed event changes nothing',
    ).toBe(1);
    await status('ACTIVE');
    expect((await vetRow()).accountHold).toBeNull();

    await run((tx) => vets.onAccountDeleted(tx, { userId: me, deletedByUserId: null }));
    expect(await vetRow()).toMatchObject({
      status: 'INACTIVE',
      userId: null,
      linkedUserType: null,
      photoUrl: null,
    });

    // Applications of a deleted account: open ones withdrawn, contact data and files dropped.
    const apps = app.diContainer.resolve<ApplicationsService>('applicationsService');
    const other = vetUser();
    const open = data<Application>(await put(other, { name: `Dr. App ${TAG}-D` }));
    for (const userId of [me, other])
      await run((tx) => apps.onAccountDeleted(tx, { userId, deletedByUserId: null }));
    expect(await db.vetApplication.findUniqueOrThrow({ where: { id: open.id } })).toMatchObject({
      status: 'WITHDRAWN',
      phone: '',
      email: null,
    });
    const approved = await db.vetApplication.findFirstOrThrow({ where: { applicantUserId: me } });
    expect(approved).toMatchObject({ status: 'APPROVED', phone: '', documents: [] });
  });
});
