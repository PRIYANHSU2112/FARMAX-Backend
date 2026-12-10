-- D-76 #73 support load: tickets raised in a date range.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "support_tickets_createdAt_app_idx" ON "support_tickets"("createdAt", "app");
