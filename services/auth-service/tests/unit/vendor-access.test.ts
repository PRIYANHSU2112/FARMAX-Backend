import { describe, expect, it, vi } from 'vitest';

import { VendorAccessService } from '../../src/features/access/access.vendor.js';

const VENDOR = '01900000-0000-7000-8000-0000000000aa';
const ADV = '01900000-0000-7000-8000-0000000000bb';
const ACTOR = '01900000-0000-7000-8000-0000000000cc';

function setup(opts: { prior?: object | null; at?: { id: string; userId: string; roleId: string }[]; from?: { id: string; userId: string; roleId: string }[] } = {}) {
  const tx = {};
  const accessRepository = {
    findActiveRolesByKeys: vi.fn(() => Promise.resolve([{ id: 'r1', key: 'vendor_admin', audience: 'VENDOR' }])),
    findVendorInvite: vi.fn(() => Promise.resolve(opts.prior ?? null)),
    createVendorInvite: vi.fn(() => Promise.resolve()),
    vendorAssignments: vi.fn((scope: string) => Promise.resolve(scope === ADV ? (opts.from ?? []) : (opts.at ?? []))),
    revokeAssignments: vi.fn(() => Promise.resolve()),
    moveAssignments: vi.fn(() => Promise.resolve()),
  };
  const deps = {
    accessRepository,
    accessService: {
      lockRoleChanges: vi.fn(() => Promise.resolve()),
      grantVendorRole: vi.fn(() => Promise.resolve({ added: true })),
      invalidateUser: vi.fn(() => Promise.resolve()),
    },
    usersService: {
      findLoginUser: vi.fn(() => Promise.resolve(null)),
      createInvitedStaff: vi.fn(() => Promise.resolve({ id: 'u1', status: 'PENDING_VERIFICATION', email: 'a@b.in', fullName: 'A B' })),
    },
    authService: { sendStaffInvitation: vi.fn(() => Promise.resolve(true)) },
    sessionsService: { revokeAllForUser: vi.fn(() => Promise.resolve([])), publishRevocations: vi.fn() },
    auditService: { record: vi.fn(() => Promise.resolve()) },
    runInTransaction: <T>(fn: (t: object) => Promise<T>) => fn(tx),
  };
  return { svc: new VendorAccessService(deps as never), deps };
}

const input = { vendorId: VENDOR, email: 'A@B.in', fullName: 'A B', roleKey: 'vendor_admin', actorUserId: ACTOR, reason: 'approved' };

describe('VendorAccessService (D-79)', () => {
  it('first invite of a key creates the user, grants the role and sends one email', async () => {
    const t = setup();
    const out = await t.svc.invite(`app:${VENDOR}:1`, input);
    expect(out).toMatchObject({ userId: 'u1', created: true, replayed: false, invitationSent: true });
    expect(t.deps.accessRepository.createVendorInvite).toHaveBeenCalledOnce();
    expect(t.deps.authService.sendStaffInvitation).toHaveBeenCalledWith(expect.objectContaining({ id: 'u1' }), 'Vendor');
  });

  it('a re-run of the same key sends nothing and changes nothing', async () => {
    const t = setup({ prior: { vendorId: VENDOR, userId: 'u1', email: 'a@b.in', revokedAt: null } });
    const out = await t.svc.invite(`app:${VENDOR}:1`, input);
    expect(out).toMatchObject({ replayed: true, invitationSent: false });
    expect(t.deps.authService.sendStaffInvitation).not.toHaveBeenCalled();
    expect(t.deps.accessService.grantVendorRole).not.toHaveBeenCalled();
  });

  it('moves advertiser grants to the vendor and revokes duplicates already there', async () => {
    const t = setup({
      from: [{ id: 'g1', userId: 'u1', roleId: 'r1' }, { id: 'g2', userId: 'u2', roleId: 'r1' }],
      at: [{ id: 'g9', userId: 'u2', roleId: 'r1' }],
    });
    const out = await t.svc.moveGrants({ key: `adv:${ADV}`, fromScopeId: ADV, toScopeId: VENDOR, actorUserId: ACTOR, reason: 'link' });
    expect(out).toEqual({ moved: 1, merged: 1, movedIds: ['g1'] });
    expect(t.deps.accessRepository.moveAssignments).toHaveBeenCalledWith(['g1'], VENDOR, {});
    expect(t.deps.accessRepository.revokeAssignments).toHaveBeenCalledWith(['g2'], ACTOR, expect.any(String), expect.any(Date), {});
  });
});
