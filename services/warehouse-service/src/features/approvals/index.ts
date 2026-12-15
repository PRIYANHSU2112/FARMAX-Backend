// Public API of the approvals feature. Other features import ONLY from here.
export { approvalsModule } from './approvals.module.js';
export { APPROVALS_AREA } from './approvals.docs.js';
export type { ApprovalsService, TierDecision } from './approvals.service.js';
export { inboxSql } from './approvals.repository.js';
export type { InboxFilter, InboxRow } from './approvals.repository.js';
export { APPROVAL_SUBJECTS, APPROVER_PERMISSIONS, type ApprovalSubject, type Measure } from './approvals.rules.js';
