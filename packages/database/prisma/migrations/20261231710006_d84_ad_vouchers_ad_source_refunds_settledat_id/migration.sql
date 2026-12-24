-- D-84: ad_source_refunds_settledAt_id_idx on an existing table (one statement, no lock).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "ad_source_refunds_settledAt_id_idx" ON "ad_source_refunds"("settledAt", "id");
