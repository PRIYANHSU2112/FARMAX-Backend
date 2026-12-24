-- D-84: warehouse_debit_notes_updatedAt_id_idx on an existing table (one statement, no lock).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "warehouse_debit_notes_updatedAt_id_idx" ON "warehouse_debit_notes"("updatedAt", "id");
