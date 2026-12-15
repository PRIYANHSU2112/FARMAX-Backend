-- D-79 P6: vendor PO list (vendor portal #63).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "warehouse_restock_requests_vendorId_createdAt_idx" ON "warehouse_restock_requests"("vendorId", "createdAt" DESC);
