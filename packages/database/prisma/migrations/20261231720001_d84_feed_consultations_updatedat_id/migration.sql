-- D-84: consultations_updatedAt_id_idx on an existing table (one statement, no lock).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "consultations_updatedAt_id_idx" ON "consultations"("updatedAt", "id");
