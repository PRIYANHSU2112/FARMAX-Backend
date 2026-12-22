import { describe, expect, it, vi } from 'vitest';

import { RealtimeService, leavePush, rooms } from '../../src/features/realtime/realtime.service.js';

const relay = (pushes: unknown[]) => {
  const hub = { deliver: vi.fn(async () => {}), deliverLeave: vi.fn(async () => {}) };
  const repo = {
    claim: vi.fn(async () => [{ id: 'o1', target: 'REALTIME', payload: { pushes }, attempts: 0 }]),
    markPublished: vi.fn(async () => ({ count: 1 })),
    markFailed: vi.fn(),
  };
  const service = new RealtimeService({
    realtimeRepository: repo,
    runInTransaction: (fn: (tx: unknown) => unknown) => fn({}),
    realtimeHub: hub,
    offlinePushQueue: {},
    metrics: {},
    logger: { warn: vi.fn(), error: vi.fn() },
  } as unknown as ConstructorParameters<typeof RealtimeService>[0]);
  return { service, hub, repo };
};

describe('realtime relay (D-81 room leave)', () => {
  it('turns a leave push into hub.deliverLeave and never sends it to clients', async () => {
    const { service, hub, repo } = relay([
      leavePush('u1', [rooms.consultation('c1')]),
      { room: rooms.user('u1'), event: 'queue.requeued', data: { consultationId: 'c1' } },
    ]);
    await service.drain();
    expect(hub.deliverLeave).toHaveBeenCalledWith('u1', ['consult:c1']);
    expect(hub.deliver).toHaveBeenCalledTimes(1);
    expect(hub.deliver).toHaveBeenCalledWith(
      'user:u1',
      'queue.requeued',
      { consultationId: 'c1' },
      {},
    );
    expect(repo.markPublished).toHaveBeenCalledWith({}, ['o1']);
  });

  it('keeps the row for retry when the hub fails', async () => {
    const { service, hub, repo } = relay([leavePush('u1', ['consult:c1'])]);
    hub.deliverLeave.mockRejectedValueOnce(new Error('redis down'));
    await service.drain();
    expect(repo.markFailed).toHaveBeenCalledWith({}, 'o1', 1, 'Error: redis down');
    expect(repo.markPublished).not.toHaveBeenCalled();
  });
});
