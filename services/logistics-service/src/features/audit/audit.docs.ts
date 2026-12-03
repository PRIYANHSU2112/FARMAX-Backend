import type { RouteDocs } from '@farmx/common/server';

import { AUTH_GLOBAL, IDS, tagOf } from '../../docs/shared.js';

export const AUDIT_AREA = 'Audit';

export const auditDocs: { list: RouteDocs } = {
  list: {
    tag: tagOf('admin', AUDIT_AREA),
    summary: 'Audit trail (documents, consent, settings, resync)',
    description:
      'Append-only logistics audit, newest first: document submissions and reviews, driver consent and photo changes, settings changes, projection resyncs and account deletions, with the actor, before / after values (numbers masked), reason, request id and IP.',
    auth: AUTH_GLOBAL,
    permission: 'drivers.view',
    success: {
      status: 200,
      description: 'Audit rows',
      paginated: true,
      example: {
        success: true,
        data: [
          {
            id: IDS.document,
            actorUserId: IDS.staff,
            actorType: 'STAFF',
            action: 'document.approved',
            targetType: 'document',
            targetId: IDS.document,
            warehouseId: IDS.warehouse,
            before: { status: 'UNDER_REVIEW' },
            after: {
              status: 'VERIFIED',
              docType: 'DRIVING_LICENCE',
              numberMasked: 'XXXXXXXXXXX4521',
            },
            reason: null,
            requestId: 'req-1',
            ip: '10.0.0.1',
            at: '2026-12-02T10:30:00.000Z',
          },
        ],
        meta: { nextCursor: null, limit: 20 },
      },
    },
  },
};
