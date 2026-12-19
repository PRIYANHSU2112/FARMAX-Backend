-- Completed trips in order: logistics trip costing pages by (completedAt, id).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "warehouse_dispatch_trips_completedAt_id_idx" ON "warehouse_dispatch_trips" ("completedAt", "id");
