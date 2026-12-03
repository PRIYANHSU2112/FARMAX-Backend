// Public API of the system feature (Super Admin health overview, D-68).
export { createSystemModule, healthTargets, requireSuperAdmin } from './system.module.js';
export { SYSTEM_OPENAPI } from './system.docs.js';
export { type SystemOverviewData, SystemOverview, rollUp } from './system.service.js';
