-- D-84: product_variants_updatedAt_id_idx on an existing table (one statement, no lock).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "product_variants_updatedAt_id_idx" ON "product_variants"("updatedAt", "id");
