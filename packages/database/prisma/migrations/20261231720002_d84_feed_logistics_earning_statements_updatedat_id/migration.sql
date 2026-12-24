-- D-84: logistics_earning_statements_updatedAt_id_idx on an existing table (one statement, no lock).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "logistics_earning_statements_updatedAt_id_idx" ON "logistics_earning_statements"("updatedAt", "id");
