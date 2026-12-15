import Joi from 'joi';

import { wmsDoc } from '../../docs/shared.js';
import { PAGE_META } from '../../middleware/paging.js';

export const TEAM_WORK_AREA = 'Team & tasks';

const any = Joi.object().unknown(true);
const TASK_FIELDS =
  'id, taskNo, warehouseId, type GENERAL, title, description, items [{label, qty, done}], documents [{mime, sizeBytes, url (5 min)}], refNo, assignee {id, name, roleName}, priority URGENT | HIGH | STANDARD, status OPEN | IN_PROGRESS | NEEDS_REVIEW | DONE | CANCELLED, dueAt, slaState, createdBy, timestamps, cancelReason, version.';

export const teamWorkDocs = (aud: 'panel' | 'admin') => {
  const d = (s: string, p: string, o: Parameters<typeof wmsDoc>[4] = {}) => wmsDoc(aud, TEAM_WORK_AREA, s, p, o);
  return {
    summary: d('Team summary', 'warehouse.view', {
      data: any,
      description:
        'D-78 N01. team {total, onShift (shift running now, IST), byRole}; tasks {open, inProgress, needsReview, completedToday (since IST midnight), slaAtRisk (due within 2 h or overdue), byArea [{area PUTAWAY | REPLENISH | PICK_PACK | COUNT | GENERAL, open, done, donePct}]}; shifts [{shiftId, name, start, end, onNow, planned, present: null (attendance is Future)}]. Receiving and dispatch are documents / trips, not tasks, so they have no area row.',
    }),
    tasks: d('Team task list (all task types)', 'fulfilment.supervise', {
      paginated: true,
      data: Joi.array().items(any),
      meta: PAGE_META,
      description:
        'D-78 N02. One list across pick & pack (type PICK), put-away, replenishment, bin transfer, cycle counts and free-form tasks (GENERAL), ordered by due time. Row: taskId, taskNo, type, title, refNo, assignee {id, name, roleName}, priority, status OPEN | IN_PROGRESS | NEEDS_REVIEW | DONE | CANCELLED, dueAt, slaState ON_TRACK | DUE_SOON | OVERDUE (null when closed), deepLink, version. Default status = the three active ones. Numbered pages only, up to 500 rows deep; `total` is exact. Reassign uses each type\'s own route.',
    }),
    create: d('Create a free-form team task', 'fulfilment.supervise', {
      status: 201,
      data: any,
      errors: [404, 422],
      description: `D-78 D12. Idempotency-Key required (a retry returns the same task). The assignee must be on the warehouse team. documents = media receipts (purpose wms_document). Number TT-YYMM-####. Returns: ${TASK_FIELDS}`,
    }),
    get: d('Free-form team task', 'warehouse.view', {
      data: any,
      description: `D-78 D12. Supervisors (fulfilment.supervise) and the assignee. ${TASK_FIELDS}`,
    }),
    update: d('Update a free-form team task', 'warehouse.view', {
      data: any,
      errors: [404, 409, 422],
      description:
        'D-78 D12. expectedVersion required (409 VERSION_CONFLICT). Supervisors edit title, description, items, refNo, assignee, priority, due time. The assignee may only tick items and move the status OPEN → IN_PROGRESS → NEEDS_REVIEW (or back). NEEDS_REVIEW → DONE by a supervisor who is not the assignee. DONE / CANCELLED are final.',
    }),
    cancel: d('Cancel a free-form team task', 'fulfilment.supervise', {
      data: any,
      errors: [404, 409, 422],
      description: 'D-78 D12. Reason (5–500) and expectedVersion required; DONE tasks cannot be cancelled.',
    }),
  };
};
