import { describe, expect, it, vi } from 'vitest';

import { UpstreamRefusal } from '../../src/adapters/internal-http.js';
import { SagasService } from '../../src/features/sagas/sagas.service.js';

const VENDOR = '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d5e02';
const STAFF = '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d5e09';

function setup(call: (method: string, path: string) => Promise<unknown>) {
  const saga = {
    id: 's1',
    kind: 'INVITE',
    sourceId: VENDOR,
    runNo: 2,
    status: 'RUNNING',
    input: { email: 'a@b.in', fullName: 'A B', roleKey: 'vendor_admin', reason: 'first admin' },
    startedBy: STAFF,
    steps: [{ step: 1, name: 'auth_invite', status: 'PENDING', attempts: 0, result: null as object | null }],
  };
  const repo = {
    find: vi.fn(() => Promise.resolve(structuredClone(saga))),
    stepResult: vi.fn((_id: string, _step: number, status: string, result: object | null) => {
      saga.steps[0]!.status = status;
      if (result !== null) saga.steps[0]!.result = result;
      return Promise.resolve();
    }),
    stepFailed: vi.fn((_id: string, _s: number, attempts: number) => {
      saga.steps[0]!.status = 'FAILED';
      saga.steps[0]!.attempts = attempts;
      return Promise.resolve();
    }),
    setStatus: vi.fn((_id: string, from: string[], data: { status: string }) => {
      if (!from.includes(saga.status)) return Promise.resolve(false);
      saga.status = data.status;
      return Promise.resolve(true);
    }),
    setVendor: vi.fn(() => Promise.resolve()),
    touch: vi.fn(() => Promise.resolve()),
  };
  const upstreams = { call: vi.fn((_s: string, method: string, path: string) => call(method, path)) };
  const svc = new SagasService({
    sagasRepository: repo,
    runInTransaction: (fn: (tx: object) => Promise<unknown>) => fn({}),
    auditService: { record: vi.fn(() => Promise.resolve()) },
    jobsRuntime: { schedule: vi.fn(() => Promise.resolve()) },
    redis: { set: vi.fn(() => Promise.resolve('OK')), del: vi.fn(() => Promise.resolve(1)) },
    logger: { warn: vi.fn(), error: vi.fn() },
    upstreams,
    profilesService: {},
    tasksService: {},
  } as never);
  return { svc, saga, upstreams };
}

const caller = { userId: STAFF, ip: null, requestId: 'r1', has: () => Promise.resolve(true) };

describe('SagasService (D-79)', () => {
  it('runs the step with the run-numbered invite key, then finishes DONE', async () => {
    const t = setup(() => Promise.resolve({ userId: 'u1', invitationSent: true }));
    await t.svc.run('s1');
    expect(t.upstreams.call).toHaveBeenCalledWith('auth', 'PUT', `/internal/access/vendor-invites/vendor:${VENDOR}:2`, expect.objectContaining({ vendorId: VENDOR, actorUserId: STAFF }));
    expect(t.saga.steps[0]!.status).toBe('DONE');
    expect(t.saga.status).toBe('DONE');
  });

  it('a business refusal needs attention at once (no blind retries)', async () => {
    const t = setup(() => Promise.reject(new UpstreamRefusal(409, 'CONFLICT', 'This email belongs to another account', { reason: 'EMAIL_IN_USE' })));
    await t.svc.run('s1');
    expect(t.saga.status).toBe('NEEDS_ATTENTION');
    expect(t.saga.steps[0]!.attempts).toBe(1);
  });

  it('roll back undoes done steps in reverse and ends ROLLED_BACK', async () => {
    const t = setup((method) => Promise.resolve(method === 'PUT' ? { userId: 'u1' } : { revoked: true }));
    t.saga.status = 'NEEDS_ATTENTION';
    t.saga.steps[0]!.status = 'DONE';
    await t.svc.rollback(caller, 's1', 'wrong email address');
    expect(t.upstreams.call).toHaveBeenCalledWith('auth', 'POST', `/internal/access/vendor-invites/vendor:${VENDOR}:2/revoke`, expect.any(Object));
    expect(t.saga.steps[0]!.status).toBe('UNDONE');
    expect(t.saga.status).toBe('ROLLED_BACK');
  });
});
