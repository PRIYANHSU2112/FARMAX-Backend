-- D-84: tax_documents_updatedAt_id_idx on an existing table (one statement, no lock).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "tax_documents_updatedAt_id_idx" ON "tax_documents"("updatedAt", "id");
