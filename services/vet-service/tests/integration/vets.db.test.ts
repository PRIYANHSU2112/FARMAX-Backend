import { istToday } from '@farmx/common/stats';
import { randomUUID } from 'node:crypto';

import type { Database } from '@farmx/database/client';
import type { FastifyInstance } from 'fastify';
import type Joi from 'joi';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  HomeSchema,
  OptionsViewSchema,
  SlotsSchema,
  VetCardSchema,
  VetDetailSchema,
} from '../../src/features/directory/directory.docs.js';
import {
  DB_URL,
  buildTestApp,
  call,
  data,
  errorOf,
  farmer,
  newFarm,
  staff,
  staffUser,
} from './harness.js';

/**
 * D-63 phase 2 against Postgres: warehouse scope, maker ≠ checker, unique keys, state machine +
 * trigger + expiry job, availability (validation, If-Match, ×5 parallel replace), holidays,
 * the farmer directory (listing rules, ranking, filters, Figma contract shapes, IDOR), favourites
 * (×10 parallel), doctor profile / presence, applications (×5 apply, ×3 approve), options,
 * settings.
 */
const suite = DB_URL === undefined ? describe.skip : describe;

let app: FastifyInstance;
let db: Database;
const TAG = randomUUID().slice(0, 6).toUpperCase();
let regNo = 0;
const W1 = randomUUID();
const W2 = randomUUID();
const ADMIN = staff(['vets.view', 'vets.manage', 'vets.configure']);
const CHECKER = staff(['vets.view', 'vets.manage']);
const W1_ADMIN = staff([], { [W1]: ['vets.view', 'vets.manage'] });
const F = farmer();
const FARM = newFarm(F, 'ACTIVE', { territoryCode: 'WG', productionTypes: ['LAYER'] });
const OTHER_FARM = newFarm(farmer());

interface Vet {
  id: string;
  version: number;
  status: string;
  registration: { verified: boolean; updatedBy: string };
}

const conforms = (schema: Joi.Schema, value: unknown) => {
  const { error } = schema.validate(value, { allowUnknown: false });
  expect(error?.message).toBeUndefined();
};

suite('vet-service phase 2: vets, availability, directory, applications (Postgres)', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    db = app.diContainer.resolve('db');
  });
  afterAll(async () => {
    // Leave no listed vets behind (the directory test reads the first 100).
    await db.vet.updateMany({
      where: {
        name: { startsWith: `Dr. Test ${TAG}` },
        status: { in: ['ACTIVE', 'ON_LEAVE', 'BLOCKED'] },
      },
      data: { status: 'INACTIVE' },
    });
    await app.close();
  });

  const vetBody = (over: Record<string, unknown> = {}) => {
    regNo += 1;
    return {
      kind: 'WAREHOUSE',
      nodeId: W1,
      name: `Dr. Test ${TAG}-${regNo}`,
      degrees: ['BVSc', 'MVSc'],
      specialities: ['LAYERS', 'RESPIRATORY'],
      languages: ['EN'],
      territoryCodes: ['WG'],
      serviceTypes: ['PANEL'],
      modes: ['VOICE', 'CHAT'],
      registrationNo: `${TAG}-${regNo}`,
      council: 'APSVC',
      registrationValidTill: '2030-12-31',
      ...over,
    };
  };
  const createVet = (token: string, over: Record<string, unknown> = {}) =>
    call(app, 'POST', '/admin/vet/vets', token, vetBody(over));
  const ALL_WEEK = Array.from({ length: 7 }, (_, i) => ({
    weekday: i + 1,
    start: '00:00',
    end: '24:00',
    slotMinutes: 30,
    modes: ['VOICE', 'CHAT'],
  }));
  /** A vet farmers can see: linked account, verified registration, rules every day. */
  const listedVet = async (over: Record<string, unknown> = {}) => {
    const vet = data<Vet>(await createVet(ADMIN, { userId: staff(['vets.consult']), ...over }));
    expect(
      (await call(app, 'POST', `/admin/vet/vets/${vet.id}/verify-registration`, CHECKER))
        .statusCode,
    ).toBe(200);
    const put = await call(
      app,
      'PUT',
      `/admin/vet/vets/${vet.id}/availability`,
      ADMIN,
      { rules: ALL_WEEK },
      { 'if-match': '0' },
    );
    expect(put.statusCode).toBe(200);
    return vet.id;
  };

  it('scope: a warehouse admin sees and manages only the WAREHOUSE vets of their warehouse', async () => {
    const a = data<Vet>(await createVet(ADMIN));
    const b = data<Vet>(await createVet(ADMIN, { nodeId: W2 }));
    const c = data<Vet>(await createVet(ADMIN, { kind: 'FREELANCE', nodeId: null }));
    const list = data<Vet[]>(await call(app, 'GET', `/admin/vet/vets?limit=100`, W1_ADMIN)).map(
      (v) => v.id,
    );
    expect(list).toContain(a.id);
    expect(list).not.toContain(b.id);
    expect(list).not.toContain(c.id);
    expect((await call(app, 'GET', `/admin/vet/vets/${b.id}`, W1_ADMIN)).statusCode).toBe(404);
    expect((await call(app, 'GET', `/admin/vet/vets/${c.id}`, W1_ADMIN)).statusCode).toBe(404);
    expect((await call(app, 'GET', `/admin/vet/vets/${a.id}`, W1_ADMIN)).statusCode).toBe(200);
    expect((await createVet(W1_ADMIN, { kind: 'FREELANCE', nodeId: null })).statusCode).toBe(403);
    expect((await createVet(W1_ADMIN, { nodeId: W2 })).statusCode).toBe(403);
    expect((await createVet(W1_ADMIN)).statusCode).toBe(201);
    const move = await call(
      app,
      'PATCH',
      `/admin/vet/vets/${a.id}`,
      W1_ADMIN,
      { nodeId: W2 },
      { 'if-match': String(a.version) },
    );
    expect(move.statusCode).toBe(403);
    expect((await call(app, 'GET', '/admin/vet/vets', staffUser())).statusCode).toBe(403);
    expect((await call(app, 'GET', '/admin/vet/vets', F)).statusCode).toBe(403);
  });

  it('registration: maker ≠ checker; changing it clears the verification', async () => {
    const vet = data<Vet>(await createVet(ADMIN));
    const own = await call(app, 'POST', `/admin/vet/vets/${vet.id}/verify-registration`, ADMIN);
    expect(errorOf(own).details?.reason).toBe('MAKER_CHECKER');
    const ok = await call(app, 'POST', `/admin/vet/vets/${vet.id}/verify-registration`, CHECKER);
    expect(data<Vet>(ok).registration.verified).toBe(true);
    const again = await call(app, 'POST', `/admin/vet/vets/${vet.id}/verify-registration`, CHECKER);
    expect(errorOf(again).details?.reason).toBe('ALREADY_VERIFIED');
    const edited = data<Vet>(
      await call(
        app,
        'PATCH',
        `/admin/vet/vets/${vet.id}`,
        CHECKER,
        { registrationNo: `${TAG}-X${regNo}` },
        { 'if-match': String(data<Vet>(ok).version) },
      ),
    );
    expect(edited.registration).toMatchObject({ verified: false, updatedBy: CHECKER });
    expect(
      errorOf(await call(app, 'POST', `/admin/vet/vets/${vet.id}/verify-registration`, CHECKER))
        .details?.reason,
    ).toBe('MAKER_CHECKER');
    expect(
      (await call(app, 'POST', `/admin/vet/vets/${vet.id}/verify-registration`, ADMIN)).statusCode,
    ).toBe(200);
    const stale = await call(
      app,
      'PATCH',
      `/admin/vet/vets/${vet.id}`,
      ADMIN,
      { name: 'x y' },
      { 'if-match': '0' },
    );
    expect(errorOf(stale).details?.reason).toBe('VERSION_CONFLICT');
  });

  it('unique council registration and one vet per staff account; links need a staff account', async () => {
    const body = vetBody();
    expect((await call(app, 'POST', '/admin/vet/vets', ADMIN, body)).statusCode).toBe(201);
    const dup = await call(app, 'POST', '/admin/vet/vets', ADMIN, { ...body, name: 'Other' });
    expect(errorOf(dup).details?.reason).toBe('REGISTRATION_TAKEN');
    const user = staff(['vets.consult']);
    expect((await createVet(ADMIN, { userId: user })).statusCode).toBe(201);
    expect(errorOf(await createVet(ADMIN, { userId: user })).details?.reason).toBe(
      'USER_ALREADY_VET',
    );
    expect((await createVet(ADMIN, { userId: farmer() })).statusCode).toBe(422);
    expect((await createVet(ADMIN, { specialities: ['NOPE_CODE'] })).statusCode).toBe(422);
  });

  it('status machine, trigger backstop and the registration-expiry job', async () => {
    const vet = data<Vet>(await createVet(ADMIN));
    const move = (to: string) =>
      call(app, 'POST', `/admin/vet/vets/${vet.id}/status`, ADMIN, { to, reason: 'test reason' });
    expect(data<Vet>(await move('ON_LEAVE')).status).toBe('ON_LEAVE');
    expect(data<Vet>(await move('ACTIVE')).status).toBe('ACTIVE');
    expect(data<Vet>(await move('INACTIVE')).status).toBe('INACTIVE');
    expect(errorOf(await move('ON_LEAVE')).details?.reason).toBe('INVALID_TRANSITION');
    await expect(
      db.$executeRawUnsafe(`UPDATE vets SET status = 'ON_LEAVE' WHERE id = $1::uuid`, vet.id),
    ).rejects.toThrow(/illegal vet status change/);

    const lapsed = data<Vet>(await createVet(ADMIN, { registrationValidTill: '2026-01-01' }));
    const result = await app.diContainer.resolve('vetsService').blockExpiredRegistrations();
    expect(result.blocked).toBeGreaterThanOrEqual(1);
    const after = data<Vet>(await call(app, 'GET', `/admin/vet/vets/${lapsed.id}`, ADMIN));
    expect(after.status).toBe('BLOCKED');
    const back = await call(app, 'POST', `/admin/vet/vets/${lapsed.id}/status`, ADMIN, {
      to: 'ACTIVE',
      reason: 'renewed?',
    });
    expect(errorOf(back).details?.reason).toBe('REGISTRATION_NOT_VALID');
  });

  it('availability: validation, If-Match and ×5 parallel replaces (exactly one wins)', async () => {
    const vet = data<Vet>(await createVet(ADMIN));
    const url = `/admin/vet/vets/${vet.id}/availability`;
    const overlap = await call(
      app,
      'PUT',
      url,
      ADMIN,
      {
        rules: [ALL_WEEK[0], { ...ALL_WEEK[0], start: '10:00', end: '12:00' }],
      },
      { 'if-match': '0' },
    );
    expect(overlap.statusCode).toBe(422);
    const video = await call(
      app,
      'PUT',
      url,
      ADMIN,
      { rules: [{ ...ALL_WEEK[0], modes: ['VIDEO'] }] },
      { 'if-match': '0' },
    );
    expect(video.statusCode).toBe(422);
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        call(app, 'PUT', url, ADMIN, { rules: ALL_WEEK }, { 'if-match': '0' }),
      ),
    );
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    for (const r of results.filter((x) => x.statusCode !== 200))
      expect(errorOf(r).details?.reason).toBe('VERSION_CONFLICT');
    expect(await db.vetAvailabilityRule.count({ where: { vetId: vet.id } })).toBe(7);

    const off = await call(app, 'POST', `/admin/vet/vets/${vet.id}/time-off`, ADMIN, {
      startsAt: new Date(Date.now() + 3_600_000).toISOString(),
      endsAt: new Date(Date.now() + 7_200_000).toISOString(),
      reason: 'Clinic visit',
    });
    expect(off.statusCode).toBe(201);
    const bad = await call(app, 'POST', `/admin/vet/vets/${vet.id}/time-off`, ADMIN, {
      startsAt: new Date(Date.now() - 7_200_000).toISOString(),
      endsAt: new Date(Date.now() - 3_600_000).toISOString(),
    });
    expect(bad.statusCode).toBe(422);
    const del = await call(
      app,
      'DELETE',
      `/admin/vet/vets/${vet.id}/time-off/${data<{ id: string }>(off).id}`,
      ADMIN,
    );
    expect(del.statusCode).toBe(200);
  });

  it('holidays: one per date and scope; a warehouse admin cannot add a global one', async () => {
    // A random far-future date: holidays stay in the shared test DB between runs.
    const year = 2100 + Math.floor(Math.random() * 800);
    const mm = String(1 + Math.floor(Math.random() * 12)).padStart(2, '0');
    const dd = String(1 + Math.floor(Math.random() * 28)).padStart(2, '0');
    const body = { date: `${String(year)}-${mm}-${dd}`, name: 'Sankranti', nodeId: null };
    expect((await call(app, 'POST', '/admin/vet/holidays', ADMIN, body)).statusCode).toBe(201);
    expect(
      errorOf(await call(app, 'POST', '/admin/vet/holidays', ADMIN, body)).details?.reason,
    ).toBe('HOLIDAY_EXISTS');
    expect((await call(app, 'POST', '/admin/vet/holidays', W1_ADMIN, body)).statusCode).toBe(403);
    expect(
      (await call(app, 'POST', '/admin/vet/holidays', W1_ADMIN, { ...body, nodeId: W1 }))
        .statusCode,
    ).toBe(201);
    expect(
      (await call(app, 'POST', '/admin/vet/holidays', W1_ADMIN, { ...body, nodeId: W2 }))
        .statusCode,
    ).toBe(403);
  });

  it('directory: only listed vets; best match first; filters; Figma contract shapes; IDOR → 404', async () => {
    const near = await listedVet();
    const far = await listedVet({
      kind: 'FREELANCE',
      nodeId: null,
      territoryCodes: ['KR'],
      specialities: ['BROILER_HEALTH'],
      languages: ['HI'],
    });
    const hidden = data<Vet>(await createVet(ADMIN, { userId: staff(['vets.consult']) })).id; // unverified
    const cert = await call(app, 'POST', `/admin/vet/vets/${near}/documents`, ADMIN, {
      type: 'CERTIFICATE',
      title: 'Medical certificate',
      receipt: 'abc.def',
      isPublic: true,
    });
    expect(cert.statusCode).toBe(201);
    await call(app, 'POST', `/admin/vet/vets/${near}/documents`, ADMIN, {
      type: 'EDUCATION',
      title: 'MVSc',
      specialities: ['LAYERS'],
      isPublic: true,
    });

    const list = data<{ vetId: string }[]>(
      await call(app, 'GET', `/vet/vets?farmId=${FARM}&limit=100`, F),
    );
    const ids = list.map((c) => c.vetId);
    expect(ids).toContain(near);
    expect(ids).toContain(far);
    expect(ids).not.toContain(hidden);
    expect(ids.indexOf(near)).toBeLessThan(ids.indexOf(far));
    for (const card of list) conforms(VetCardSchema, card);
    const chip = (q: string) =>
      call(app, 'GET', `/vet/vets?farmId=${FARM}&limit=100&${q}`, F).then((r) =>
        data<{ vetId: string }[]>(r).map((c) => c.vetId),
      );
    expect(await chip('territory=FARM')).toContain(near);
    expect(await chip('territory=FARM')).not.toContain(far);
    expect(await chip('language=HI')).toContain(far);
    expect(await chip('language=HI')).not.toContain(near);
    expect(await chip('speciality=LAYERS')).not.toContain(far);

    const page1 = await call(app, 'GET', `/vet/vets?farmId=${FARM}&limit=1`, F);
    const next = page1.json<{ meta: { nextCursor: string | null } }>().meta.nextCursor;
    expect(next).not.toBeNull();
    const page2 = data<{ vetId: string }[]>(
      await call(app, 'GET', `/vet/vets?farmId=${FARM}&limit=1&cursor=${next ?? ''}`, F),
    );
    expect(page2[0]?.vetId).not.toBe(data<{ vetId: string }[]>(page1)[0]?.vetId);

    const home = data<{ bookForLater: unknown[] }>(
      await call(app, 'GET', `/vet/home?farmId=${FARM}`, F),
    );
    conforms(HomeSchema, home);
    conforms(OptionsViewSchema, data(await call(app, 'GET', '/vet/options', F)));
    const detail = data<{
      certifications: { imageUrl: string }[];
      education: { title: string }[];
      nextSlot: unknown;
    }>(await call(app, 'GET', `/vet/vets/${near}`, F));
    conforms(VetDetailSchema, detail);
    expect(detail.certifications[0]?.imageUrl).toMatch(/^https:\/\/signed\.test\//);
    expect(detail.education[0]?.title).toBe('MVSc');
    expect(detail.nextSlot).not.toBeNull();
    const slots = data<{ days: { slots: { available: boolean }[] }[] }>(
      await call(app, 'GET', `/vet/vets/${near}/slots?days=3`, F),
    );
    conforms(SlotsSchema, slots);
    expect(slots.days.flatMap((d) => d.slots).some((s) => s.available)).toBe(true);

    for (const res of await Promise.all([
      call(app, 'GET', `/vet/home?farmId=${OTHER_FARM}`, F),
      call(app, 'GET', `/vet/vets?farmId=${OTHER_FARM}`, F),
      call(app, 'GET', `/vet/vets/${hidden}`, F),
      call(app, 'GET', `/vet/vets/${hidden}/slots`, F),
    ]))
      expect(res.statusCode).toBe(404);
  });

  it('favourites: ×10 parallel hearts → one row; removal is idempotent', async () => {
    const vetId = await listedVet();
    const f = farmer();
    const puts = await Promise.all(
      Array.from({ length: 10 }, () => call(app, 'PUT', `/vet/vets/${vetId}/favorite`, f)),
    );
    for (const r of puts) expect(r.statusCode).toBe(200);
    expect(await db.vetFavorite.count({ where: { userId: f, vetId } })).toBe(1);
    expect(
      data<{ vetId: string }[]>(await call(app, 'GET', '/vet/me/favorites', f)).map((c) => c.vetId),
    ).toEqual([vetId]);
    expect(
      data<{ isFavorite: boolean }>(await call(app, 'GET', `/vet/vets/${vetId}`, f)).isFavorite,
    ).toBe(true);
    for (let i = 0; i < 2; i += 1)
      expect((await call(app, 'DELETE', `/vet/vets/${vetId}/favorite`, f)).statusCode).toBe(200);
    expect(await db.vetFavorite.count({ where: { userId: f, vetId } })).toBe(0);
  });

  it('doctor: own profile, presence (home "vets online"), own availability', async () => {
    expect(
      errorOf(await call(app, 'GET', '/vet/doctor/me', staff(['vets.consult']))).details?.reason,
    ).toBe('NOT_A_VET');
    expect((await call(app, 'GET', '/vet/doctor/me', staffUser())).statusCode).toBe(403);
    const doctor = staff(['vets.consult']);
    const vet = data<Vet>(await createVet(ADMIN, { userId: doctor }));
    await call(app, 'POST', `/admin/vet/vets/${vet.id}/verify-registration`, CHECKER);
    const me = data<Vet & { online: boolean }>(await call(app, 'GET', '/vet/doctor/me', doctor));
    expect(me.id).toBe(vet.id);
    const mine = data<{ version: number }>(
      await call(app, 'GET', '/vet/doctor/me/availability', doctor),
    );
    const saved = await call(
      app,
      'PUT',
      '/vet/doctor/me/availability',
      doctor,
      { rules: ALL_WEEK },
      { 'if-match': String(mine.version) },
    );
    expect(saved.statusCode).toBe(200);
    expect(
      (await call(app, 'PUT', '/vet/doctor/me/presence', doctor, { online: true })).statusCode,
    ).toBe(200);
    const card = data<{ vetId: string; online: boolean | null }[]>(
      await call(app, 'GET', `/vet/vets?farmId=${FARM}&limit=100`, F),
    ).find((c) => c.vetId === vet.id);
    expect(card?.online).toBe(true);
    const home = data<{ hero: { onlineVets: number } }>(
      await call(app, 'GET', `/vet/home?farmId=${FARM}`, F),
    );
    expect(home.hero.onlineVets).toBeGreaterThanOrEqual(1);
    await call(app, 'POST', `/admin/vet/vets/${vet.id}/status`, ADMIN, {
      to: 'ON_LEAVE',
      reason: 'Annual leave',
    });
    expect(
      errorOf(await call(app, 'POST', '/vet/doctor/me/presence/heartbeat', doctor)).details?.reason,
    ).toBe('VET_NOT_ACTIVE');
    const edit = await call(
      app,
      'PATCH',
      '/vet/doctor/me',
      doctor,
      { about: 'Layers' },
      { 'if-match': '0' },
    );
    expect(errorOf(edit).details?.reason).toBe('VERSION_CONFLICT');
  });

  it('applications: verified phone, one under review (×5), maker ≠ checker, ×3 approvals → one vet', async () => {
    const body = (registrationNo: string) => ({
      name: 'Dr. Lavanya',
      degrees: ['BVSc'],
      specialities: ['BROILER_HEALTH'],
      languages: ['EN'],
      territoryCodes: ['WG'],
      modes: ['VOICE', 'CHAT'],
      registrationNo,
      council: 'APSVC',
      registrationValidTill: '2030-06-30',
      documents: [{ type: 'CERTIFICATE', title: 'APSVC registration', receipt: 'abc.def' }],
    });
    expect(
      errorOf(await call(app, 'POST', '/vet/applications', farmer(false), body(`${TAG}-A0`)))
        .details?.reason,
    ).toBe('PHONE_NOT_VERIFIED');
    const applicant = farmer();
    const tries = await Promise.all(
      Array.from({ length: 5 }, () =>
        call(app, 'POST', '/vet/applications', applicant, body(`${TAG}-A1`)),
      ),
    );
    expect(tries.filter((r) => r.statusCode === 201)).toHaveLength(1);
    for (const r of tries.filter((x) => x.statusCode !== 201))
      expect(errorOf(r).details?.reason).toBe('APPLICATION_PENDING');
    const appId = data<{ id: string }>(tries.find((r) => r.statusCode === 201) ?? tries[0]!).id;
    expect(data<unknown[]>(await call(app, 'GET', '/vet/applications/me', applicant))).toHaveLength(
      1,
    );

    const self = await call(app, 'POST', `/admin/vet/applications/${appId}/approve`, CHECKER, {
      userId: CHECKER,
      kind: 'FREELANCE',
      serviceTypes: ['PANEL'],
    });
    expect(errorOf(self).details?.reason).toBe('MAKER_CHECKER');
    const doctor = staff(['vets.consult']);
    const approvals = await Promise.all(
      Array.from({ length: 3 }, () =>
        call(app, 'POST', `/admin/vet/applications/${appId}/approve`, CHECKER, {
          userId: doctor,
          kind: 'FREELANCE',
          serviceTypes: ['PANEL'],
        }),
      ),
    );
    expect(approvals.filter((r) => r.statusCode === 200)).toHaveLength(1);
    for (const r of approvals.filter((x) => x.statusCode !== 200))
      expect(errorOf(r).details?.reason).toBe('ALREADY_DECIDED');
    const vetId = data<{ vetId: string }>(
      approvals.find((r) => r.statusCode === 200) ?? approvals[0]!,
    ).vetId;
    const vet = data<Vet & { documents: unknown[] }>(
      await call(app, 'GET', `/admin/vet/vets/${vetId}`, ADMIN),
    );
    expect(vet.registration.verified).toBe(true);
    expect(vet.documents).toHaveLength(1);
    expect(
      errorOf(
        await call(app, 'POST', `/admin/vet/applications/${appId}/reject`, CHECKER, {
          reason: 'too late now',
        }),
      ).details?.reason,
    ).toBe('ALREADY_DECIDED');

    {
      const day = istToday();
      const sla = data<{ entered: number; inSla: number; open: number }>(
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
    }
  });

  it('options and settings: unique codes, inactive codes refused, typed values with If-Match', async () => {
    const code = `SPEC_${TAG}`;
    const created = await call(app, 'POST', '/admin/vet/options', ADMIN, {
      kind: 'SPECIALITY',
      code,
      label: 'Test',
    });
    expect(created.statusCode).toBe(201);
    expect(
      errorOf(
        await call(app, 'POST', '/admin/vet/options', ADMIN, {
          kind: 'SPECIALITY',
          code,
          label: 'Again',
        }),
      ).details?.reason,
    ).toBe('OPTION_CODE_TAKEN');
    const opt = data<{ id: string; version: number }>(created);
    await call(
      app,
      'PATCH',
      `/admin/vet/options/${opt.id}`,
      ADMIN,
      { active: false },
      { 'if-match': String(opt.version) },
    );
    expect((await createVet(ADMIN, { specialities: [code] })).statusCode).toBe(422);
    expect(
      (
        await call(app, 'POST', '/admin/vet/options', CHECKER, {
          kind: 'LANGUAGE',
          code: `L_${TAG}`,
          label: 'x',
        })
      ).statusCode,
    ).toBe(403);

    const settings = data<{ key: string; version: number; value: number }[]>(
      await call(app, 'GET', '/admin/vet/settings', ADMIN),
    );
    const consults = settings.find((s) => s.key === 'topRatedMinConsults');
    expect(consults).toBeDefined();
    const url = '/admin/vet/settings/topRatedMinConsults';
    expect(
      (await call(app, 'PUT', url, ADMIN, { value: -1 }, { 'if-match': String(consults?.version) }))
        .statusCode,
    ).toBe(422);
    const put = await call(
      app,
      'PUT',
      url,
      ADMIN,
      { value: consults?.value ?? 100 },
      { 'if-match': String(consults?.version) },
    );
    expect(put.statusCode).toBe(200);
    const stale = await call(
      app,
      'PUT',
      url,
      ADMIN,
      { value: 100 },
      { 'if-match': String(consults?.version) },
    );
    expect(errorOf(stale).details?.reason).toBe('VERSION_CONFLICT');
  });
});
