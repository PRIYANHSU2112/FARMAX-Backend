-- D-84: refunds_updatedAt_id_idx on an existing table (one statement, no lock).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "refunds_updatedAt_id_idx" ON "refunds"("updatedAt", "id");
