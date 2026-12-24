-- D-84: vendor_deductions_updatedAt_id_idx on an existing table (one statement, no lock).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "vendor_deductions_updatedAt_id_idx" ON "vendor_deductions"("updatedAt", "id");
