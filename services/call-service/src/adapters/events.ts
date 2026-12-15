import { type Tx, writeOutboxEvent } from '@farmx/database';
import type { CallEventMap, EventEnvelope, VendorNoticeV1 } from '@farmx/infra/events';

import { uuidv7 } from './uuid.js';

type CallOutbox = CallEventMap & { 'vendor.notice.v1': VendorNoticeV1 };

/**
 * Transactional outbox write (commits with the change or not at all). call-service runs no relay of
 * its own: `outbox_events` is shared and every running relay drains all rows (packages/database
 * outbox.ts), so the event goes out with the next relay pass.
 */
export const emitCallEvent = async <T extends keyof CallOutbox>(tx: Tx, type: T, data: CallOutbox[T], correlationId: string): Promise<void> => {
  const envelope: EventEnvelope = {
    id: uuidv7(),
    type,
    version: Number(type.slice(type.lastIndexOf('.v') + 2)),
    occurredAt: new Date().toISOString(),
    source: 'call-service',
    correlationId,
    data,
  };
  await writeOutboxEvent(tx, envelope);
};
