import type { RouteDocs } from '@farmx/common/server';

import { AUTH_GLOBAL, tagOf } from '../../docs/shared.js';

export const PROJECTIONS_AREA = 'Projections';

export const projectionsDocs: { resync: RouteDocs } = {
  resync: {
    tag: tagOf('admin', PROJECTIONS_AREA),
    summary: 'Resync drivers, vehicles and trips from warehouse',
    description:
      'Queues a background rebuild of the driver-app copies of the fleet master (drivers, vehicles, running trips and those of the last 30 days) and rechecks every eligibility. The same rules as the live events apply (the newest version wins), so it is safe while events flow. A second request while one is queued is merged. 503 when background jobs are off.',
    auth: AUTH_GLOBAL,
    permission: 'logistics.settings_manage',
    success: {
      status: 200,
      description: 'Queued',
      example: { success: true, data: { queued: true } },
    },
    errors: [503],
  },
};
