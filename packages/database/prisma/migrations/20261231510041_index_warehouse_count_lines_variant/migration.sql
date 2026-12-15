-- D-78 N14: count history of one SKU (stock/products/:variantId/counts).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "warehouse_count_lines_variantId_countedAt_idx" ON "warehouse_count_lines"("variantId", "countedAt" DESC);
