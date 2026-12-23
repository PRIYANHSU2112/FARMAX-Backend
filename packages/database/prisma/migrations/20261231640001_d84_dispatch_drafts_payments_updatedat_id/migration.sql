-- D-84: payments_updatedAt_id_idx on an existing table (one statement, no lock).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "payments_updatedAt_id_idx" ON "payments"("updatedAt", "id");
