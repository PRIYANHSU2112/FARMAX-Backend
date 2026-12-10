// Public API of the dashboard feature (D-74 W1). Other features import ONLY from here.
export { dashboardAdminModule, dashboardModule } from './dashboard.module.js';
export { ALERTS_AREA, DASHBOARD_AREA } from './dashboard.docs.js';
export type { AlertCandidate, AlertSeverity, AlertSource, AlertType } from './dashboard.types.js';
export type { DashboardService } from './dashboard.service.js';
export type { DashboardAlerts } from './dashboard.alerts.js';
