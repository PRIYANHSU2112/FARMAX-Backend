-- D-65: 15 min was exactly the access token lifetime, so the refresh token had always expired by the
-- time it was needed and admins were signed out. NULL = ADMIN_SESSION_IDLE_MINUTES.
UPDATE "roles" SET "sessionIdleMinutes" = NULL, "updatedAt" = now() WHERE "key" = 'super_admin';
