// Public API of the team feature.
export { teamModule, teamWorkAdminModule, teamWorkModule } from './team.module.js';
export { TEAM_WORK_AREA } from './team.work.docs.js';
export { teamTaskCountSql, teamTaskSql } from './team.repository.js';
export { rawOf } from './team.types.js';
export type { StatusMap, TeamTaskCount, TeamTaskFilter, TeamTaskRow } from './team.types.js';
export type { TeamService } from './team.service.js';
export { ADMIN_TEAM_TAG } from './team.docs.js';
